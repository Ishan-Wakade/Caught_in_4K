"use client";

import { useState, type FormEvent } from "react";
import { Section, Swatch } from "@/components/dashboard/charts";
import type { CatalogRow } from "@/lib/dashboard/db";
import type { DataMode, Destination } from "@/lib/dashboard/types";
import { DEST_LABEL } from "@/lib/dashboard/sample";
import { askForManagerToken, getManagerToken } from "@/lib/managerToken";

const destinations = ["recycle", "compost", "trash", "none"] as const;
type DestinationFilter = Destination | "all";
type SortColumn = "name" | "destination" | "times_seen";
type SortDirection = "asc" | "desc";
const columns: { key: SortColumn; label: string }[] = [
  { key: "name", label: "Item" },
  { key: "destination", label: "Destination" },
  { key: "times_seen", label: "Times seen" },
];

export function filterAndSortCatalog(
  rows: readonly CatalogRow[],
  search: string,
  destination: DestinationFilter,
  sortBy: SortColumn,
  direction: SortDirection,
): CatalogRow[] {
  const query = search.trim().toLowerCase();
  return rows.filter((row) =>
    (destination === "all" || row.destination === destination)
    && [row.name, row.basis, row.reason ?? ""].some((value) => value.toLowerCase().includes(query)),
  ).sort((a, b) => {
    const order = sortBy === "times_seen" ? a.times_seen - b.times_seen : a[sortBy].localeCompare(b[sortBy]);
    return order * (direction === "desc" ? -1 : 1) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id);
  });
}

export function catalogToCsv(rows: readonly CatalogRow[]): string {
  const fields = ["id", "name", "destination", "times_seen", "basis", "reason"] as const;
  const lines = rows.map((row) => fields.map((field) => {
    const raw = String(row[field] ?? "");
    const safe = /^[\s\uFEFF]*[=+@\-\t\r\n]/.test(raw) ? "'" + raw : raw;
    return '"' + safe.replaceAll('"', '""') + '"';
  }).join(","));
  return [fields.join(","), ...lines].join("\r\n") + "\r\n";
}

const button = "min-h-10 rounded-lg border border-rule px-3 text-sm font-medium text-ink hover:border-forest disabled:opacity-50";
const input = "min-h-10 rounded-lg border border-rule bg-card px-3 text-sm text-ink";
const heading = "border-b border-rule px-3 py-2 text-left text-xs font-medium text-muted";

function CatalogForm({
  row, busy, onSubmit, onCancel,
}: {
  row?: CatalogRow;
  busy: boolean;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  onCancel: () => void;
}) {
  return (
    <form onSubmit={onSubmit}>
      <fieldset disabled={busy} className="grid gap-3 sm:grid-cols-2">
        <label className="grid gap-1 text-sm">Name
          <input className={input} name="name" required maxLength={256} defaultValue={row?.name} />
        </label>
        <label className="grid gap-1 text-sm">Destination
          <select className={input} name="destination" defaultValue={row?.destination ?? ""} required>
            <option value="" disabled>Choose a destination</option>
            {destinations.map((dest) => <option key={dest} value={dest}>{DEST_LABEL[dest]}</option>)}
          </select>
        </label>
        <label className="grid gap-1 text-sm">Rule basis
          <textarea className={input + " py-2"} name="basis" required maxLength={1024} defaultValue={row?.basis} />
        </label>
        <label className="grid gap-1 text-sm">Spoken reason (optional)
          <textarea className={input + " py-2"} name="reason" maxLength={1024} defaultValue={row?.reason ?? ""} />
        </label>
        <div className="flex gap-2 sm:col-span-2">
          <button type="submit" className="min-h-10 rounded-lg bg-forest px-4 text-sm font-bold text-card disabled:opacity-50">
            {busy ? "Saving…" : row ? "Save changes" : "Add item"}
          </button>
          <button type="button" className={button} onClick={onCancel}>Cancel</button>
        </div>
      </fieldset>
    </form>
  );
}

