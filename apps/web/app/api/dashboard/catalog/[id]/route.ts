import { CoreError } from "@recyclone/core";
import { deleteCatalogItem, updateCatalogItem } from "@/lib/dashboard/db";
import { validateCatalogInput } from "@/lib/dashboard/queries";
import { body, requireManager, respond } from "../../../_core/http";

export const runtime = "nodejs";

type Context = { params: Promise<{ id: string }> };

async function catalogId(context: Context): Promise<string> {
  const { id } = await context.params;
  if (!id.trim() || id.length > 128 || id.includes("\0")) throw new CoreError(400, "Invalid item id");
  return id;
}

export async function PATCH(request: Request, context: Context) {
  return respond(async () => {
    requireManager(request);
    const patch = validateCatalogInput(await body(request), true);
    const id = await catalogId(context);
    const row = await updateCatalogItem(id, patch);
    if (!row) throw new CoreError(404, "Unknown item");
    return row;
  });
}

export async function DELETE(request: Request, context: Context) {
  return respond(async () => {
    requireManager(request);
    const id = await catalogId(context);
    if (!await deleteCatalogItem(id)) throw new CoreError(404, "Unknown item");
    return { ok: true };
  });
}
