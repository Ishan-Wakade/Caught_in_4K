"use client";

import Link from "next/link";
import { AnnouncementLog } from "@/components/dashboard/AnnouncementLog";
import { dashboardQuery, useDashboardData, useFilters } from "@/components/dashboard/DashboardContext";
import { Filters } from "@/components/dashboard/Filters";
import {
  ConfidenceMeter, DestinationBar, DESTINATIONS, DEST_LABEL, Legend, MetricPill,
  Section, SourceBreakdown, StackedColumns, Swatch, TableView, num, pct,
} from "@/components/dashboard/charts";
import type { DashboardBinsResponse, DashboardSummary, Destination, SiteWithCameras } from "@/lib/dashboard/types";

const RANGE_LABEL = { today: "Today", "7d": "Last 7 days", "30d": "Last 30 days" };
const MINUTE_FORMAT = new Intl.DateTimeFormat("en-US", {
  month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZone: "UTC", timeZoneName: "short",
});

function OfflineCameras({ site, sites }: { site: string; sites: SiteWithCameras[] }) {
  const offline = sites.filter((entry) => site === "all" || entry.id === site).flatMap((entry) =>
    entry.cameras.filter((camera) => camera.status === "offline").map((camera) => ({ ...camera, siteId: entry.id, siteName: entry.name })),
  );
  if (!offline.length) return null;

  return (
    <aside className="flex flex-col gap-2 rounded-xl border border-rule-soft bg-card px-4 py-3 text-sm text-ink-2">
      <Link href="/dashboard/sites" className="flex w-fit items-center gap-2 font-bold text-clay-deep">
        <span aria-hidden="true" className="h-2.5 w-2.5 rounded-full bg-clay-deep" />
        {offline.length === 1 ? "1 offline camera" : `${offline.length} offline cameras`}
      </Link>
      <ul className="m-0 flex list-none flex-wrap gap-x-4 gap-y-1 p-0">
        {offline.map((camera) => (
          <li key={JSON.stringify([camera.siteId, camera.id])}>
            {camera.siteName} · {camera.name}
            {camera.offline_since && <> · since <time dateTime={camera.offline_since}>{MINUTE_FORMAT.format(new Date(camera.offline_since))}</time></>}
          </li>
        ))}
      </ul>
    </aside>
  );
}

function TopItems({ data }: { data: DashboardBinsResponse }) {
  const byDestination: Record<Destination, Map<string, number>> = {
    compost: new Map(), recycle: new Map(), trash: new Map(), none: new Map(),
  };
  for (const site of data.sites) {
    for (const { item_name, destination, count } of site.items) {
      const items = byDestination[destination];
      items.set(item_name, (items.get(item_name) ?? 0) + count);
    }
  }

  return (
    <div className="grid gap-x-8 gap-y-6 sm:grid-cols-2 xl:grid-cols-4">
      {DESTINATIONS.map((dest) => {
        const items = [...byDestination[dest]]
          .sort(([aName, aCount], [bName, bCount]) => bCount - aCount || aName.localeCompare(bName))
          .slice(0, 5);
        return (
          <div key={dest}>
            <h3 className="m-0 flex items-center gap-2 pb-2 text-sm font-bold text-ink-2">
              <Swatch dest={dest} />
              {DEST_LABEL[dest]}
            </h3>
            {items.length ? (
              <ol className="m-0 list-none divide-y divide-rule-soft p-0">
                {items.map(([item, count]) => (
                  <li key={item} className="flex justify-between gap-4 py-2 text-sm">
                    <span className="min-w-0 wrap-break-word text-ink">{item}</span>
                    <span className="font-mono text-ink-2 tabular-nums">{num(count)}</span>
                  </li>
                ))}
              </ol>
            ) : <p className="m-0 text-sm text-muted">No items in this period.</p>}
          </div>
        );
      })}
    </div>
  );
}

export default function OverviewPage() {
  const { site, range, sites, sitesError } = useFilters();
  const query = dashboardQuery(site, range);
  const { data: summary, error: summaryError } = useDashboardData<DashboardSummary>(`/api/dashboard/summary?${query}`);
  const { data: bins, error: binsError } = useDashboardData<DashboardBinsResponse>(`/api/dashboard/bins?${query}`);
  const byHour = range === "today";

  return (
    <>
      <div className="flex flex-col gap-4">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <h1 className="m-0 font-display text-[40px] leading-none font-bold">Overview</h1>
          <Filters />
        </div>
        {sitesError && <p role="status" className="m-0 text-sm text-clay-deep">Camera status could not be refreshed.</p>}
        <OfflineCameras site={site} sites={sites} />
      </div>

      {summaryError && <p role="status" className="m-0 text-sm text-clay-deep">Guidance totals could not be refreshed.</p>}
      {summary ? (
        <>
          <Section>
            <div className="grid gap-6 lg:grid-cols-[minmax(12rem,1fr)_3fr]">
              <div className="flex flex-col gap-1.5">
                <span className="text-[15px] text-ink-2">Total Items Guided</span>
                <span className="font-display text-[64px] leading-none font-extrabold tracking-tight text-forest">{num(summary.total)}</span>
                <span className="text-sm text-muted">{RANGE_LABEL[range]} · Guidance announcements</span>
              </div>
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                {(["recycle", "compost", "trash", "none"] as const).map((dest) => (
                  <MetricPill key={dest} label={DEST_LABEL[dest]} value={num(summary.counts[dest])} detail={pct(summary.counts[dest], summary.total)} />
                ))}
                <MetricPill label="Diversion Rate" value={pct(summary.diversionRate, 1)} detail="Recycle and compost share, excluding special disposal" />
                <MetricPill label="Fallback" value={pct(summary.fallbackRate, 1)} detail={`${num(summary.sources.unsure + summary.sources.late)} announcements`} />
                <MetricPill label="Avg Confidence" value={<ConfidenceMeter value={summary.avgConfidence} />} detail="Reported model score" />
                <MetricPill label="Avg Voice Latency" value={summary.avgWaitedS === null ? "—" : `${summary.avgWaitedS.toFixed(2)} s`} />
              </div>
            </div>
          </Section>

          <div className="grid gap-4 lg:grid-cols-2">
            <Section title="Guidance by destination">
              <DestinationBar counts={summary.counts} />
            </Section>
            <Section title="Guidance by source">
              <SourceBreakdown sources={summary.sources} />
            </Section>
          </div>

          <Section title={byHour ? "Items guided by hour" : "Items guided by day"}>
            <Legend />
            <StackedColumns data={summary.buckets} labelEvery={byHour ? 4 : range === "30d" ? 5 : 1} />
            <TableView
              head={[byHour ? "Hour" : "Day", ...DESTINATIONS.map((dest) => DEST_LABEL[dest]), "Total"]}
              rows={summary.buckets.map((bucket) => [bucket.label, ...DESTINATIONS.map((dest) => bucket.counts[dest]), bucket.total])}
            />
          </Section>
        </>
      ) : !summaryError && <Section><p role="status" className="m-0 text-sm text-muted">Loading guidance totals…</p></Section>}

      <Section title="Top items by destination">
        {binsError && <p role="status" className="m-0 text-sm text-clay-deep">Top items could not be refreshed.</p>}
        {bins ? <TopItems data={bins} /> : !binsError && <p role="status" className="m-0 text-sm text-muted">Loading top items…</p>}
      </Section>
      <AnnouncementLog />
    </>
  );
}
