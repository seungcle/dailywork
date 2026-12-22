import { z } from "zod";
import { adminRoute, parseBody } from "@/server/http";
import { dateStr } from "@/server/schemas";
import { exportAttendance } from "@/server/services/attendanceExport";
import { SETTLEMENT_SORTS } from "@/server/services/settlement";

const schema = z.object({ from: dateStr, to: dateStr, sort: z.enum(SETTLEMENT_SORTS).optional() });

// 계좌번호 전체가 담기고 이력을 남기므로, 계좌번호 조회와 같이 POST로만 받는다(다른 사이트에서 온 요청은 adminRoute가 막는다).
export const POST = adminRoute(async ({ req, sql, admin }) => {
  const { file, filename } = await exportAttendance(sql, { ...(await parseBody(req, schema)), adminId: admin.id });
  return new Response(file, {
    headers: {
      "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "Content-Disposition": `attachment; filename="attendance.xlsx"; filename*=UTF-8''${encodeURIComponent(filename)}`,
      "Cache-Control": "no-store",
    },
  });
});
