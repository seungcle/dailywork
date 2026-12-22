import type { Sql } from "../db";
import { tx } from "../db";
import { AppError, badRequest, conflict, notFound, pgCode } from "../errors";
import { audit } from "../audit";
import { decryptField } from "../crypto";
import { getMaxShiftHours } from "./settings";

export type Actor = { kind: "kiosk"; deviceId: string } | { kind: "admin"; adminId: string };

const MESSAGES = {
  WORKER_NOT_FOUND: "등록되지 않은 휴대폰 번호입니다.",
  WORKER_INACTIVE: "사용이 중지된 번호입니다. 관리자에게 문의해 주세요.",
  ALREADY_CLOCKED_IN: "이미 출근 중입니다. 야근을 마쳤다면 야근 모드로 퇴근을 찍어 주세요.",
  OPEN_SHIFT_EXISTS: "이전 근무의 퇴근 기록이 없습니다. 관리자에게 문의해 주세요.",
  ALREADY_WORKED_TODAY: "오늘은 이미 출퇴근을 완료했습니다.",
  NOT_CLOCKED_IN: "출근 기록이 없어 퇴근할 수 없습니다.",
  SHIFT_TOO_LONG: "출근한 지 너무 오래되어 퇴근 처리할 수 없습니다. 관리자에게 문의해 주세요.",
  RECORD_CONFIRMED: "정산이 확정된 날짜입니다. 관리자에게 문의해 주세요.",
  NO_RECORD_FOR_OVERTIME: "오늘 출근 기록이 없어 야근을 기록할 수 없습니다.",
  OVERTIME_TOO_EARLY: "야근 기록은 18시 이후에 할 수 있습니다.",
} as const;
export type AttendanceErrorCode = keyof typeof MESSAGES;

export class AttendanceError extends AppError {
  constructor(public attendanceCode: AttendanceErrorCode) {
    super(attendanceCode === "WORKER_NOT_FOUND" ? 404 : 409, attendanceCode, MESSAGES[attendanceCode]);
  }
}

type WorkerRow = { id: string; worker_number: number; name: string; is_active: boolean; base_daily_wage: number };
type OpenRow = { id: string; work_date: string; clock_in_at: Date; over_limit: boolean };

async function lockWorker(t: Sql, workerNumber: number) {
  // 같은 근무자의 동시 요청은 여기서 한 줄로 세운다.
  const [w] = await t<WorkerRow[]>`
    SELECT id, worker_number, name, is_active, base_daily_wage FROM workers WHERE worker_number = ${workerNumber} FOR UPDATE`;
  if (!w) throw new AttendanceError("WORKER_NOT_FOUND");
  if (!w.is_active) throw new AttendanceError("WORKER_INACTIVE");
  return w;
}

async function findOpen(t: Sql, workerId: string, now: Date, maxHours: number) {
  const [row] = await t<OpenRow[]>`
    SELECT id, work_date::text AS work_date, clock_in_at,
           ${now}::timestamptz - clock_in_at > make_interval(hours => ${maxHours}) AS over_limit
    FROM work_records
    WHERE worker_id = ${workerId} AND clock_in_at IS NOT NULL AND clock_out_at IS NULL AND deleted_at IS NULL`;
  return row;
}

/** 자동 퇴근 시각(한국 시간). 이 시각 전에 출근한 사람은 이 시각에 퇴근한 것으로 본다. */
export const AUTO_CLOCK_OUT_HOUR = 18;
// 근무일의 18:00(한국 시간)을 timestamptz로 만드는 SQL 조각
const AUTO_OUT_AT = `((r.work_date::timestamp + make_interval(hours => ${AUTO_CLOCK_OUT_HOUR})) AT TIME ZONE 'Asia/Seoul')`;

/**
 * 18:00이 지났는데 퇴근 기록이 없는 근무를 그날 18:00 퇴근으로 채운다.
 * 18:00 이후에 출근한 기록은 건드리지 않는다(야근 모드로 퇴근을 찍는다).
 * 출퇴근·조회 때마다 불러도 결과가 같다.
 */
