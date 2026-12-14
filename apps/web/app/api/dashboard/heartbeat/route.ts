import { recordHeartbeat } from "@/lib/dashboard/db";
import { validateHeartbeatInput } from "@/lib/dashboard/queries";
import { body, requireWorker, respond } from "../../_core/http";

export const runtime = "nodejs";

export async function POST(request: Request) {
  return respond(async () => {
    requireWorker(request);
    await recordHeartbeat(validateHeartbeatInput(await body(request)));
    return { ok: true };
  });
}
