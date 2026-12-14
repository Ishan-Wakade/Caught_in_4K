import { CoreError } from "@recyclone/core";
import { ingestAnnouncements } from "@/lib/dashboard/db";
import {
  announcementsToCsv,
  getAnnouncements,
  parseDestination,
  parseRange,
  parseSource,
  validateAnnouncementInput,
} from "@/lib/dashboard/queries";
import { body, requireWorker, respond } from "../../_core/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function integerParam(params: URLSearchParams, name: string, fallback: number, min: number, max: number): number {
  const input = params.get(name);
  if (input === null) return fallback;
  const value = Number(input);
  if (!/^\d+$/.test(input) || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new CoreError(400, `Invalid ${name}`);
  }
  return value;
}

export async function GET(request: Request) {
  try {
    const params = new URL(request.url).searchParams;
    const site = params.get("site");
    const q = params.get("q")?.trim() ?? "";
    const format = params.get("format") ?? "json";
    if (format !== "json" && format !== "csv") throw new CoreError(400, "Invalid format");
    if (site && (site.length > 128 || site.includes("\0"))) throw new CoreError(400, "Invalid site");
    if (q.length > 200 || q.includes("\0")) throw new CoreError(400, "Invalid search text");

    const page = await getAnnouncements({
      site: site === "all" ? null : site || null,
      range: parseRange(params.get("range")),
      dest: parseDestination(params.get("dest")),
      source: parseSource(params.get("source")),
      q,
      limit: integerParam(params, "limit", 100, 1, 1000),
      offset: integerParam(params, "offset", 0, 0, Number.MAX_SAFE_INTEGER),
    });
    if (format === "json") return Response.json(page, { headers: { "Cache-Control": "no-store" } });
    return new Response(announcementsToCsv(page.rows), {
      headers: {
        "Cache-Control": "no-store",
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": 'attachment; filename="announcements.csv"',
      },
    });
  } catch (error) {
    return respond(async () => { throw error; });
  }
}

export async function POST(request: Request) {
  return respond(async () => {
    requireWorker(request);
    const input = await body(request);
    let items: unknown = input;
    if (input && typeof input === "object" && !Array.isArray(input)) {
      if ("items" in input) items = input.items;
      else if ("announcements" in input) items = input.announcements;
      else if ("id" in input) items = [input];
    }
    if (!Array.isArray(items) || !items.length) throw new CoreError(400, "Expected at least one announcement");
    if (items.length > 100) throw new CoreError(413, "Expected at most 100 announcements");
    return ingestAnnouncements(items.map((item: unknown) => validateAnnouncementInput(item)));
  });
}