export async function autoClockOut(sql: Sql, now: Date = new Date(), workerId?: string) {
  const rows = await sql<{ id: string }[]>`
    UPDATE work_records r SET clock_out_at = ${sql.unsafe(AUTO_OUT_AT)}, clock_out_auto = true
    WHERE r.clock_in_at IS NOT NULL AND r.clock_out_at IS NULL AND r.deleted_at IS NULL
      AND (${workerId == null} OR r.worker_id = ${workerId ?? "00000000-0000-0000-0000-000000000000"}::uuid)
      AND r.clock_in_at < ${sql.unsafe(AUTO_OUT_AT)}
      AND ${now}::timestamptz >= ${sql.unsafe(AUTO_OUT_AT)}
    RETURNING r.id`;
  return rows.length;
}

const kst = (t: Sql, now: Date) => t<{ d: string }[]>`SELECT (${now}::timestamptz AT TIME ZONE 'Asia/Seoul')::date::text AS d`.then((r) => r[0].d);

async function logEvent(sql: Sql, e: {
  workerId?: string | null; workerNumber?: number | null; recordId?: string | null;
  type: "clock_in" | "clock_out" | "manual_create" | "correction" | "delete";
  outcome: "success" | "rejected"; rejectCode?: string | null; actor: Actor; at?: Date;
}) {
  await sql`
    INSERT INTO attendance_events (worker_id, worker_number, work_record_id, event_type, outcome, reject_code, source, kiosk_device_id, administrator_id, occurred_at)
    VALUES (${e.workerId ?? null}, ${e.workerNumber ?? null}, ${e.recordId ?? null}, ${e.type}, ${e.outcome}, ${e.rejectCode ?? null},
            ${e.actor.kind}, ${e.actor.kind === "kiosk" ? e.actor.deviceId : null}, ${e.actor.kind === "admin" ? e.actor.adminId : null},
            ${e.at ?? new Date()})`;
}

/** 거절된 시도도 이력에 남긴다. 트랜잭션이 롤백된 뒤에 별도로 기록해야 사라지지 않는다. */
async function withRejectionLog<T>(sql: Sql, type: "clock_in" | "clock_out", workerNumber: number, actor: Actor, fn: () => Promise<T>) {
  try {
    return await fn();
  } catch (e) {
    let err = e;
    if (pgCode(e) === "DW001") err = new AttendanceError("RECORD_CONFIRMED");
    // 고유 인덱스가 막아 낸 경합: 잠금을 거쳤으므로 드물지만 안전망으로 처리한다.
    else if (pgCode(e) === "23505") err = new AttendanceError(type === "clock_in" ? "ALREADY_CLOCKED_IN" : "NOT_CLOCKED_IN");
    if (err instanceof AttendanceError) {
      const [w] = await sql<{ id: string }[]>`SELECT id FROM workers WHERE worker_number = ${workerNumber}`;
      await logEvent(sql, { workerId: w?.id, workerNumber, type, outcome: "rejected", rejectCode: err.attendanceCode, actor });
    }
    throw err;
  }
}

/** 그날 일당을 정해 두었으면 그 금액, 아니면 근무자의 기본 일당. */
async function wageFor(sql: Sql, workDate: string, baseDailyWage: number) {
  const [rate] = await sql<{ wage: number }[]>`SELECT wage FROM daily_wage_rates WHERE work_date = ${workDate}`;
  return rate?.wage ?? baseDailyWage;
}

