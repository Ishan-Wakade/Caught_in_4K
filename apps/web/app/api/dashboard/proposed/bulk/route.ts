import { CoreError } from "@recyclone/core";
import { bulkDecide } from "@/lib/dashboard/db";
import { parseDestination } from "@/lib/dashboard/queries";
import { body, requireManager, respond } from "../../../_core/http";

export const runtime = "nodejs";

export async function POST(request: Request) {
  return respond(async () => {
    requireManager(request);
    const input = await body(request);
    if (!input || typeof input !== "object" || !("ids" in input) || !Array.isArray(input.ids) || !input.ids.length) {
      throw new CoreError(400, "Expected a nonempty ids array");
    }
    if (input.ids.length > 100) throw new CoreError(413, "Expected at most 100 ids");
    const ids = input.ids.map((id: unknown) => {
      if (typeof id !== "string" || !id.trim() || id.length > 128 || id.includes("\0")) {
        throw new CoreError(400, "Invalid item id");
      }
      return id;
    });
    if (!("decision" in input) || (input.decision !== "approved" && input.decision !== "rejected")) {
      throw new CoreError(400, 'Expected decision: "approved" or "rejected"');
    }
    let destination;
    if ("destination" in input) {
      if (typeof input.destination !== "string") throw new CoreError(400, "Invalid destination");
      destination = parseDestination(input.destination) ?? undefined;
      if (!destination) throw new CoreError(400, "Invalid destination");
    }
    return { items: await bulkDecide([...new Set(ids)], input.decision, destination) };
  });
}
