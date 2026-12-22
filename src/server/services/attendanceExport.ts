// 고른 기간에 근무한 사람을 현장에서 쓰던 "출근부" 양식 엑셀로 만든다.
//
// 양식은 attendanceBook.ts가 읽는 것과 같다. 1행 날짜, 2행 머리글, 왼쪽에 사람 정보,
// 오른쪽에 날짜마다 [성함, 출근, 퇴근, 금액] 네 칸. 주민등록번호와 주소는 넣지 않는다.
import ExcelJS from "exceljs";
import type { Sql } from "../db";
import { audit } from "../audit";
import { badRequest, notFound } from "../errors";
import { autoClockOut, readAccount } from "./attendance";
import type { SettlementSort } from "./settlement";
import { formatClock, formatPhone } from "@/lib/format";

export const MAX_EXPORT_DAYS = 93;

const LEFT = [
  { head: "이름", width: 14 }, { head: "구분", width: 8 }, { head: "은행", width: 10 }, { head: "계좌번호", width: 20 },
  { head: "연락처", width: 15 }, { head: "근무일", width: 8 }, { head: "합계", width: 13 },
];
const DAY = [{ head: "성함", width: 11 }, { head: "출근", width: 7 }, { head: "퇴근", width: 7 }, { head: "금액", width: 11 }];
const HEADER_ROWS = 2;
const WON = "#,##0";
const TEXT = "@";

type ExportRow = {
  worker_id: string; name: string; phone: string | null; worker_type: "laborer" | "staff"; work_date: string;
  clock_in_at: Date | null; clock_out_at: Date | null; final_wage: number; payable: boolean;
  bank_name: string | null; account_number_enc: string | null;
};
type Day = { clockIn: string | null; clockOut: string | null; amount: number | null };
type Person = { name: string; type: string; bank: string; account: string; phone: string; days: Map<string, Day> };

const clock = (at: Date | null) => (at ? formatClock(at.toISOString()) : null);
const total = (amounts: (number | null)[]) => {
  const paid = amounts.filter((a): a is number => a !== null);
  return paid.length ? paid.reduce((s, a) => s + a, 0) : null;
};

function groupByWorker(rows: ExportRow[]) {
  const people = new Map<string, Person>();
  for (const r of rows) {
    let p = people.get(r.worker_id);
    if (!p) {
      p = {
        name: r.name, type: r.worker_type === "staff" ? "직원" : "작업자", bank: r.bank_name ?? "",
        account: r.account_number_enc ? readAccount(r.account_number_enc, r.worker_id, "export") ?? "확인 필요" : "",
        phone: r.phone ? formatPhone(r.phone) : "", days: new Map(),
      };
      people.set(r.worker_id, p);
    }
    p.days.set(r.work_date, { clockIn: clock(r.clock_in_at), clockOut: clock(r.clock_out_at), amount: r.payable ? r.final_wage : null });
  }
  return [...people.values()];
}