/** 그날 일당을 정하고, 정산 확정 전인 그날 기록의 당일 일당을 모두 같은 금액으로 바꾼다. */
export async function setDayWage(sql: Sql, input: { workDate: string; wage: number; adminId: string }) {
  return tx(sql, async (t) => {
    const [prev] = await t<{ wage: number }[]>`SELECT wage FROM daily_wage_rates WHERE work_date = ${input.workDate}`;
    await t`INSERT INTO daily_wage_rates (work_date, wage, updated_by) VALUES (${input.workDate}, ${input.wage}, ${input.adminId})
            ON CONFLICT (work_date) DO UPDATE SET wage = EXCLUDED.wage, updated_by = EXCLUDED.updated_by, updated_at = now()`;
    // 되돌릴 수 있도록 바뀐 기록의 원래 금액을 감사 로그에 남긴다.
    const changed = await t<{ record_id: string; previous: number }[]>`
      UPDATE daily_wages dw SET actual_wage = ${input.wage} FROM work_records r, daily_wages old
      WHERE r.id = dw.work_record_id AND old.id = dw.id AND r.work_date = ${input.workDate} AND r.deleted_at IS NULL
        AND dw.status = 'pending' AND dw.actual_wage <> ${input.wage}
      RETURNING dw.work_record_id AS record_id, old.actual_wage AS previous`;
    const [{ confirmed }] = await t<{ confirmed: number }[]>`
      SELECT count(*)::int AS confirmed FROM work_records r JOIN daily_wages dw ON dw.work_record_id = r.id
      WHERE r.work_date = ${input.workDate} AND r.deleted_at IS NULL AND dw.status = 'confirmed'`;
    await audit(t, {
      administratorId: input.adminId, action: "wage.day_rate", targetType: "work_date", targetId: input.workDate,
      before: { wage: prev?.wage ?? null, records: changed }, after: { wage: input.wage, records_changed: changed.length },
    });
    return { workDate: input.workDate, wage: input.wage, changed: changed.length, skippedConfirmed: confirmed };
  });
}

export type ClockResult = { recordId: string; workDate: string; at: Date; workerName: string; workerNumber: number };

/** 시각은 항상 서버가 정한다. now 인자는 테스트 전용이며 API에서 전달하지 않는다. */
export async function clockIn(sql: Sql, input: { workerNumber: number; actor: Actor; now?: Date }): Promise<ClockResult> {
  return withRejectionLog(sql, "clock_in", input.workerNumber, input.actor, () => tx(sql, async (t) => {
    const w = await lockWorker(t, input.workerNumber);
    const now = input.now ?? new Date();
    await autoClockOut(t, now, w.id);
    const workDate = await kst(t, now);
    const maxHours = await getMaxShiftHours(t);
    const open = await findOpen(t, w.id, now, maxHours);
    if (open) throw new AttendanceError(open.over_limit ? "OPEN_SHIFT_EXISTS" : "ALREADY_CLOCKED_IN");

    const [today] = await t<{ id: string; clock_in_at: Date | null; confirmed: boolean }[]>`
      SELECT r.id, r.clock_in_at, COALESCE(dw.status = 'confirmed', false) AS confirmed
      FROM work_records r LEFT JOIN daily_wages dw ON dw.work_record_id = r.id
      WHERE r.worker_id = ${w.id} AND r.work_date = ${workDate} AND r.deleted_at IS NULL`;
    if (today?.clock_in_at) throw new AttendanceError("ALREADY_WORKED_TODAY");
    if (today?.confirmed) throw new AttendanceError("RECORD_CONFIRMED");

    const deviceId = input.actor.kind === "kiosk" ? input.actor.deviceId : null;
    let recordId: string;
    if (today) {
      // 관리자가 미리 등록해 둔 출석에 시각을 채운다.
      await t`UPDATE work_records SET clock_in_at = ${now}, clock_in_device_id = ${deviceId} WHERE id = ${today.id}`;
      recordId = today.id;
    } else {
      const [r] = await t<{ id: string }[]>`
        INSERT INTO work_records (worker_id, work_date, clock_in_at, source, clock_in_device_id)
        VALUES (${w.id}, ${workDate}, ${now}, 'kiosk', ${deviceId}) RETURNING id`;
      recordId = r.id;
      await t`INSERT INTO daily_wages (work_record_id, base_wage, actual_wage)
              VALUES (${recordId}, ${w.base_daily_wage}, ${await wageFor(t, workDate, w.base_daily_wage)})`;
    }
    await logEvent(t, { workerId: w.id, workerNumber: w.worker_number, recordId, type: "clock_in", outcome: "success", actor: input.actor, at: now });
    return { recordId, workDate, at: now, workerName: w.name, workerNumber: w.worker_number };
  }));
}

