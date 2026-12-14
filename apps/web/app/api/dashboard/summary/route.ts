import { CoreError } from "@recyclone/core";
import { getSummary, parseRange } from "@/lib/dashboard/queries";
import { respond } from "../../_core/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return respond(async () => {
    const params = new URL(request.url).searchParams;
    const site = params.get("site");
    if (site && (site.length > 128 || site.includes("\0"))) throw new CoreError(400, "Invalid site");
    return getSummary({
      site: site === "all" ? null : site || null,
      range: parseRange(params.get("range")),
    });
  });
}
