import { beforeEach, describe, expect, it } from "vitest";
import { GET as listRoute, POST as createRoute } from "@/app/api/admin/workers/route";
import { GET as getRoute, PATCH as patchRoute } from "@/app/api/admin/workers/[id]/route";
import { GET as today } from "@/app/api/kiosk/today/route";
import { addManualRecords, clockIn, getDaily, todayClockInCount } from "@/server/services/attendance";
import { confirmWages, settlementDetails, settlementReport, unconfirmWages } from "@/server/services/settlement";
import { getDashboard } from "@/server/services/dashboard";
import { getWorker, listWorkers, updateWorker, workerInputSchema } from "@/server/services/workers";
import { adminCookie, kioskCookie, kst, noParams, request, resetDb, seedAdmin, seedKiosk, seedWorker, sql } from "./helpers";

let admin: { id: string; token: string };
beforeEach(async () => { await resetDb(); admin = await seedAdmin(); });

const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
const typeOf = async (id: string) => (await sql<{ worker_type: string }[]>`SELECT worker_type FROM workers WHERE id = ${id}`)[0].worker_type;

async function worked(workerId: string, date: string) {
  const r = await addManualRecords(sql, { workerIds: [workerId], workDate: date, clockInAt: kst(`${date}T08:00:00`), clockOutAt: kst(`${date}T17:00:00`), adminId: admin.id });
  expect(r.created).toBe(1);
  const [row] = await sql<{ id: string }[]>`SELECT id FROM work_records WHERE worker_id = ${workerId} AND work_date = ${date} AND deleted_at IS NULL`;
  return row.id;
}

describe("근무자 구분 등록·수정", () => {
  it("구분을 보내지 않으면 작업자로 등록된다(배포 전 화면 호환)", async () => {
    const res = await createRoute(request("/api/admin/workers", { method: "POST", body: { worker: { name: "김철수", phone: "01012345678" } }, cookies: adminCookie(admin.token) }), noParams);
    expect(res.status).toBe(200);
    const { id } = await res.json();
    expect(await typeOf(id)).toBe("laborer");
    const [log] = await sql<{ after: { worker_type: string } }[]>`SELECT after FROM audit_logs WHERE action = 'worker.create'`;
    expect(log.after.worker_type).toBe("laborer");
  });

  it("직원으로 등록하고 상세·목록에서 구분이 보인다", async () => {
    const res = await createRoute(request("/api/admin/workers", { method: "POST", body: { worker: { name: "박직원", phone: "01022223333", workerType: "staff" } }, cookies: adminCookie(admin.token) }), noParams);
    const { id } = await res.json();
    expect(await typeOf(id)).toBe("staff");
    const detail = await (await getRoute(request(`/api/admin/workers/${id}`, { cookies: adminCookie(admin.token) }), ctx(id))).json();
    expect(detail.worker.worker_type).toBe("staff");
    const list = await (await listRoute(request("/api/admin/workers?type=staff", { cookies: adminCookie(admin.token) }), noParams)).json();
    expect(list.rows.map((r: { id: string; worker_type: string }) => [r.id, r.worker_type])).toEqual([[id, "staff"]]);
  });

  it("잘못된 구분 값은 거절한다", async () => {
    const res = await createRoute(request("/api/admin/workers", { method: "POST", body: { worker: { name: "x", phone: "01012345678", workerType: "boss" } }, cookies: adminCookie(admin.token) }), noParams);
    expect(res.status).toBe(400);
  });

  it("수정 때 구분을 바꾸면 감사 로그에 남고, 보내지 않으면 그대로 둔다", async () => {
    const w = await seedWorker(admin.id, { name: "이수정", phone: "01044445555" });
    const patch = (body: unknown) => patchRoute(request(`/api/admin/workers/${w.id}`, { method: "PATCH", body, cookies: adminCookie(admin.token) }), ctx(w.id));
    expect((await patch({ name: "이수정", phone: "01044445555", workerType: "staff" })).status).toBe(200);
    expect(await typeOf(w.id)).toBe("staff");
    const [log] = await sql<{ before: { worker_type: string }; after: { worker_type: string } }[]>`SELECT before, after FROM audit_logs WHERE action = 'worker.update'`;
    expect([log.before.worker_type, log.after.worker_type]).toEqual(["laborer", "staff"]);

    expect((await patch({ name: "이수정", phone: "01044445555", memo: "구분 없이 수정" })).status).toBe(200);
    expect(await typeOf(w.id)).toBe("staff");

    await updateWorker(sql, w.id, workerInputSchema.parse({ name: "이수정", phone: "01044445555", workerType: "laborer" }), admin.id);
    expect((await getWorker(sql, w.id)).worker_type).toBe("laborer");
  });

  it("목록 필터: 작업자만, 직원만, 전체", async () => {
    await seedWorker(admin.id);
    await seedWorker(admin.id, { workerType: "staff" });
    expect((await listWorkers(sql, { type: "laborer" })).total).toBe(1);
    expect((await listWorkers(sql, { type: "staff" })).total).toBe(1);
    expect((await listWorkers(sql)).total).toBe(2);
  });
});