export async function clockOut(sql: Sql, input: { workerNumber: number; actor: Actor; now?: Date }): Promise<ClockResult> {
  return withRejectionLog(sql, "clock_out", input.workerNumber, input.actor, () => tx(sql, async (t) => {
    const w = await lockWorker(t, input.workerNumber);
    const now = input.now ?? new Date();
    const open = await findOpen(t, w.id, now, await getMaxShiftHours(t));
    if (!open) throw new AttendanceError("NOT_CLOCKED_IN");
    if (open.over_limit) throw new AttendanceError("SHIFT_TOO_LONG");
    const deviceId = input.actor.kind === "kiosk" ? input.actor.deviceId : null;
    await t`UPDATE work_records SET clock_out_at = ${now}, clock_out_auto = false, clock_out_device_id = ${deviceId} WHERE id = ${open.id}`;
    await logEvent(t, { workerId: w.id, workerNumber: w.worker_number, recordId: open.id, type: "clock_out", outcome: "success", actor: input.actor, at: now });
    return { recordId: open.id, workDate: open.work_date, at: now, workerName: w.name, workerNumber: w.worker_number };
  }));
}

type LatestRow = { id: string; work_date: string; clock_in_at: Date; status: string; overtime_from: Date };

/** 최근 24시간 안에 출근한 기록(야근 퇴근을 찍을 대상). 자정을 넘긴 야근도 전날 기록을 찾는다. */
async function latestShift(t: Sql, workerId: string, now: Date) {
  const [r] = await t<LatestRow[]>`
    SELECT r.id, r.work_date::text AS work_date, r.clock_in_at, dw.status, ${t.unsafe(AUTO_OUT_AT)} AS overtime_from
    FROM work_records r JOIN daily_wages dw ON dw.work_record_id = r.id
    WHERE r.worker_id = ${workerId} AND r.clock_in_at IS NOT NULL AND r.deleted_at IS NULL
      AND r.clock_in_at <= ${now}::timestamptz AND r.clock_in_at > ${now}::timestamptz - interval '24 hours'
    ORDER BY r.clock_in_at DESC LIMIT 1`;
  return r;
}

/**
 * 야근 퇴근 기록. 18:00 이후 키오스크 야근 모드에서 찍은 시각을 퇴근 시각으로 저장한다
 * (18:00 자동 퇴근이 이미 들어가 있으면 덮어쓴다).
 */
export async function recordOvertime(sql: Sql, input: { workerNumber: number; actor: Actor; now?: Date }): Promise<ClockResult> {
  return withRejectionLog(sql, "clock_out", input.workerNumber, input.actor, () => tx(sql, async (t) => {
    const w = await lockWorker(t, input.workerNumber);
    const now = input.now ?? new Date();
    const shift = await latestShift(t, w.id, now);
    if (!shift) throw new AttendanceError("NO_RECORD_FOR_OVERTIME");
    if (shift.status === "confirmed") throw new AttendanceError("RECORD_CONFIRMED");
    if (now < shift.overtime_from) throw new AttendanceError("OVERTIME_TOO_EARLY");
    const deviceId = input.actor.kind === "kiosk" ? input.actor.deviceId : null;
    await t`UPDATE work_records SET clock_out_at = ${now}, clock_out_auto = false, clock_out_device_id = ${deviceId} WHERE id = ${shift.id}`;
    await logEvent(t, { workerId: w.id, workerNumber: w.worker_number, recordId: shift.id, type: "clock_out", outcome: "success", actor: input.actor, at: now });
    return { recordId: shift.id, workDate: shift.work_date, at: now, workerName: w.name, workerNumber: w.worker_number };
  }));
}

/** 키오스크 출근·야근 퇴근. 없는 번호로 시도한 것도 거절 이력에 남긴다. 평소 퇴근은 18:00에 자동으로 들어간다. */
export async function clockByPhone(sql: Sql, input: { phone: string; action: "clock_in" | "overtime"; actor: Actor; now?: Date }) {
  const [w] = await sql<{ worker_number: number }[]>`SELECT worker_number FROM workers WHERE phone = ${input.phone}`;
  if (!w) {
    await logEvent(sql, { type: input.action === "clock_in" ? "clock_in" : "clock_out", outcome: "rejected", rejectCode: "WORKER_NOT_FOUND", actor: input.actor });
    throw new AttendanceError("WORKER_NOT_FOUND");
  }
  const run = input.action === "clock_in" ? clockIn : recordOvertime;
  return run(sql, { workerNumber: w.worker_number, actor: input.actor, now: input.now });
}