async function writeCatalog(method: "POST" | "PATCH" | "DELETE", id?: string, data?: object) {
  const reason = "Changing the catalog requires the manager token.";
  const path = id ? "/api/dashboard/catalog/" + encodeURIComponent(id) : "/api/dashboard/catalog";
  const send = (token: string) => fetch(path, {
    method,
    headers: { Authorization: "Bearer " + token, ...(data ? { "Content-Type": "application/json" } : {}) },
    body: data ? JSON.stringify(data) : undefined,
  });

  const saved = getManagerToken();
  let token = saved ?? askForManagerToken(reason);
  if (!token) throw new Error("A manager token is required to change the catalog.");
  let response = await send(token);
  if (response.status === 401 && saved) {
    token = askForManagerToken("The saved manager token was rejected.");
    if (token) response = await send(token);
  }
  const result = await response.json().catch(() => null);
  if (!response.ok) throw new Error(result?.error ?? `Catalog request failed (${response.status}).`);
  return result;
}

export function CatalogManager({ initial, mode }: { initial: CatalogRow[]; mode: DataMode }) {
  const [rows, setRows] = useState(initial);
  const [search, setSearch] = useState("");
  const [destination, setDestination] = useState<DestinationFilter>("all");
  const [sort, setSort] = useState<{ key: SortColumn; direction: SortDirection }>({ key: "name", direction: "asc" });
  const [form, setForm] = useState<{ kind: "add"; id: string } | { kind: "edit"; row: CatalogRow } | null>(null);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ error: boolean; message: string } | null>(null);
  const demo = mode === "sample_fallback";
  const visible = filterAndSortCatalog(rows, search, destination, sort.key, sort.direction);

  function toggleSort(key: SortColumn) {
    setSort((current) => ({ key, direction: current.key === key && current.direction === "asc" ? "desc" : "asc" }));
  }

  function toggleAdd() {
    if (form?.kind === "add") {
      setForm(null);
      return;
    }
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    const id = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
    setForm({ kind: "add", id });
  }

  function exportCsv() {
    const url = URL.createObjectURL(new Blob([catalogToCsv(visible)], { type: "text/csv;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = "catalog.csv";
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!form || demo || busy) return;
    const fields = new FormData(event.currentTarget);
    const data = {
      name: String(fields.get("name")).trim(),
      destination: fields.get("destination"),
      basis: String(fields.get("basis")).trim(),
      reason: String(fields.get("reason")).trim() || null,
    };
    setFeedback(null);
    setBusy(true);
    try {
      const saved: CatalogRow = form.kind === "edit"
        ? await writeCatalog("PATCH", form.row.id, data)
        : await writeCatalog("POST", undefined, { ...data, id: form.id });
      setRows((previous) => [...previous.filter((row) => row.id !== saved.id), saved]);
      setForm(null);
      setFeedback({ error: false, message: form.kind === "edit" ? "Catalog item updated." : "Item added to the catalog." });
    } catch (error) {
      setFeedback({ error: true, message: error instanceof Error ? error.message : "Could not save the catalog item." });
    } finally {
      setBusy(false);
    }
  }

  async function remove(row: CatalogRow) {
    if (demo || busy || !window.confirm(`Delete "${row.name}" (${row.id}) from the catalog?`)) return;
    setFeedback(null);
    setBusy(true);
    try {
      await writeCatalog("DELETE", row.id);
      setRows((previous) => previous.filter((item) => item.id !== row.id));
      if (form?.kind === "edit" && form.row.id === row.id) setForm(null);
      setFeedback({ error: false, message: "Catalog item deleted." });
    } catch (error) {
      setFeedback({ error: true, message: error instanceof Error ? error.message : "Could not delete the catalog item." });
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <div className="flex flex-col gap-2">
        <h1 className="m-0 font-display text-[40px] leading-none font-bold">Catalog</h1>
        <p className="m-0 text-[15px] text-ink-2">{rows.length} approved {rows.length === 1 ? "item" : "items"}</p>
      </div>
      {demo && (
        <p className="m-0 rounded-lg border border-rule bg-card px-4 py-3 text-sm text-ink-2">
          <strong>Demo preview.</strong> Browse and export the sample catalog. Editing requires a connected database.
        </p>
      )}
      <Section>
        <div className="flex flex-wrap items-end gap-2">
          <label className="grid flex-1 gap-1 text-sm">
            Search catalog
            <input type="search" className={input} value={search} disabled={form?.kind === "edit"} onChange={(event) => setSearch(event.target.value)} />
          </label>
          <button type="button" className={button} disabled={!visible.length} onClick={exportCsv} title="Export the rows shown">Export CSV</button>
          <button
            type="button"
            className={button}
            disabled={demo || busy}
            aria-expanded={form?.kind === "add"}
            onClick={toggleAdd}
          >
            Add Item
          </button>
        </div>
        <div role="group" aria-label="Filter by destination" className="my-4 flex flex-wrap gap-2">
          {(["all", ...destinations] as const).map((dest) => (
            <button
              key={dest}
              type="button"
              aria-pressed={destination === dest}
              disabled={form?.kind === "edit"}
              className={button + " rounded-full aria-pressed:border-forest aria-pressed:bg-forest aria-pressed:text-card"}
              onClick={() => setDestination(dest)}
            >
              {dest === "all" ? "All" : DEST_LABEL[dest]}
            </button>
          ))}
        </div>
        {feedback && <p role={feedback.error ? "alert" : "status"} className={feedback.error ? "text-clay-deep" : "text-ink-2"}>{feedback.message}</p>}
        {form?.kind === "add" && (
          <div className="mb-4 rounded-lg border border-rule p-4">
            <CatalogForm busy={busy} onSubmit={save} onCancel={() => setForm(null)} />
          </div>
        )}
        <div className="overflow-x-auto">
          <table className="w-full min-w-[660px] border-collapse text-sm">
            <thead>
              <tr>
                {columns.map(({ key, label }) => (
                  <th key={key} scope="col" className={heading} aria-sort={sort.key === key ? (sort.direction === "asc" ? "ascending" : "descending") : undefined}>
                    <button type="button" onClick={() => toggleSort(key)} className="py-1">
                      {label} {sort.key === key && <span aria-hidden="true">{sort.direction === "asc" ? "↑" : "↓"}</span>}
                    </button>
                  </th>
                ))}
                <th scope="col" className={heading}>Rule and reason</th>
                {!demo && <th scope="col" className={heading}>Actions</th>}
              </tr>
            </thead>
            <tbody>
              {!visible.length && (
                <tr><td colSpan={demo ? 4 : 5} className="px-3 py-4 text-muted">{rows.length ? "No items match these filters." : "No approved items yet."}</td></tr>
              )}
              {visible.map((row) => (
                <tr key={row.id} className="border-b border-rule-soft last:border-0">
                  {form?.kind === "edit" && form.row.id === row.id ? (
                    <td colSpan={5} className="px-3 py-4">
                      <CatalogForm key={row.id} row={row} busy={busy} onSubmit={save} onCancel={() => setForm(null)} />
                    </td>
                  ) : (
                    <>
                      <th scope="row" className="px-3 py-3 text-left font-medium text-ink">
                        {row.name}
                        <span className="block break-all text-xs font-normal text-muted">{row.id}</span>
                      </th>
                      <td className="px-3 py-3">
                        <span className="flex items-center gap-2 whitespace-nowrap">
                          <Swatch dest={row.destination} /> {DEST_LABEL[row.destination]}
                        </span>
                      </td>
                      <td className="px-3 py-3 tabular-nums">{row.times_seen}</td>
                      <td className="px-3 py-3 text-ink-2">
                        {row.basis}
                        {row.reason && <span className="mt-1 block text-muted">{row.reason}</span>}
                      </td>
                      {!demo && (
                        <td className="px-3 py-3">
                          <div className="flex gap-2">
                            <button type="button" className={button} aria-label={`Edit ${row.name} (${row.id})`} disabled={busy} onClick={() => setForm({ kind: "edit", row })}>Edit</button>
                            <button type="button" className={button} aria-label={`Delete ${row.name} (${row.id})`} disabled={busy} onClick={() => void remove(row)}>Delete</button>
                          </div>
                        </td>
                      )}
                    </>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Section>
    </>
  );
}
