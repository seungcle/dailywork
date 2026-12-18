import { beforeEach, describe, expect, it } from "vitest";
import { GET as listRoute } from "@/app/api/admin/workers/route";
import { GET as settlementRoute } from "@/app/api/admin/settlements/route";
import { addManualRecords } from "@/server/services/attendance";
import { settlementReport } from "@/server/services/settlement";
import { listWorkers } from "@/server/services/workers";
import { adminCookie, kst, noParams, request, resetDb, seedAdmin, seedWorker, sql } from "./helpers";

let admin: { id: string; token: string };
// 등록 순서: 하, 가, 나, 김(1), 박, 김(2) — 이름순과 등록순이 확실히 다르게 섞어 둔다.
const NAMES = ["하", "가", "나", "김", "박", "김"];
let ids: string[];

beforeEach(async () => {
  await resetDb();
  admin = await seedAdmin();
  ids = [];
  for (const name of NAMES) ids.push((await seedWorker(admin.id, { name })).id);
});

const D = "2026-05-04";
async function workAll() {
  const r = await addManualRecords(sql, { workerIds: ids, workDate: D, clockInAt: kst(`${D}T08:00:00`), clockOutAt: kst(`${D}T17:00:00`), adminId: admin.id });
  expect(r.created).toBe(ids.length);
}

describe("근무자 목록 정렬", () => {
  it("정렬을 지정하지 않으면 가나다순이고, 동명이인은 먼저 등록한 사람이 앞이다", async () => {
    const { rows } = await listWorkers(sql);
    expect(rows.map((r) => r.name)).toEqual(["가", "김", "김", "나", "박", "하"]);
    expect(rows.filter((r) => r.name === "김").map((r) => r.id)).toEqual([ids[3], ids[5]]);
  });

  it("API에 sort가 없으면(이전 화면) 가나다순으로 준다", async () => {
    const res = await listRoute(request("/api/admin/workers", { cookies: adminCookie(admin.token) }), noParams);
    const { rows } = await res.json();
    expect(rows.map((r: { name: string }) => r.name)).toEqual(["가", "김", "김", "나", "박", "하"]);
  });

  it("등록순은 등록번호 순서를 따른다", async () => {
    const asc = await (await listRoute(request("/api/admin/workers?sort=worker_number&dir=asc", { cookies: adminCookie(admin.token) }), noParams)).json();
    expect(asc.rows.map((r: { id: string }) => r.id)).toEqual(ids);
    const num = await (await listRoute(request("/api/admin/workers?sort=number&dir=desc", { cookies: adminCookie(admin.token) }), noParams)).json();
    expect(num.rows.map((r: { id: string }) => r.id)).toEqual([...ids].reverse());
  });

  it("이름 역순과 페이지 나눔도 서버 정렬을 따른다", async () => {
    const desc = await listWorkers(sql, { sort: "name", dir: "desc" });
    expect(desc.rows.map((r) => r.name)).toEqual(["하", "박", "나", "김", "김", "가"]);
    const p2 = await listWorkers(sql, { sort: "name", page: 2, pageSize: 4 });
    expect(p2.rows.map((r) => r.name)).toEqual(["박", "하"]);
  });

  it("모르는 정렬 값은 가나다순으로 처리한다", async () => {
    const res = await listRoute(request("/api/admin/workers?sort=bogus", { cookies: adminCookie(admin.token) }), noParams);
    expect(res.status).toBe(200);
    expect((await res.json()).rows.map((r: { name: string }) => r.name)).toEqual(["가", "김", "김", "나", "박", "하"]);
  });
});

describe("일당 정산 정렬", () => {
  it("기본은 가나다순, number는 등록순이다", async () => {
    await workAll();
    const byName = await settlementReport(sql, D, D);
    expect(byName.rows.map((r) => r.name)).toEqual(["가", "김", "김", "나", "박", "하"]);
    expect(byName.rows.filter((r) => r.name === "김").map((r) => r.worker_id)).toEqual([ids[3], ids[5]]);
    const byNumber = await settlementReport(sql, D, D, "number");
    expect(byNumber.rows.map((r) => r.worker_id)).toEqual(ids);
  });

  it("API는 sort가 없거나 모르는 값이면 가나다순, sort=number면 등록순이다", async () => {
    await workAll();
    const get = async (qs: string) => (await (await settlementRoute(request(`/api/admin/settlements?from=${D}&to=${D}${qs}`, { cookies: adminCookie(admin.token) }), noParams)).json()).rows as { worker_id: string; name: string }[];
    expect((await get("")).map((r) => r.name)).toEqual(["가", "김", "김", "나", "박", "하"]);
    expect((await get("&sort=bogus")).map((r) => r.name)).toEqual(["가", "김", "김", "나", "박", "하"]);
    expect((await get("&sort=number")).map((r) => r.worker_id)).toEqual(ids);
  });
});