/** working: 출근해 있음(18:00에 자동 퇴근), completed_today: 오늘 근무가 끝남 */
export type KioskState = "can_clock_in" | "working" | "completed_today" | "needs_admin";
/** 야근 모드에서 기록할 수 있는지: ok, 출근 기록 없음, 18시 전, 정산 확정됨 */
export type OvertimeState = "ok" | "no_record" | "too_early" | "confirmed";

/**
 * 번호 확인 화면용. 이름, 현재 계좌의 은행명·계좌번호 원문(가리지 않음)을 내려 준다.
 * 계좌번호 전체 표시는 운영자가 "번호만 알면 누구나 볼 수 있다"는 점을 알고 정한 것이다.
 * 전화번호와 주민등록번호는 응답에 담지 않는다. 현재 계좌가 없으면 bankName·accountNumber는 null.
 */
export async function lookupForKiosk(sql: Sql, phone: string, now = new Date()) {
  const [w] = await sql<WorkerRow[]>`SELECT id, worker_number, name, is_active, base_daily_wage FROM workers WHERE phone = ${phone}`;
  if (!w) throw new AttendanceError("WORKER_NOT_FOUND");
  if (!w.is_active) throw new AttendanceError("WORKER_INACTIVE");
  await autoClockOut(sql, now, w.id);
  const open = await findOpen(sql, w.id, now, await getMaxShiftHours(sql));
  let state: KioskState = "can_clock_in";
  if (open) state = open.over_limit ? "needs_admin" : "working";
  else {
    const workDate = await kst(sql, now);
    const [today] = await sql`SELECT 1 FROM work_records WHERE worker_id = ${w.id} AND work_date = ${workDate} AND clock_in_at IS NOT NULL AND deleted_at IS NULL`;
    if (today) state = "completed_today";
  }
  const shift = await latestShift(sql, w.id, now);
  const overtime: OvertimeState = !shift ? "no_record" : shift.status === "confirmed" ? "confirmed" : now < shift.overtime_from ? "too_early" : "ok";
  // maskedName은 배포 전부터 열려 있던 키오스크 화면이 읽는 이름 칸이다. 그 화면에도 이름 전체가 보이도록 같은 값을 함께 준다.
  const [account] = await sql<{ bank_name: string | null; account_number_enc: string }[]>`
    SELECT bank_name, account_number_enc FROM worker_payment_accounts WHERE worker_id = ${w.id} AND is_current`;
  return {
    name: w.name, maskedName: w.name, state, overtime,
    bankName: account?.bank_name ?? null,
    accountNumber: account ? readAccount(account.account_number_enc, w.id) : null,
  };
}

/** 계좌를 읽지 못해도 출근(키오스크)이나 엑셀 받기를 막지 않는다. 화면과 파일에는 계좌 확인이 필요하다고 보인다. */
export function readAccount(enc: string, workerId: string, from: "kiosk" | "export" = "kiosk") {
  try { return decryptField(enc); } catch (e) {
    console.error(`[${from}] 계좌번호 복호화 실패`, { workerId, error: (e as Error).message });
    return null;
  }
}

// ── 일일 출석부 (관리자) ───────────────────────────────
export type DailyRow = {
  record_id: string; worker_id: string; worker_number: number; name: string; phone: string | null; worker_type: "laborer" | "staff";
  work_date: string; clock_in_at: Date | null; clock_out_at: Date | null; clock_out_auto: boolean; source: string; note: string;
  base_wage: number; actual_wage: number; extra_pay: number; final_wage: number; wage_note: string; wage_status: "pending" | "confirmed";
  attendance_status: "scheduled" | "working" | "done" | "missing_out";
};

