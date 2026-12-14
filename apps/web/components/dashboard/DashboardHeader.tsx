"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";
import { LogoMark } from "@/components/shell/Logo";
import { PageNav, type NavLink } from "@/components/shell/SiteHeader";
import { APP_NAME } from "@/lib/config";
import { COMPANY } from "@/lib/dashboard/sample";
import { useFilters } from "./DashboardContext";

/** Fired by NewItemsList after an approve/reject so the badge recounts without a page load. */
export const PENDING_CHANGED = "dashboard:pending-changed";

/** Pending new items in the catalog database; null (no badge) until loaded or when the database is unavailable. */
function usePendingCount(revision: number): number | null {
  const path = usePathname();
  const [count, setCount] = useState<number | null>(null);
  useEffect(() => {
    let request: AbortController | undefined;
    const load = () => {
      request?.abort();
      const controller = new AbortController();
      request = controller;
      void fetch("/api/dashboard/proposed", { cache: "no-store", signal: controller.signal })
        .then((response) => (response.ok ? response.json() : null))
        .then((rows: unknown) => {
          if (!controller.signal.aborted) setCount(Array.isArray(rows) ? rows.length : null);
        })
        .catch(() => {
          if (!controller.signal.aborted) setCount(null);
        });
    };
    window.addEventListener(PENDING_CHANGED, load);
    load();
    return () => {
      window.removeEventListener(PENDING_CHANGED, load);
      request?.abort();
    };
  }, [path, revision]);
  return count;
}

function tabs(pending: number | null): NavLink[] {
  return [
    { href: "/dashboard", label: "Overview" },
    { href: "/dashboard/bins", label: "Bins", match: (p) => p.startsWith("/dashboard/bins") },
    { href: "/dashboard/live-footage", label: "Live footage", match: (p) => p.startsWith("/dashboard/live-footage") },
    { href: "/dashboard/new-items", label: "New items", badge: pending ?? undefined, match: (p) => p.startsWith("/dashboard/new-items") },
    { href: "/dashboard/catalog", label: "Catalog", match: (p) => p.startsWith("/dashboard/catalog") },
    { href: "/dashboard/sites", label: "Sites", match: (p) => p.startsWith("/dashboard/sites") },
  ];
}

/** Same header as the public site (logo left, PageNav right), with the company and the dashboard's own tabs. */
export function DashboardHeader() {
  const { mode, revision, sitesError } = useFilters();
  const pending = usePendingCount(revision);
  const status = mode === "postgres" ? "Live · Postgres" : mode === "sample_fallback" ? "Demo Preview" : sitesError ? "Data unavailable" : "Loading";
  const statusColor = mode === "postgres" ? "bg-forest" : mode === "sample_fallback" ? "bg-amber-500" : "bg-ink-2";
  return (
    <header className="flex flex-wrap items-center justify-between gap-x-7 gap-y-1 border-b border-rule-soft px-6 py-2.5 sm:px-10">
      <div className="flex min-h-11 flex-wrap items-center gap-3">
        <Link href="/dashboard" aria-label={`${APP_NAME}, dashboard overview`} className="flex items-center gap-2.5 text-forest-deep no-underline hover:text-forest-deep">
          <LogoMark />
          <span className="font-display text-2xl leading-none font-extrabold">{APP_NAME}</span>
        </Link>
        <span aria-hidden="true" className="h-5 w-px bg-rule" />
        <span className="text-base font-bold text-ink-2">{mode === "sample_fallback" ? COMPANY : "Dashboard"}</span>
        <span role="status" className="inline-flex items-center gap-1.5 rounded-full border border-rule-soft bg-card px-2.5 py-1 text-xs font-semibold text-ink-2">
          <span aria-hidden="true" className={`size-2 rounded-full ${statusColor}`} />
          {status}
        </span>
      </div>
      <PageNav pages={tabs(pending)} action={{ href: "/camera", label: "← Public site" }} label="Dashboard" />
    </header>
  );
}
