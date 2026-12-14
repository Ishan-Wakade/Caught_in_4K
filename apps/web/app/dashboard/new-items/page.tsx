import { Section } from "@/components/dashboard/charts";
import { NewItemsList } from "@/components/dashboard/NewItemsList";
import { getCatalogSnapshot } from "@/lib/dashboard/queries";

export const dynamic = "force-dynamic";

export default async function NewItemsPage() {
  const snapshot = await getCatalogSnapshot().catch(() => null);
  const pendingItems = snapshot?.items
    .filter(({ status }) => status === "pending")
    .sort((a, b) => new Date(b.last_seen_at).getTime() - new Date(a.last_seen_at).getTime()) ?? [];

  return (
    <>
      <div className="flex flex-col gap-2">
        <h1 className="m-0 font-display text-[40px] leading-none font-bold">New items</h1>
        <span className="text-[15px] text-ink-2">Review items the camera couldn&apos;t match. Approved items join your catalog.</span>
      </div>
      <Section>
        {snapshot ? (
          <NewItemsList initial={pendingItems} mode={snapshot.mode} />
        ) : (
          <p role="alert" className="m-0 text-[15px] text-clay-deep">The catalog database is unavailable.</p>
        )}
      </Section>
    </>
  );
}