export async function getDaily(sql: Sql, date: string) {
  await autoClockOut(sql);
  const maxHours = await getMaxShiftHours(sql);
  const rows = await sql<DailyRow[]>`
    SELECT r.id AS record_id, w.id AS worker_id, w.worker_number, w.name, w.phone, w.worker_type, r.work_date::text AS work_date,
      r.clock_in_at, r.clock_out_at, r.clock_out_auto, r.source, r.note,
      dw.base_wage, dw.actual_wage, dw.extra_pay, dw.final_wage, dw.note AS wage_note, dw.status AS wage_status,
      CASE WHEN r.clock_in_at IS NULL THEN 'scheduled'
           WHEN r.clock_out_at IS NOT NULL THEN 'done'
           WHEN clock_timestamp() - r.clock_in_at > make_interval(hours => ${maxHours}) THEN 'missing_out'
           ELSE 'working' END AS attendance_status
    FROM work_records r JOIN workers w ON w.id = r.worker_id JOIN daily_wages dw ON dw.work_record_id = r.id
    WHERE r.work_date = ${date} AND r.deleted_at IS NULL
    ORDER BY r.clock_in_at NULLS LAST, w.worker_number`;
  const [rate] = await sql<{ wage: number }[]>`SELECT wage FROM daily_wage_rates WHERE work_date = ${date}`;
  return {
    date, rows, dayWage: rate?.wage ?? null,
    summary: {
      total: rows.length,
      working: rows.filter((r) => r.attendance_status === "working").length,
      done: rows.filter((r) => r.attendance_status === "done").length,
      scheduled: rows.filter((r) => r.attendance_status === "scheduled").length,
      missingOut: rows.filter((r) => r.attendance_status === "missing_out").length,
      // 직원(staff)은 정산 제외라 일당 합계에 넣지 않는다.
      totalWage: rows.reduce((s, r) => s + (r.worker_type === "staff" ? 0 : r.final_wage), 0),
    },
  };
}

function assertTimes(workDate: string, clockInAt: Date | null, clockOutAt: Date | null) {
  if (clockOutAt && !clockInAt) throw badRequest("출근 시각 없이 퇴근 시각만 입력할 수 없습니다.");
  if (clockInAt && clockOutAt && clockOutAt <= clockInAt) throw badRequest("퇴근 시각은 출근 시각보다 늦어야 합니다.");
  if (clockInAt && clockInAt.getTime() > Date.now() + 60_000) throw badRequest("미래 시각으로 출근을 입력할 수 없습니다.");
  if (clockOutAt && clockOutAt.getTime() > Date.now() + 60_000) throw badRequest("미래 시각으로 퇴근을 입력할 수 없습니다.");
  if (clockInAt) {
    const d = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul" }).format(clockInAt);
    if (d !== workDate) throw badRequest("출근 시각은 근무일 날짜여야 합니다. 자정을 넘긴 시각은 퇴근 시각에만 입력할 수 있습니다.");
  }
}

function mapRecordError(e: unknown): never {
  if (pgCode(e) === "DW001") throw conflict("RECORD_CONFIRMED", "정산이 확정된 기록입니다. 확정을 해제한 뒤 수정해 주세요.");
  if (pgCode(e) === "23505") throw conflict("RECORD_CONFLICT", "같은 날짜의 기록이 있거나 퇴근하지 않은 다른 근무가 있습니다.");
  throw e;
}

