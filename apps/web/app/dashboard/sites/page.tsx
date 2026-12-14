"use client";

import { Section } from "@/components/dashboard/charts";
import { useDashboardData, useFilters } from "@/components/dashboard/DashboardContext";
import { ago, num } from "@/lib/dashboard/format";
import type { CameraHealth, DashboardBinsResponse } from "@/lib/dashboard/types";

const CAMERA_STATUS: Record<CameraHealth["status"], { label: string; dot: string }> = {
  online: { label: "Online", dot: "bg-compost" },
  degraded: { label: "Degraded", dot: "bg-amber-600" },
  offline: { label: "Offline", dot: "bg-clay-deep" },
};

function CameraRow({ camera }: { camera: CameraHealth }) {
  const status = CAMERA_STATUS[camera.status];
  return (
    <li className="grid gap-x-6 gap-y-1 py-3 text-sm sm:grid-cols-[minmax(0,1fr)_auto_minmax(0,1.2fr)_minmax(0,1.5fr)] sm:items-center">
      <span className="font-medium text-ink">{camera.name}</span>
      <span className="flex items-center gap-2 text-ink-2">
        <span aria-hidden="true" className={`size-2 shrink-0 rounded-full ${status.dot}`} />
        {status.label}
      </span>
      <span className="flex flex-wrap items-center gap-2 text-ink-2">
        {camera.model_backend && (
          <span className="max-w-full break-words rounded-full bg-paper-deep px-2 py-0.5 text-xs font-medium">
            {camera.model_backend}
          </span>
        )}
        <span className="whitespace-nowrap tabular-nums">{camera.fps == null ? "FPS unavailable" : `${num(camera.fps)} FPS`}</span>
      </span>
      <span className="text-muted">
        {camera.last_heartbeat_at ? (
          <>Last heartbeat <time dateTime={camera.last_heartbeat_at}>{ago(camera.last_heartbeat_at)}</time></>
        ) : "No heartbeat recorded"}
      </span>
    </li>
  );
}

export default function SitesPage() {
  const { sites, sitesError, mode } = useFilters();
  const { data: bins, error: binsError } = useDashboardData<DashboardBinsResponse>("/api/dashboard/bins?range=7d");
  const totals = new Map(bins?.sites.map((site) => [site.site_id, site.total]));

  return (
    <>
      <h1 className="m-0 font-display text-[40px] leading-none font-bold">Sites</h1>
      {sitesError && <p role="alert" className="text-clay-deep">Unable to refresh site and camera data.</p>}
      {!mode && !sitesError && <p role="status" className="text-muted">Loading sites…</p>}
      {mode && sites.length === 0 && <p className="text-muted">No sites to show.</p>}
      {binsError && <p role="alert" className="text-clay-deep">Unable to refresh seven-day guidance counts.</p>}
      {sites.map((site) => {
        const total = totals.get(site.id);
        return (
          <Section key={site.id} title={site.name}>
            {total != null && (
              <p className="m-0 text-sm text-ink-2">
                <strong className="tabular-nums">{num(total)}</strong> {total === 1 ? "item" : "items"} guided in the last 7 days
              </p>
            )}
            {site.cameras.length === 0 ? (
              <p className="m-0 text-sm text-muted">No cameras reporting.</p>
            ) : (
              <ul className="m-0 list-none divide-y divide-rule-soft p-0">
                {site.cameras.map((camera) => <CameraRow key={camera.id} camera={camera} />)}
              </ul>
            )}
          </Section>
        );
      })}
    </>
  );
}
