"use client";

import type { Range } from "@/lib/dashboard/types";
import { useFilters } from "./DashboardContext";

const RANGES: [Range, string][] = [["today", "Today"], ["7d", "Last 7 days"], ["30d", "Last 30 days"]];

function Toggles<T extends string>({ label, options, value, onChange }: { label: string; options: [T, string][]; value: T; onChange: (v: T) => void }) {
  return (
    <div role="group" aria-label={label} className="flex flex-wrap rounded-lg border border-rule-soft bg-card p-0.5">
      {options.map(([v, text]) => (
        <button
          key={v}
          type="button"
          aria-pressed={v === value}
          onClick={() => onChange(v)}
          className={`min-h-9 cursor-pointer rounded-md px-3 text-[15px] ${v === value ? "bg-forest font-bold text-card" : "font-medium text-ink-2 hover:text-ink"}`}
        >
          {text}
        </button>
      ))}
    </div>
  );
}

export function Filters({ showRange = true }: { showRange?: boolean }) {
  const { site, setSite, range, setRange, sites, liveRefresh, setLiveRefresh, refresh } = useFilters();
  return (
    <div className="flex flex-wrap items-center gap-3">
      <Toggles label="Site" value={site} onChange={setSite} options={[["all", "All sites"], ...sites.map(({ id, name }): [string, string] => [id, name])]} />
      {showRange && <Toggles label="Date range" value={range} onChange={setRange} options={RANGES} />}
      <div className="flex items-center gap-2 sm:ml-auto">
        <button
          type="button"
          aria-pressed={liveRefresh}
          aria-label="Live refresh"
          onClick={() => setLiveRefresh(!liveRefresh)}
          className={`inline-flex min-h-9 cursor-pointer items-center gap-1.5 rounded-md border border-rule-soft px-3 text-sm font-semibold ${liveRefresh ? "bg-forest text-card" : "bg-card text-ink-2 hover:text-ink"}`}
        >
          <span aria-hidden="true" className="size-1.5 rounded-full bg-current" />
          Live
        </button>
        <button
          type="button"
          onClick={refresh}
          className="min-h-9 cursor-pointer rounded-md border border-rule-soft bg-card px-3 text-sm font-semibold text-ink-2 hover:text-ink"
        >
          Refresh
        </button>
      </div>
    </div>
  );
}
