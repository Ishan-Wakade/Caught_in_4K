import { isDatabaseConfigured, listPending } from "@/lib/dashboard/db";
import { getCatalogSnapshot } from "@/lib/dashboard/queries";
import { respond } from "../../_core/http";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export async function GET() {
  return respond(async () => {
    if (!isDatabaseConfigured()) {
      const { items } = await getCatalogSnapshot();
      return items.filter((item) => item.status === "pending");
    }
    return listPending();
  });
}
