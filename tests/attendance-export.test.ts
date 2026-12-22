import { beforeEach, describe, expect, it, vi } from "vitest";
import ExcelJS from "exceljs";
import { POST as exportRoute } from "@/app/api/admin/settlements/export/route";
import { addManualRecords, deleteRecord } from "@/server/services/attendance";
import { readAttendanceBook } from "@/server/services/attendanceBook";
import { confirmWages, settlementReport, updateWage } from "@/server/services/settlement";
import { adminCookie, kst, noParams, request, resetDb, seedAdmin, seedWorker, sql } from "./helpers";

let admin: { id: string; token: string };
beforeEach(async () => { await resetDb(); admin = await seedAdmin(); });

const FROM = "2026-03-01", TO = "2026-03-25";
const RRN = "9001011234567", ACCOUNT = "0012345678901";

async function worked(workerId: string, date: string, clockIn: string | null = `${date}T08:50:00`, clockOut: string | null = `${date}T17:50:00`) {
  const r = await addManualRecords(sql, { workerIds: [workerId], workDate: date, clockInAt: clockIn ? kst(clockIn) : null, clockOutAt: clockOut ? kst(clockOut) : null, adminId: admin.id });
  expect(r.created).toBe(1);
  const [row] = await sql<{ id: string }[]>`SELECT id FROM work_records WHERE worker_id = ${workerId} AND work_date = ${date} AND deleted_at IS NULL`;
  return row.id;
}
const post = (body: unknown = { from: FROM, to: TO }, init: { cookies?: Record<string, string>; headers?: Record<string, string> } = { cookies: adminCookie(admin.token) }) =>
  exportRoute(request("/api/admin/settlements/export", { method: "POST", body, ...init }), noParams);

async function exported(body?: unknown) {
  const res = await post(body);
  expect(res.status).toBe(200);
  const buffer = Buffer.from(await res.arrayBuffer());
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer as never);
  const ws = wb.worksheets[0];
  const row = (r: number) => Array.from({ length: ws.columnCount }, (_, i) => ws.getCell(r, i + 1).value);
  return { res, buffer, ws, row };
}
const names = (ws: ExcelJS.Worksheet) => Array.from({ length: ws.rowCount - 2 }, (_, i) => ws.getCell(i + 3, 1).value);
const errorOf = async (res: Response) => ({ status: res.status, message: (await res.json()).error.message as string });
const auditRows = () => sql<{ administrator_id: string; after: unknown }[]>`SELECT administrator_id, after FROM audit_logs WHERE action = 'attendance.export'`;