describe("키오스크 오늘 출근 인원", () => {
  it("전체 count는 그대로 두고 작업자·직원을 나눠 알려 준다", async () => {
    const now = kst("2026-11-20T09:00:00");
    const a = await seedWorker(admin.id);
    const b = await seedWorker(admin.id);
    const s = await seedWorker(admin.id, { workerType: "staff" });
    for (const w of [a, b, s]) await clockIn(sql, { workerNumber: w.worker_number, actor: { kind: "admin", adminId: admin.id }, now });
    expect(await todayClockInCount(sql, now)).toEqual({ workDate: "2026-11-20", count: 3, laborers: 2, staff: 1 });
  });

  it("API 응답에도 count와 나눈 인원이 함께 온다", async () => {
    const k = await seedKiosk(admin.id);
    const s = await seedWorker(admin.id, { workerType: "staff" });
    await clockIn(sql, { workerNumber: s.worker_number, actor: { kind: "kiosk", deviceId: k.id } });
    const body = await (await today(request("/api/kiosk/today", { cookies: kioskCookie(k.token) }), noParams)).json();
    expect(body).toMatchObject({ count: 1, laborers: 0, staff: 1 });
  });
});

describe("직원은 정산 제외", () => {
  const D = "2026-03-02";

  it("기록·일당 행은 그대로 만들어지고 출석부에는 보이지만 일당 합계에서는 빠진다", async () => {
    const a = await seedWorker(admin.id, { baseDailyWage: 150000 });
    const s = await seedWorker(admin.id, { baseDailyWage: 100000, workerType: "staff" });
    await worked(a.id, D);
    await worked(s.id, D);
    const [{ n }] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM daily_wages`;
    expect(n).toBe(2);
    const daily = await getDaily(sql, D);
    expect(daily.rows.map((r) => r.worker_type).sort()).toEqual(["laborer", "staff"]);
    expect(daily.summary.total).toBe(2);
    expect(daily.summary.totalWage).toBe(150000);
  });

  it("정산 집계와 상세에서 빠지고, 확정해도 직원 일당은 미확정으로 남는다", async () => {
    const a = await seedWorker(admin.id, { baseDailyWage: 150000 });
    const s = await seedWorker(admin.id, { baseDailyWage: 100000, workerType: "staff" });
    const ra = await worked(a.id, D);
    const rs = await worked(s.id, D);

    const report = await settlementReport(sql, D, D);
    expect(report.rows.map((r) => r.worker_id)).toEqual([a.id]);
    expect(report.summary).toMatchObject({ workers: 1, totalWage: 150000, pendingCount: 1 });
    expect(await settlementDetails(sql, D, D, s.id)).toEqual([]);
    expect((await settlementDetails(sql, D, D, a.id)).length).toBe(1);

    // 기간 전체, 근무자 지정, 기록 지정 어느 쪽으로도 직원 일당은 확정되지 않는다.
    expect((await confirmWages(sql, { from: D, to: D, workerIds: [s.id], adminId: admin.id })).confirmed).toBe(0);
    expect((await confirmWages(sql, { from: D, to: D, recordIds: [rs], adminId: admin.id })).confirmed).toBe(0);
    expect((await confirmWages(sql, { from: D, to: D, adminId: admin.id })).confirmed).toBe(1);
    const status = Object.fromEntries((await sql<{ id: string; status: string }[]>`SELECT work_record_id AS id, status FROM daily_wages`).map((r) => [r.id, r.status]));
    expect(status).toEqual({ [ra]: "confirmed", [rs]: "pending" });
  });

  it("대시보드 미확정 건수·금액에서 직원을 뺀다", async () => {
    const a = await seedWorker(admin.id, { baseDailyWage: 150000 });
    const s = await seedWorker(admin.id, { baseDailyWage: 100000, workerType: "staff" });
    await worked(a.id, D);
    await worked(s.id, D);
    const d = await getDashboard(sql);
    expect(d.pending).toEqual({ count: 1, total: 150000 });
  });

  it("작업자를 직원으로 바꾸면 그때부터 정산에서 빠지고, 다시 작업자로 돌리면 돌아온다", async () => {
    const w = await seedWorker(admin.id, { baseDailyWage: 150000 });
    await worked(w.id, D);
    expect((await settlementReport(sql, D, D)).rows).toHaveLength(1);
    await sql`UPDATE workers SET worker_type = 'staff' WHERE id = ${w.id}`;
    expect((await settlementReport(sql, D, D)).rows).toHaveLength(0);
    await sql`UPDATE workers SET worker_type = 'laborer' WHERE id = ${w.id}`;
    expect((await settlementReport(sql, D, D)).rows).toHaveLength(1);
  });
  it("이미 확정된 일당은 직원으로 바꿔도 정산 화면에 남아 확정을 해제할 수 있다", async () => {
    const w = await seedWorker(admin.id, { baseDailyWage: 150000 });
    await worked(w.id, D);
    expect((await confirmWages(sql, { from: D, to: D, adminId: admin.id })).confirmed).toBe(1);
    await sql`UPDATE workers SET worker_type = 'staff' WHERE id = ${w.id}`;
    const report = await settlementReport(sql, D, D);
    expect(report.rows.map((r) => [r.worker_id, r.confirmed_count])).toEqual([[w.id, 1]]);
    const details = await settlementDetails(sql, D, D, w.id);
    expect(details).toHaveLength(1);
    expect((await unconfirmWages(sql, { recordIds: [details[0].record_id as string], reason: "직원 전환", adminId: admin.id })).unconfirmed).toBe(1);
    expect((await settlementReport(sql, D, D)).rows).toHaveLength(0);
  });
});
