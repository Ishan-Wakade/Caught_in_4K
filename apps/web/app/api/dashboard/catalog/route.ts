import { listApproved, upsertCatalogItem } from "@/lib/dashboard/db";
import { getCatalogSnapshot, validateCatalogInput } from "@/lib/dashboard/queries";
import { body, requireManager, respond } from "../../_core/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request?: Request) {
  return respond(async () => {
    if (request && new URL(request.url).searchParams.get("fallback") === "1") {
      const { items } = await getCatalogSnapshot();
      return items.filter((item) => item.status === "approved");
    }
    return listApproved();
  });
}

export async function POST(request: Request) {
  return respond(async () => {
    requireManager(request);
    return upsertCatalogItem(validateCatalogInput(await body(request)));
  });
}
