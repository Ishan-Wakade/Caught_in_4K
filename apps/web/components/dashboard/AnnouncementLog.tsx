"use client";

import { useEffect, useState } from "react";
import { num, pct } from "@/lib/dashboard/format";
import type { AnnouncementPageResponse } from "@/lib/dashboard/types";
import { dashboardQuery, useDashboardData, useFilters } from "./DashboardContext";
import { DEST_LABEL, SOURCES, Section, Swatch } from "./charts";

const control = "rounded-lg border border-rule-soft bg-paper px-3 py-2 text-sm text-ink";
const button = `${control} cursor-pointer hover:border-forest disabled:cursor-default disabled:opacity-40`;
const pageSize = 25;
const exportSize = 1000;
const endpoint = "/api/dashboard/announcements";

export function AnnouncementLog() {
  const { site, range } = useFilters();
  const [dest, setDest] = useState("");
  const [source, setSource] = useState("");
  const [text, setText] = useState("");
  const [query, setQuery] = useState("");

  useEffect(() => {
    const timer = setTimeout(() => setQuery(text.trim()), 250);
    return () => clearTimeout(timer);
  }, [text]);

  const params = dashboardQuery(site, range);
  if (dest) params.set("dest", dest);
  if (source) params.set("source", source);
  if (query) params.set("q", query);
  const filters = params.toString();

  return (
    <Section title="Announcement log">
      <div className="flex flex-wrap gap-2">
        <input type="search" aria-label="Search by item name or ID" placeholder="Search by item name or ID"
          className={`${control} min-w-0 flex-1 basis-56`} maxLength={200} value={text}
          onChange={(e) => setText(e.target.value)} />
        <select aria-label="Destination" className={control} value={dest} onChange={(e) => setDest(e.target.value)}>
          <option value="">All destinations</option>
          {Object.entries(DEST_LABEL).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
        </select>
        <select aria-label="Source" className={control} value={source} onChange={(e) => setSource(e.target.value)}>
          <option value="">All sources</option>
          {Object.entries(SOURCES).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
        </select>
      </div>
      {/* Reset pagination on a filter change, while preserving it across live updates. */}
      <Results key={filters} filters={filters} searching={query !== text.trim()} />
    </Section>
  );
}

function Results({ filters, searching }: { filters: string; searching: boolean }) {
  const { sites } = useFilters();
  const [offset, setOffset] = useState(0);
  const { data, error } = useDashboardData<AnnouncementPageResponse>(
    `${endpoint}?${filters}&limit=${pageSize}&offset=${offset}&format=json`,
  );
  const total = data?.total ?? 0;
  // CSV uses the same pagination contract as JSON, with a maximum of 1,000 rows per request.
  const [batch, setBatch] = useState(0);
  const batches = Math.ceil(total / exportSize);
  const currentBatch = Math.max(0, Math.min(batch, batches - 1));
  const csv = `${endpoint}?${filters}&limit=${exportSize}&offset=${currentBatch * exportSize}&format=csv`;

  return (
    <>
      {error && <p role="alert" className="text-clay-deep">{error}</p>}
      <div className="flex flex-wrap items-center justify-between gap-3 text-sm">
        <span role="status" className="text-ink-2">
          {searching || (!data && !error) ? "Loading announcements…" :
            !data ? "Announcements unavailable" :
            !data.rows.length ? "No matching announcements on this page" :
            `${num(offset + 1)}–${num(offset + data.rows.length)} of ${num(total)} announcements`}
        </span>
        {!searching && data && total > 0 && (
          <div className="flex flex-wrap items-center gap-2">
            {batches > 1 && (
              <select aria-label="Rows to export" className={control} value={currentBatch}
                onChange={(e) => setBatch(Number(e.target.value))}>
                {Array.from({ length: batches }, (_, index) => (
                  <option key={index} value={index}>
                    Rows {num(index * exportSize + 1)}–{num(Math.min(total, (index + 1) * exportSize))}
                  </option>
                ))}
              </select>
            )}
            <a download className="font-bold text-forest underline underline-offset-4" href={csv}>Export CSV</a>
          </div>
        )}
      </div>
      {data && data.rows.length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <caption className="sr-only">Voice guidance by item and camera, newest first</caption>
            <thead className="text-ink-2">
              <tr>{["Time (UTC)", "Site / camera", "Item", "Destination", "Source", "Confidence", "Wait"].map((label) => (
                <th key={label} scope="col" className="whitespace-nowrap py-2 pr-4">{label}</th>
              ))}</tr>
            </thead>
            <tbody>
              {data.rows.map((row) => {
                const site = sites.find((s) => s.id === row.site_id);
                const camera = site?.cameras.find((c) => c.id === row.camera_id);
                return (
                  <tr key={row.id} className="border-t border-rule-soft align-top [&>td]:py-3 [&>td]:pr-4">
                    <td className="whitespace-nowrap tabular-nums">
                      <time dateTime={row.announced_at}>{new Date(row.announced_at).toISOString().slice(0, 19).replace("T", " ")}</time>
                    </td>
                    <td>{site?.name ?? row.site_id}<div className="text-muted">{camera?.name ?? row.camera_id}</div></td>
                    <td className="min-w-36 max-w-72 wrap-anywhere">
                      {row.spoken || row.reason ? (
                        <details>
                          <summary className="cursor-pointer font-semibold">{row.item_name}</summary>
                          <p className="mt-2 text-ink-2">{row.spoken || row.reason}</p>
                        </details>
                      ) : row.item_name}
                    </td>
                    <td><span className="flex items-center gap-2"><Swatch dest={row.destination} />{DEST_LABEL[row.destination]}</span></td>
                    <td>{SOURCES[row.source]}</td>
                    <td className="tabular-nums">{row.confidence === null ? "—" : pct(row.confidence, 1)}</td>
                    <td className="whitespace-nowrap tabular-nums">{row.waited_s === null ? "—" : `${row.waited_s.toFixed(2)} s`}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {(offset > 0 || total > pageSize) && (
        <nav aria-label="Announcement pages" className="flex flex-wrap items-center justify-end gap-3 text-sm">
          <button className={button} disabled={!offset} onClick={() => setOffset(0)}>First</button>
          <button className={button} disabled={!offset} onClick={() => setOffset(offset - pageSize)}>Previous</button>
          <span>Page {num(offset / pageSize + 1)}</span>
          <button className={button} disabled={offset + pageSize >= total} onClick={() => setOffset(offset + pageSize)}>Next</button>
        </nav>
      )}
    </>
  );
}
