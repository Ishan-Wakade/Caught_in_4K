"use client";

import { DEST_COLOR, DEST_LABEL, DESTINATIONS, Section } from "@/components/dashboard/charts";
import { dashboardQuery, useDashboardData, useFilters } from "@/components/dashboard/DashboardContext";
import { Filters } from "@/components/dashboard/Filters";
import { num, pct } from "@/lib/dashboard/format";
import type { DashboardBinsResponse, Destination } from "@/lib/dashboard/types";
import { BinFigure } from "@/components/BinFigure";
import type { BinStatus } from "@/lib/types";

/**
 * Large, purely decorative echoes of the three bins, framing the page on both sides — this product tracks no real
 * fullness (see DestIcon below), so these use fixed, representative levels rather than claiming real data.
 */
const DECORATIVE_BIN: Record<"trash" | "recycling" | "compost", BinStatus> = {
  trash: {
    bin_id: "deco-trash", name: "Trash", station_id: "", station_name: "", camera_id: "", type: "trash",
    capacity_l: 100, estimated_fullness: 0.55, estimated_volume_l: 55, fullness_threshold: 0.8,
    observed_counts: [], unknown_count: 0, observed_total: 5, initial_contents_known: true, assumed_initial_l: 0,
    illustration: null, last_emptied_at: null,
  },
  recycling: {
    bin_id: "deco-recycling", name: "Recycling", station_id: "", station_name: "", camera_id: "", type: "recycling",
    capacity_l: 100, estimated_fullness: 0.45, estimated_volume_l: 45, fullness_threshold: 0.8,
    observed_counts: [], unknown_count: 0, observed_total: 4, initial_contents_known: true, assumed_initial_l: 0,
    illustration: null, last_emptied_at: null,
  },
  compost: {
    bin_id: "deco-compost", name: "Compost", station_id: "", station_name: "", camera_id: "", type: "compost",
    capacity_l: 100, estimated_fullness: 0.2, estimated_volume_l: 20, fullness_threshold: 0.8,
    observed_counts: [], unknown_count: 0, observed_total: 3, initial_contents_known: true, assumed_initial_l: 0,
    illustration: null, last_emptied_at: null,
  },
};

function FloatingBins({ side }: { side: "left" | "right" }) {
  return (
    <div
      aria-hidden="true"
      className={`pointer-events-none fixed top-1/2 z-10 hidden -translate-y-1/2 flex-col gap-8 2xl:flex ${side === "left" ? "left-6" : "right-6"}`}
    >
      <BinFigure bin={DECORATIVE_BIN.trash} height={220} showThreshold={false} />
      <BinFigure bin={DECORATIVE_BIN.recycling} height={220} showThreshold={false} />
      <BinFigure bin={DECORATIVE_BIN.compost} height={220} showThreshold={false} />
    </div>
  );
}

/**
 * Destination glyph, one size for all four so the card headers line up. The bins are the shape of the /bins drawing,
 * with no fill level (there's no fullness data here); special disposal isn't a bin, so it gets a warning sign.
 */
function DestIcon({ dest }: { dest: Destination }) {
  const c = DEST_COLOR[dest];
  return (
    <svg aria-hidden="true" width="20" height="22" viewBox="0 0 100 110" className="shrink-0">
      {dest === "none" ? (
        <>
          <path d="M50 8 Q55 8 58 13 L96 92 Q99 100 90 102 L10 102 Q1 100 4 92 L42 13 Q45 8 50 8 Z" fill={c} />
          <rect x="44" y="36" width="12" height="36" rx="6" fill="#FBF8F1" />
          <circle cx="50" cy="86" r="7" fill="#FBF8F1" />
        </>
      ) : (
        <>
          <rect x="37" y="4" width="26" height="12" rx="6" fill={c} />
          <rect x="6" y="14" width="88" height="14" rx="7" fill={c} />
          <path d="M14 34 L86 34 L80 100 Q79 106 73 106 L27 106 Q21 106 20 100 Z" fill={c} />
        </>
      )}
    </svg>
  );
}

/** One bin's count + most-announced items for a site, in the selected window. */
function BinCard({ dest, count, siteTotal, top }: {
  dest: Destination;
  count: number;
  siteTotal: number;
  top: DashboardBinsResponse["sites"][number]["items"];
}) {
  return (
    <div className="flex min-w-0 flex-col rounded-xl bg-paper-deep p-5">
      <span className="flex h-6 items-center justify-between gap-2 text-[15px] font-bold text-ink-2">
        {DEST_LABEL[dest]}
        <DestIcon dest={dest} />
      </span>
      <span className="mt-3 font-display text-[34px] leading-none font-extrabold text-ink tabular-nums">{num(count)}</span>
      <span className="mt-1 text-xs text-muted">{pct(count, siteTotal)} of site guidance</span>
      <ul className="m-0 mt-4 flex list-none flex-col divide-y divide-rule-soft border-t border-rule-soft p-0">
        {top.length === 0 && <li className="py-2 text-sm text-muted">Nothing yet</li>}
        {top.map(({ item_name: item, count: n }) => (
          <li key={item} className="flex justify-between gap-3 py-2 text-sm">
            <span className="text-ink">{item}</span>
            <span className="text-ink-2 tabular-nums">{num(n)}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

export default function BinsPage() {
  const { site, range } = useFilters();
  const query = dashboardQuery(site, range);
  const { data, error } = useDashboardData<DashboardBinsResponse>(`/api/dashboard/bins?${query}`);

  return (
    <>
      <FloatingBins side="left" />
      <FloatingBins side="right" />
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="flex flex-col gap-2">
          <h1 className="m-0 font-display text-[40px] leading-none font-bold">Bins</h1>
          <span className="text-[15px] text-ink-2">Voice guidance by destination and site</span>
        </div>
        <Filters />
      </div>
      {error && <p role="alert" className="text-clay-deep">Unable to refresh bin guidance.</p>}
      {!data && !error && <p role="status" className="text-muted">Loading bin guidance…</p>}
      {data?.sites.length === 0 && <p className="text-muted">No sites to show.</p>}
      {data?.sites.map(({ site_id, name, total, counts, items }) => (
        <Section key={site_id} title={name}>
          <p className="m-0 text-sm text-ink-2">
            <strong>{pct(counts.recycle + counts.compost, total - counts.none)} diversion rate</strong>
            {" · Recycling and compost share, excluding special disposal"}
          </p>
          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
            {DESTINATIONS.map((dest) => (
              <BinCard
                key={dest}
                dest={dest}
                count={counts[dest]}
                siteTotal={total}
                top={items.filter((item) => item.destination === dest).slice(0, 5)}
              />
            ))}
          </div>
        </Section>
      ))}
    </>
  );
}
