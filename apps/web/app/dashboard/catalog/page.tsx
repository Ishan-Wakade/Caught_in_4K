import { CatalogManager } from "@/components/dashboard/CatalogManager";
import { getCatalogSnapshot } from "@/lib/dashboard/queries";

export const dynamic = "force-dynamic";

export default async function CatalogPage() {
  try {
    const { items, mode } = await getCatalogSnapshot();
    return <CatalogManager initial={items.filter((item) => item.status === "approved")} mode={mode} />;
  } catch {
    return (
      <>
        <h1 className="m-0 font-display text-[40px] leading-none font-bold">Catalog</h1>
        <p role="alert" className="text-clay-deep">The catalog is unavailable. Reload to try again.</p>
      </>
    );
  }
}