/** 수동 출석 등록(여러 명 가능). 이미 기록이 있는 근무자는 건너뛴다. */
export async function addManualRecords(sql: Sql, input: {
  workerIds: string[]; workDate: string; clockInAt?: Date | null; clockOutAt?: Date | null; adminId: string;
}) {
  assertTimes(input.workDate, input.clockInAt ?? null, input.clockOutAt ?? null);
  const actor: Actor = { kind: "admin", adminId: input.adminId };
  return tx(sql, async (t) => {
    const created: string[] = [];
    const skipped: { workerId: string; reason: string }[] = [];
    for (const workerId of [...new Set(input.workerIds)]) {
      const [w] = await t<WorkerRow[]>`SELECT id, worker_number, name, is_active, base_daily_wage FROM workers WHERE id = ${workerId} FOR UPDATE`;
      if (!w) { skipped.push({ workerId, reason: "없는 근무자" }); continue; }
      if (!w.is_active) { skipped.push({ workerId, reason: `${w.name}: 비활성 근무자` }); continue; }
      const [exists] = await t`SELECT 1 FROM work_records WHERE worker_id = ${w.id} AND work_date = ${input.workDate} AND deleted_at IS NULL`;
      if (exists) { skipped.push({ workerId, reason: `${w.name}: 이미 출석부에 있음` }); continue; }
      if (input.clockInAt && !input.clockOutAt) {
        const [open] = await t`SELECT 1 FROM work_records WHERE worker_id = ${w.id} AND clock_in_at IS NOT NULL AND clock_out_at IS NULL AND deleted_at IS NULL`;
        if (open) { skipped.push({ workerId, reason: `${w.name}: 퇴근하지 않은 다른 근무가 있음` }); continue; }
      }
      const [r] = await t<{ id: string }[]>`
        INSERT INTO work_records (worker_id, work_date, clock_in_at, clock_out_at, source, created_by)
        VALUES (${w.id}, ${input.workDate}, ${input.clockInAt ?? null}, ${input.clockOutAt ?? null}, 'manual', ${input.adminId}) RETURNING id`;
      await t`INSERT INTO daily_wages (work_record_id, base_wage, actual_wage) VALUES (${r.id}, ${w.base_daily_wage}, ${await wageFor(t, input.workDate, w.base_daily_wage)})`;
      await logEvent(t, { workerId: w.id, workerNumber: w.worker_number, recordId: r.id, type: "manual_create", outcome: "success", actor });
      await audit(t, {
        administratorId: input.adminId, action: "attendance.manual_create", targetType: "work_record", targetId: r.id,
        after: { work_date: input.workDate, worker_number: w.worker_number, clock_in_at: input.clockInAt ?? null, clock_out_at: input.clockOutAt ?? null },
      });
      created.push(r.id);
    }
    return { created: created.length, skipped };
  }).catch(mapRecordError);
}

/** 전날 출석 인원을 해당 날짜 출석부로 불러온다. 시각은 비워 둔다. */
export async function copyPreviousDay(sql: Sql, workDate: string, adminId: string) {
  const rows = await sql<{ worker_id: string }[]>`
    SELECT r.worker_id FROM work_records r JOIN workers w ON w.id = r.worker_id
    WHERE r.work_date = ${workDate}::date - 1 AND r.deleted_at IS NULL AND w.is_active`;
  if (rows.length === 0) return { created: 0, skipped: [], previousCount: 0 };
  const result = await addManualRecords(sql, { workerIds: rows.map((r) => r.worker_id), workDate, adminId });
  return { ...result, previousCount: rows.length };
}

/** 출퇴근 시각 보정. 사유는 필수이며 변경 전후를 이력에 남긴다. */
export async function correctRecord(sql: Sql, input: {
  recordId: string; clockInAt: Date | null; clockOutAt: Date | null; reason: string; adminId: string;
}) {
  if (!input.reason.trim()) throw badRequest("수정 사유를 입력해 주세요.");
  return tx(sql, async (t) => {
    const [r] = await t<{ id: string; worker_id: string; worker_number: number; work_date: string; clock_in_at: Date | null; clock_out_at: Date | null; status: string }[]>`
      SELECT r.id, r.worker_id, w.worker_number, r.work_date::text AS work_date, r.clock_in_at, r.clock_out_at, dw.status
      FROM work_records r JOIN workers w ON w.id = r.worker_id JOIN daily_wages dw ON dw.work_record_id = r.id
      WHERE r.id = ${input.recordId} AND r.deleted_at IS NULL FOR UPDATE OF r`;
    if (!r) throw notFound("근무 기록을 찾을 수 없습니다.");
    if (r.status === "confirmed") throw conflict("RECORD_CONFIRMED", "정산이 확정된 기록입니다. 확정을 해제한 뒤 수정해 주세요.");
    assertTimes(r.work_date, input.clockInAt, input.clockOutAt);
    await t`UPDATE work_records SET clock_in_at = ${input.clockInAt}, clock_out_at = ${input.clockOutAt}, clock_out_auto = false WHERE id = ${r.id}`;
    await logEvent(t, { workerId: r.worker_id, workerNumber: r.worker_number, recordId: r.id, type: "correction", outcome: "success", actor: { kind: "admin", adminId: input.adminId } });
    await audit(t, {
      administratorId: input.adminId, action: "attendance.correct", targetType: "work_record", targetId: r.id, reason: input.reason.trim(),
      before: { clock_in_at: r.clock_in_at, clock_out_at: r.clock_out_at }, after: { clock_in_at: input.clockInAt, clock_out_at: input.clockOutAt },
    });
  }).catch(mapRecordError);
}