describe("출근부 엑셀 받기", () => {
  it("출근부 양식으로 근무한 날짜만, 가나다순으로 담는다", async () => {
    const b = await seedWorker(admin.id, { name: "나근무", phone: "01022220002" });
    const a = await seedWorker(admin.id, { name: "가근무", phone: "01022220001", baseDailyWage: 100000, bankName: "국민", accountNumber: ACCOUNT, accountHolder: "가근무", rrn: RRN, address: "비밀주소 1" });
    await worked(b.id, "2026-03-02");
    await worked(a.id, "2026-03-02");
    const extra = await worked(a.id, "2026-03-05", "2026-03-05T08:50:00", "2026-03-06T01:30:00"); // 자정 넘긴 야근
    await updateWage(sql, { recordId: extra, extraPay: 50000, adminId: admin.id });

    const { res, ws, row } = await exported();
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("Content-Disposition")).toContain(`filename*=UTF-8''${encodeURIComponent(`출근부_${FROM}_${TO}.xlsx`)}`);
    const day = ["성함", "출근", "퇴근", "금액"];
    expect(row(2)).toEqual(["이름", "구분", "은행", "계좌번호", "연락처", "근무일", "합계", ...day, ...day]);
    expect([ws.getCell(1, 8).value, ws.getCell(1, 12).value]).toEqual([new Date("2026-03-02T00:00:00Z"), new Date("2026-03-05T00:00:00Z")]);
    expect(row(3)).toEqual(["가근무", "작업자", "국민", ACCOUNT, "010-2222-0001", 2, 250000, "가근무", "08:50", "17:50", 100000, "가근무", "08:50", "01:30", 150000]);
    expect(row(4)).toEqual(["나근무", "작업자", "", "", "010-2222-0002", 1, 150000, "나근무", "08:50", "17:50", 150000, null, null, null, null]);
    expect(row(5)).toEqual(["합계", null, null, null, null, 3, 400000, null, null, null, 250000, null, null, null, 150000]);
    expect(ws.rowCount).toBe(5);
    expect(ws.getCell(3, 11).numFmt).toBe("#,##0");
    expect(ws.getCell(3, 4).type).toBe(ExcelJS.ValueType.String);
    expect(ws.views[0]).toMatchObject({ state: "frozen", xSplit: 1, ySplit: 2 });
  });

  it("정산 화면에서 등록순을 고르면 등록순으로 담는다", async () => {
    const b = await seedWorker(admin.id, { name: "나근무" });
    const a = await seedWorker(admin.id, { name: "가근무" });
    for (const w of [a, b]) await worked(w.id, "2026-03-02");
    expect(names((await exported({ from: FROM, to: TO, sort: "number" })).ws)).toEqual(["나근무", "가근무", "합계"]);
  });

  it("받은 파일을 출근부 읽기로 다시 읽을 수 있다", async () => {
    const a = await seedWorker(admin.id, { name: "가근무", phone: "01022220001", baseDailyWage: 100000, bankName: "국민", accountNumber: ACCOUNT, accountHolder: "가근무" });
    const b = await seedWorker(admin.id, { name: "나근무", phone: "01022220002" });
    await worked(a.id, "2026-03-02");
    await worked(a.id, "2026-03-25");
    await worked(b.id, "2026-03-25");
    const read = await readAttendanceBook((await exported()).buffer);
    expect(read.dates).toEqual(["2026-03-02", "2026-03-25"]);
    const day = { clockIn: "08:50", clockOut: "17:50", note: "" };
    expect(read.people).toHaveLength(2);
    expect(read.people[0]).toMatchObject({ name: "가근무", bank: "국민", account: ACCOUNT, phone: "01022220001", rrn: "", address: "", days: [{ ...day, date: "2026-03-02", amount: 100000 }, { ...day, date: "2026-03-25", amount: 100000 }] });
    expect(read.people[1]).toMatchObject({ name: "나근무", phone: "01022220002", days: [{ ...day, date: "2026-03-25", amount: 150000 }] });
  });

  it("최대 기간(93일)을 매일 근무해도 마지막 날까지 다시 읽힌다", async () => {
    const w = await seedWorker(admin.id);
    await sql`WITH r AS (INSERT INTO work_records (worker_id, work_date, clock_in_at, clock_out_at, source)
        SELECT ${w.id}, d::date, d + interval '9 hours', d + interval '18 hours', 'manual' FROM generate_series('2026-01-01'::timestamp, '2026-04-03'::timestamp, '1 day') d RETURNING id)
      INSERT INTO daily_wages (work_record_id, base_wage, actual_wage) SELECT id, 1000, 1000 FROM r`;
    const read = await readAttendanceBook((await exported({ from: "2026-01-01", to: "2026-04-03" })).buffer);
    expect(read.dates).toHaveLength(93);
    expect(read.people[0].days).toHaveLength(93);
  });

  it("직원은 출퇴근 시각만 나오고 금액은 비며, 확정된 일당이 있을 때만 나온다", async () => {
    const s = await seedWorker(admin.id, { name: "가직원", workerType: "staff" });
    const c = await seedWorker(admin.id, { name: "나전환", baseDailyWage: 120000 });
    await worked(s.id, "2026-03-02");
    await worked(c.id, "2026-03-02");
    await confirmWages(sql, { from: FROM, to: TO, adminId: admin.id });
    await worked(c.id, "2026-03-03");
    await sql`UPDATE workers SET worker_type = 'staff' WHERE id = ${c.id}`;

    const { row } = await exported();
    expect([row(3)[1], ...row(3).slice(5)]).toEqual(["직원", 1, null, "가직원", "08:50", "17:50", null, null, null, null, null]);
    expect([row(4)[1], ...row(4).slice(5)]).toEqual(["직원", 2, 120000, "나전환", "08:50", "17:50", 120000, "나전환", "08:50", "17:50", null]);
    expect(row(5)[6]).toBe(120000);
    expect((await settlementReport(sql, FROM, TO)).summary.totalWage).toBe(120000);
  });

  it("직원만 근무한 기간도 받을 수 있고 총합계는 0원이다", async () => {
    const s = await seedWorker(admin.id, { workerType: "staff" });
    await worked(s.id, "2026-03-02");
    expect((await exported()).row(4)[6]).toBe(0);
  });

  it("총합계가 정산 화면의 지급 예정액과 같고, 기간 밖 기록과 삭제된 기록은 빠진다", async () => {
    const [a, b, outside, deleted, staff] = await Promise.all(["가", "나", "다", "라", "마"].map((n, i) => seedWorker(admin.id, { name: `${n}근무`, baseDailyWage: 100000 + i, workerType: i === 4 ? "staff" : "laborer" })));
    for (const d of [FROM, "2026-03-10", TO]) await worked(a.id, d);
    for (const d of ["2026-02-28", "2026-03-10", "2026-03-26"]) await worked(b.id, d);
    await worked(outside.id, "2026-03-26");
    await deleteRecord(sql, { recordId: await worked(deleted.id, "2026-03-11"), reason: "잘못 등록", adminId: admin.id });
    await worked(staff.id, "2026-03-10");

    const { ws, row } = await exported();
    expect(names(ws)).toEqual(["가근무", "나근무", "마근무", "합계"]);
    expect([8, 12, 16].map((c) => (ws.getCell(1, c).value as Date).toISOString().slice(0, 10))).toEqual([FROM, "2026-03-10", TO]);
    expect(ws.columnCount).toBe(19); // 근무가 없는 날짜는 칸을 만들지 않는다
    expect(row(6)[6]).toBe((await settlementReport(sql, FROM, TO)).summary.totalWage);
    expect(row(6)[6]).toBe(400001);
  });

  it("퇴근 전이거나 출근 시각이 없는 기록은 그 칸만 비운다", async () => {
    const open = await seedWorker(admin.id, { name: "가야근" });
    const none = await seedWorker(admin.id, { name: "나예정" });
    await worked(open.id, "2026-03-02", "2026-03-02T19:00:00", null); // 18시 이후 출근은 자동 퇴근 대상이 아니다
    await worked(none.id, "2026-03-02", null, null);
    const { row } = await exported();
    expect(row(3).slice(7)).toEqual(["가야근", "19:00", null, 150000]);
    expect(row(4).slice(7)).toEqual(["나예정", null, null, 150000]);
  });

  it("18:00이 지난 근무는 자동 퇴근이 채워진 상태로 담는다", async () => {
    const w = await seedWorker(admin.id);
    await worked(w.id, "2026-03-02", "2026-03-02T08:50:00", null);
    expect((await exported()).row(3)[9]).toBe("18:00");
  });

  it("주민등록번호와 주소는 파일 어디에도 없다", async () => {
    const w = await seedWorker(admin.id, { rrn: RRN, address: "비밀주소 1" });
    await worked(w.id, "2026-03-02");
    const { ws } = await exported();
    const all: string[] = [];
    ws.eachRow((r) => r.eachCell((c) => { all.push(String(c.value)); }));
    const text = all.join("|");
    expect(text).toContain("010-"); // 다른 정보는 실제로 읽혔다
    expect(text).not.toMatch(/주민|주소/);
    expect(text.replace(/-/g, "")).not.toContain(RRN);
  });

  it("수식처럼 생긴 이름도 글자로만 넣는다", async () => {
    const name = '=HYPERLINK("http://x","y")';
    await worked((await seedWorker(admin.id, { name })).id, "2026-03-02");
    const { ws } = await exported();
    for (const c of [1, 8]) {
      expect(ws.getCell(3, c).type).toBe(ExcelJS.ValueType.String);
      expect(ws.getCell(3, c).value).toBe(name);
    }
  });

  it("계좌를 읽지 못한 사람은 확인 필요로 표시하고 파일은 만든다", async () => {
    const w = await seedWorker(admin.id, { bankName: "국민", accountNumber: ACCOUNT, accountHolder: "가" });
    await worked(w.id, "2026-03-02");
    await sql`UPDATE worker_payment_accounts SET account_number_enc = 'broken' WHERE worker_id = ${w.id}`;
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try { expect((await exported()).row(3).slice(2, 4)).toEqual(["국민", "확인 필요"]); } finally { log.mockRestore(); }
  });
});

