import { adminRoute, dateParam } from "@/server/http";
import { SETTLEMENT_SORTS, settlementDetails, settlementReport, type SettlementSort } from "@/server/services/settlement";

export const GET = adminRoute(async ({ req, sql }) => {
  const from = dateParam(req, "from");
  const to = dateParam(req, "to");
  const workerId = req.nextUrl.searchParams.get("workerId");
  if (workerId) return { rows: await settlementDetails(sql, from, to, workerId) };
  // 정렬 값이 없거나 모르는 값이면 이름순으로 보여 준다(이전 화면은 sort를 보내지 않는다).
  const sort = req.nextUrl.searchParams.get("sort");
  return settlementReport(sql, from, to, SETTLEMENT_SORTS.includes(sort as SettlementSort) ? (sort as SettlementSort) : "name");
});
