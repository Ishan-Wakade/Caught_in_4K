"use client";

import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import type { DashboardSitesResponse, DataMode, Range, SiteWithCameras } from "@/lib/dashboard/types";

type Filters = {
  site: string;
  setSite: (site: string) => void;
  range: Range;
  setRange: (range: Range) => void;
  sites: SiteWithCameras[];
  sitesError: string | null;
  mode: DataMode | null;
  liveRefresh: boolean;
  setLiveRefresh: (enabled: boolean) => void;
  revision: number;
  refresh: () => void;
};

type DashboardResult<T> = { data: T | null; error: string | null };
type DashboardRequest<T> = DashboardResult<T> & { url: string };

const Ctx = createContext<Filters | null>(null);
const EMPTY_SITES: SiteWithCameras[] = [];
const EVENTS = ["dashboard", "message", "announcement", "heartbeat", "catalog"];

function useDashboardRequest<T>(url: string, revision: number): DashboardResult<T> {
  const [result, setResult] = useState<DashboardRequest<T> | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      try {
        const response = await fetch(url, { cache: "no-store", signal: controller.signal });
        if (!response.ok) throw new Error(`Dashboard request failed (${response.status}).`);
        const data = (await response.json()) as T;
        if (!controller.signal.aborted) setResult({ url, data, error: null });
      } catch (error) {
        if (!controller.signal.aborted) {
          const message = error instanceof Error ? error.message : "Dashboard data is unavailable.";
          setResult((previous) => ({
            url,
            data: previous?.url === url ? previous.data : null,
            error: message,
          }));
        }
      }
    }
    void load();
    return () => controller.abort();
  }, [url, revision]);

  return result?.url === url ? result : { data: null, error: null };
}

/** Site and date range stay selected when switching dashboard tabs. */
export function DashboardProvider({ children }: { children: ReactNode }) {
  const [site, setSite] = useState("all");
  const [range, setRange] = useState<Range>("7d");
  const [liveRefresh, setLive] = useState(true);
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision((current) => current + 1), []);
  const setLiveRefresh = useCallback((enabled: boolean) => {
    setLive(enabled);
    if (enabled) refresh();
  }, [refresh]);
  const { data, error } = useDashboardRequest<DashboardSitesResponse>("/api/dashboard/sites", revision);

  useEffect(() => {
    if (!liveRefresh || typeof EventSource === "undefined") return;
    const stream = new EventSource("/api/dashboard/stream");
    // The stream doesn't replay events missed during a disconnect.
    let connectedBefore = false;
    stream.onopen = () => {
      if (connectedBefore) refresh();
      connectedBefore = true;
    };
    for (const event of EVENTS) stream.addEventListener(event, refresh);
    return () => {
      stream.onopen = null;
      for (const event of EVENTS) stream.removeEventListener(event, refresh);
      stream.close();
    };
  }, [liveRefresh, refresh]);

  return (
    <Ctx.Provider value={{
      site,
      setSite,
      range,
      setRange,
      sites: data?.sites ?? EMPTY_SITES,
      sitesError: error,
      mode: data?.mode ?? null,
      liveRefresh,
      setLiveRefresh,
      revision,
      refresh,
    }}>
      {children}
    </Ctx.Provider>
  );
}

export function useFilters(): Filters {
  const filters = useContext(Ctx);
  if (!filters) throw new Error("useFilters must be used inside <DashboardProvider>");
  return filters;
}

export function dashboardQuery(site: string, range: Range): URLSearchParams {
  const params = new URLSearchParams({ range });
  if (site !== "all") params.set("site", site);
  return params;
}

export function useDashboardData<T>(url: string): DashboardResult<T> {
  const { revision } = useFilters();
  return useDashboardRequest<T>(url, revision);
}