describe("출근부 엑셀 권한·이력·기간 확인", () => {
  it("로그인하지 않았거나 다른 사이트에서 온 요청은 막고 이력도 남기지 않는다", async () => {
    await worked((await seedWorker(admin.id)).id, "2026-03-02");
    expect((await post(undefined, {})).status).toBe(401);
    expect((await post(undefined, { cookies: adminCookie(admin.token), headers: { origin: "https://evil.example" } })).status).toBe(403);
    expect(await auditRows()).toHaveLength(0);
  });

  it("받을 때마다 계좌 정보 없이 기간과 인원만 이력에 남긴다", async () => {
    const w = await seedWorker(admin.id, { bankName: "국민", accountNumber: ACCOUNT, accountHolder: "가" });
    await worked(w.id, "2026-03-02");
    await worked(w.id, "2026-03-03");
    await exported();
    const rows = await auditRows();
    expect(rows.map((r) => ({ ...r }))).toEqual([{ administrator_id: admin.id, after: { from: FROM, to: TO, workers: 1 } }]);
  });

  it("기간이 뒤집혔거나 너무 길거나 형식이 틀리면 이유를 알려 준다", async () => {
    expect(await errorOf(await post({ from: TO, to: FROM }))).toEqual({ status: 400, message: "시작일이 종료일보다 늦습니다." });
    const long = await errorOf(await post({ from: "2026-01-01", to: "2026-04-04" })); // 94일
    expect(long.status).toBe(400);
    expect(long.message).toContain("최대 93일");
    expect((await post({ from: "2026-3-1", to: TO })).status).toBe(400);
    expect((await post({ from: FROM })).status).toBe(400);
  });

  it("근무 기록이 없는 기간은 빈 파일 대신 안내를 돌려준다", async () => {
    await seedWorker(admin.id);
    expect(await errorOf(await post())).toEqual({ status: 404, message: "이 기간에는 근무 기록이 없어 받을 내용이 없습니다." });
    expect(await auditRows()).toHaveLength(0);
  });
});
