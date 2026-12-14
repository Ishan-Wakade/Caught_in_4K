import { getSites } from "@/lib/dashboard/queries";
import { respond } from "../../_core/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  return respond(getSites);
}