export async function deleteRecord(sql: Sql, input: { recordId: string; reason: string; adminId: string }) {
  if (!input.reason.trim()) throw badRequest("삭제 사유를 입력해 주세요.");
  return tx(sql, async (t) => {
    const [r] = await t<{ id: string; worker_id: string; worker_number: number; work_date: string; clock_in_at: Date | null; clock_out_at: Date | null; status: string }[]>`
      SELECT r.id, r.worker_id, w.worker_number, r.work_date::text AS work_date, r.clock_in_at, r.clock_out_at, dw.status
      FROM work_records r JOIN workers w ON w.id = r.worker_id JOIN daily_wages dw ON dw.work_record_id = r.id
      WHERE r.id = ${input.recordId} AND r.deleted_at IS NULL FOR UPDATE OF r`;
    if (!r) throw notFound("근무 기록을 찾을 수 없습니다.");
    if (r.status === "confirmed") throw conflict("RECORD_CONFIRMED", "정산이 확정된 기록은 삭제할 수 없습니다. 확정을 해제해 주세요.");
    await t`UPDATE work_records SET deleted_at = clock_timestamp(), deleted_by = ${input.adminId}, delete_reason = ${input.reason.trim()} WHERE id = ${r.id}`;
    await logEvent(t, { workerId: r.worker_id, workerNumber: r.worker_number, recordId: r.id, type: "delete", outcome: "success", actor: { kind: "admin", adminId: input.adminId } });
    await audit(t, {
      administratorId: input.adminId, action: "attendance.delete", targetType: "work_record", targetId: r.id, reason: input.reason.trim(),
      before: { work_date: r.work_date, clock_in_at: r.clock_in_at, clock_out_at: r.clock_out_at },
    });
  }).catch(mapRecordError);
}

export async function recordHistory(sql: Sql, recordId: string) {
  return sql`
    SELECT l.id, l.action, l.before, l.after, l.reason, l.created_at, a.display_name AS admin_name
    FROM audit_logs l LEFT JOIN administrators a ON a.id = l.administrator_id
    WHERE l.target_type IN ('work_record', 'daily_wage') AND l.target_id = ${recordId}
    ORDER BY l.created_at DESC`;
}

/**
 * 키오스크 상단 표시용: 오늘(한국 날짜) 출근을 찍은 근무자 수. 이름 등 개인 정보는 내주지 않는다.
 * count는 전체 인원이다. 배포 전부터 열려 있던 키오스크 화면이 이 칸만 읽으므로 남겨 둔다.
 */
export async function todayClockInCount(sql: Sql, now = new Date()) {
  const workDate = await kst(sql, now);
  const [c] = await sql<{ count: number; laborers: number; staff: number }[]>`
    SELECT count(DISTINCT r.worker_id)::int AS count,
      (count(DISTINCT r.worker_id) FILTER (WHERE w.worker_type = 'laborer'))::int AS laborers,
      (count(DISTINCT r.worker_id) FILTER (WHERE w.worker_type = 'staff'))::int AS staff
    FROM work_records r JOIN workers w ON w.id = r.worker_id
    WHERE r.work_date = ${workDate} AND r.clock_in_at IS NOT NULL AND r.deleted_at IS NULL`;
  return { workDate, count: c.count, laborers: c.laborers, staff: c.staff };
}