function buildSheet(ws: ExcelJS.Worksheet, people: Person[], dates: string[]) {
  const width = LEFT.length + dates.length * DAY.length;
  const dayCol = (i: number) => LEFT.length + i * DAY.length + 1;

  [...LEFT, ...dates.flatMap(() => DAY)].forEach((c, i) => {
    ws.getColumn(i + 1).width = c.width;
    ws.getCell(HEADER_ROWS, i + 1).value = c.head;
  });
  dates.forEach((date, i) => {
    const cell = ws.getCell(1, dayCol(i));
    cell.value = new Date(`${date}T00:00:00Z`); // 엑셀 날짜에는 시간대가 없어 UTC 자정으로 넣어야 그 날짜가 된다
    cell.numFmt = "yyyy-mm-dd";
    ws.mergeCells(1, dayCol(i), 1, dayCol(i) + DAY.length - 1);
  });

  // 이름 등은 문자열 값으로만 넣는다. "="로 시작해도 수식이 되지 않는다.
  for (const p of people) {
    ws.addRow([
      p.name, p.type, p.bank, p.account, p.phone, p.days.size, total([...p.days.values()].map((d) => d.amount)),
      ...dates.flatMap((date) => {
        const d = p.days.get(date);
        return d ? [p.name, d.clockIn, d.clockOut, d.amount] : [null, null, null, null];
      }),
    ]);
  }
  const amounts = (date?: string) => total(people.flatMap((p) => [...p.days].filter(([d]) => !date || d === date).map(([, d]) => d.amount)));
  ws.addRow([
    "합계", null, null, null, null, people.reduce((s, p) => s + p.days.size, 0), amounts() ?? 0,
    ...dates.flatMap((date) => [null, null, null, amounts(date)]),
  ]);

  const line = { style: "thin", color: { argb: "FFBFBFBF" } } as const;
  const border = { top: line, left: line, bottom: line, right: line };
  const lastRow = ws.rowCount;
  for (let r = 1; r <= lastRow; r++) {
    const header = r <= HEADER_ROWS;
    for (let c = 1; c <= width; c++) {
      const cell = ws.getCell(r, c);
      const head = c <= LEFT.length ? LEFT[c - 1].head : DAY[(c - LEFT.length - 1) % DAY.length].head;
      cell.border = border;
      if (header || r === lastRow) cell.font = { bold: true };
      if (header) {
        cell.alignment = { horizontal: "center", vertical: "middle" };
        cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFF2F2F2" } };
      } else if (head === "금액" || head === "합계") cell.numFmt = WON;
      else if (head === "계좌번호" || head === "연락처") cell.numFmt = TEXT;
      else if (head === "출근" || head === "퇴근") cell.alignment = { horizontal: "center" };
    }
  }
}

/**
 * 기간 안에 기록이 있는 사람을 출근부 엑셀로 만든다. 금액 규칙은 settlementReport와 같아 총합계가 정산 화면의 지급 예정액과 일치한다.
 * 직원(staff)은 출퇴근 시각만 나오고, 이미 확정된 일당이 있을 때만 금액이 나온다.
 * 계좌번호 전체가 담기므로 만들 때마다 이력을 남긴다(이력에 계좌 정보는 넣지 않는다).
 */
export async function exportAttendance(sql: Sql, input: { from: string; to: string; sort?: SettlementSort; adminId: string }) {
  const { from, to, sort = "name", adminId } = input;
  if (from > to) throw badRequest("시작일이 종료일보다 늦습니다.");
  if ((Date.parse(to) - Date.parse(from)) / 86_400_000 + 1 > MAX_EXPORT_DAYS) throw badRequest(`엑셀은 한 번에 최대 ${MAX_EXPORT_DAYS}일까지 받을 수 있습니다. 기간을 줄여 주세요.`);
  await autoClockOut(sql); // 정산 화면과 같이 18:00이 지난 근무는 퇴근이 채워진 상태로 내보낸다
  const rows = await sql<ExportRow[]>`
    SELECT w.id AS worker_id, w.name, w.phone, w.worker_type, r.work_date::text AS work_date, r.clock_in_at, r.clock_out_at, dw.final_wage,
      (w.worker_type = 'laborer' OR dw.status = 'confirmed') AS payable,
      a.bank_name, a.account_number_enc
    FROM work_records r JOIN workers w ON w.id = r.worker_id JOIN daily_wages dw ON dw.work_record_id = r.id
      LEFT JOIN worker_payment_accounts a ON a.worker_id = w.id AND a.is_current
    WHERE r.work_date BETWEEN ${from} AND ${to} AND r.deleted_at IS NULL
    ORDER BY ${sort === "number" ? sql`w.worker_number` : sql`w.name COLLATE "C", w.worker_number`}, r.work_date`;
  if (!rows.length) throw notFound("이 기간에는 근무 기록이 없어 받을 내용이 없습니다.");

  const people = groupByWorker(rows);
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet(`출근부 ${from}~${to}`, { views: [{ state: "frozen", xSplit: 1, ySplit: HEADER_ROWS }] });
  buildSheet(ws, people, [...new Set(rows.map((r) => r.work_date))].sort());
  const file = new Uint8Array(await wb.xlsx.writeBuffer());

  await audit(sql, { administratorId: adminId, action: "attendance.export", targetType: "excel", after: { from, to, workers: people.length } });
  return { file, filename: `출근부_${from}_${to}.xlsx` };
}
