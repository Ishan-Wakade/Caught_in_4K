"use client";

import { useRef, useState } from "react";
import { Swatch } from "@/components/dashboard/charts";
import { DEST_LABEL } from "@/lib/dashboard/sample";
import type { CatalogRow } from "@/lib/dashboard/db";
import type { DataMode, Destination } from "@/lib/dashboard/types";
import { askForManagerToken, getManagerToken } from "@/lib/managerToken";
import { PENDING_CHANGED } from "./DashboardHeader";

type Decision = "approved" | "rejected";
type PendingItem = Pick<CatalogRow, "name" | "basis" | "reason" | "destination">;

const DESTINATIONS: Destination[] = ["recycle", "compost", "trash", "none"];
const BULK_LIMIT = 100;
const buttonClass = "min-h-10 cursor-pointer rounded-lg border border-rule px-3 font-medium disabled:cursor-not-allowed disabled:opacity-50";
const approveClass = `${buttonClass} border-forest bg-forest text-card hover:bg-forest-deep`;

export function filterPendingItems<T extends PendingItem>(items: readonly T[], search: string): T[] {
  const query = search.trim().toLowerCase();
  return items.filter((item) =>
    [item.name, item.basis, item.reason, item.destination, DEST_LABEL[item.destination]]
      .some((value) => value?.toLowerCase().includes(query)),
  );
}

export function toggleSelection(
  selected: ReadonlySet<string>,
  ids: readonly string[],
  checked = ids.some((id) => !selected.has(id)),
): Set<string> {
  const next = new Set(selected);
  for (const id of ids) {
    if (checked) next.add(id);
    else next.delete(id);
  }
  return next;
}

function ago(iso: string): string {
  const min = Math.round((Date.now() - new Date(iso).getTime()) / 60_000);
  if (min < 1) return "just now";
  if (min < 60) return `${min} min ago`;
  if (min < 24 * 60) return `${Math.round(min / 60)} h ago`;
  return `${Math.round(min / (24 * 60))} days ago`;
}

async function postDecision(payload: { ids: string[]; decision: Decision; destination?: Destination }) {
  const prompt = "Reviewing items requires the area manager's token.";
  const send = (token: string) => fetch("/api/dashboard/proposed/bulk", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify(payload),
  });
  const token = getManagerToken() || askForManagerToken(prompt);
  if (!token) throw new Error("Review cancelled. A manager token is required.");
  let response = await send(token);
  if (response.status === 401) {
    const replacement = askForManagerToken("The server rejected the manager token.");
    if (!replacement) throw new Error("Review cancelled. A valid manager token is required.");
    response = await send(replacement);
  }
  if (!response.ok) {
    const body = await response.json().catch(() => null) as { error?: string } | null;
    throw new Error(body?.error || `Review failed (${response.status}).`);
  }
  const { items } = await response.json() as { items: CatalogRow[] };
  return items;
}

export function NewItemsList({ initial, mode }: { initial: CatalogRow[]; mode: DataMode }) {
  const [items, setItems] = useState(initial);
  const [search, setSearch] = useState("");
  const [selection, setSelection] = useState<Set<string>>(new Set());
  const [overrides, setOverrides] = useState(() => new Map<string, Destination>());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const inFlight = useRef(false);
  const preview = mode === "sample_fallback";
  const disabled = preview || busy;
  const visible = filterPendingItems(items, search);
  const visibleIds = visible.map(({ id }) => id);
  const allVisibleSelected = visibleIds.length > 0 && visibleIds.every((id) => selection.has(id));

  async function decide(ids: readonly string[], decision: Decision) {
    if (preview || inFlight.current || ids.length === 0) return;
    inFlight.current = true;
    setBusy(true);
    setError("");
    setStatus("");
    let updated = 0;
    let noLongerPending = 0;
    try {
      // The API accepts one destination override per request. Batch rows that share it.
      const batches = new Map<Destination | undefined, string[]>();
      for (const id of ids) {
        const destination = decision === "approved" ? overrides.get(id) : undefined;
        const batch = batches.get(destination);
        if (batch) batch.push(id);
        else batches.set(destination, [id]);
      }
      for (const [destination, batch] of batches) {
        for (let start = 0; start < batch.length; start += BULK_LIMIT) {
          const chunk = batch.slice(start, start + BULK_LIMIT);
          const reviewed = await postDecision({ ids: chunk, decision, destination });
          updated += reviewed.length;
          noLongerPending += chunk.length - reviewed.length;
          const submitted = new Set(chunk);
          setItems((current) => current.filter(({ id }) => !submitted.has(id)));
          setSelection((current) => toggleSelection(current, chunk, false));
        }
      }
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "The review could not be saved.");
    } finally {
      if (updated || noLongerPending) window.dispatchEvent(new Event(PENDING_CHANGED));
      const messages = [];
      if (updated) messages.push(`${updated} ${updated === 1 ? "item" : "items"} ${decision}.`);
      if (noLongerPending) messages.push(`${noLongerPending} no longer pending.`);
      setStatus(messages.join(" "));
      inFlight.current = false;
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-4">
      {preview && (
        <p className="m-0 rounded-lg border border-rule bg-paper p-3 text-sm text-ink-2">
          Demo preview. You can explore sample items here. Reviewing items requires a connected catalog database.
        </p>
      )}
      <div className="flex flex-wrap items-end justify-between gap-3">
        <label className="flex flex-col gap-1 text-sm font-medium text-ink">
          Search new items
          <input
            type="search"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="Item name or rule"
            className="min-h-10 rounded-lg border border-rule bg-card px-3"
          />
        </label>
        <span className="text-sm text-muted">{visible.length} of {items.length} pending</span>
      </div>
      {items.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          <label className="mr-2 flex items-center gap-2 text-sm text-ink">
            <input
              type="checkbox"
              checked={allVisibleSelected}
              disabled={disabled || visibleIds.length === 0}
              onChange={(event) => {
                const { checked } = event.currentTarget;
                setSelection((current) => toggleSelection(current, visibleIds, checked));
              }}
            />
            {search.trim() ? "Select all matches" : "Select all"}
          </label>
          <button type="button" disabled={disabled || selection.size === 0} className={approveClass}
            onClick={() => void decide([...selection], "approved")}>
            Approve Selected
          </button>
          <button type="button" disabled={disabled || selection.size === 0} className={buttonClass}
            onClick={() => void decide([...selection], "rejected")}>
            Reject Selected
          </button>
          <span className="text-sm text-muted">{selection.size} selected</span>
        </div>
      )}
      {status && <p role="status" className="m-0 text-sm text-forest-deep">{status}</p>}
      {error && <p role="alert" className="m-0 text-sm text-clay-deep">{error}</p>}
      {visible.length === 0 && (
        <p className="m-0 text-sm text-muted">{items.length ? "No items match your search." : "All caught up."}</p>
      )}
      <ul className="m-0 flex list-none flex-col divide-y divide-rule-soft p-0">
        {visible.map((item) => {
          const destination = overrides.get(item.id) ?? item.destination;
          return (
            <li key={item.id} className="flex flex-wrap items-center justify-between gap-3 py-4 last:pb-0">
              <div className="flex min-w-0 flex-1 items-start gap-3">
                <input
                  type="checkbox"
                  aria-label={`Select ${item.name}`}
                  checked={selection.has(item.id)}
                  disabled={disabled}
                  onChange={(event) => {
                    const { checked } = event.currentTarget;
                    setSelection((current) => toggleSelection(current, [item.id], checked));
                  }}
                  className="mt-1.5"
                />
                <div className="flex min-w-0 flex-col gap-1">
                  <span className="flex flex-wrap items-center gap-2 text-lg font-bold text-ink">
                    {item.name}
                    <span className="rounded-full border border-rule bg-paper px-2 py-0.5 text-xs font-medium text-ink-2">
                      {item.confidence === null ? "No confidence score" : `${Math.round(item.confidence * 100)}% confidence`}
                    </span>
                  </span>
                  <span className="flex items-center gap-2 text-sm text-ink-2">
                    <Swatch dest={item.destination} />
                    Suggested {DEST_LABEL[item.destination]}
                  </span>
                  <span className="text-sm text-muted">
                    Seen {item.times_seen}× · last {ago(item.last_seen_at)} · {item.basis}
                  </span>
                </div>
              </div>
              <div className="flex flex-wrap items-end gap-2">
                <label className="flex flex-col gap-1 text-sm font-medium text-ink">
                  Destination
                  <select
                    aria-label={`Destination for ${item.name}`}
                    value={destination}
                    disabled={disabled}
                    onChange={(event) => {
                      const value = event.currentTarget.value as Destination;
                      setOverrides((current) => {
                        const next = new Map(current);
                        if (value === item.destination) next.delete(item.id);
                        else next.set(item.id, value);
                        return next;
                      });
                    }}
                    className="min-h-10 rounded-lg border border-rule bg-card px-2 disabled:opacity-50"
                  >
                    {DESTINATIONS.map((dest) => <option key={dest} value={dest}>{DEST_LABEL[dest]}</option>)}
                  </select>
                </label>
                <button type="button" disabled={disabled} className={buttonClass} onClick={() => void decide([item.id], "rejected")}>
                  Reject
                </button>
                <button type="button" disabled={disabled} className={approveClass} onClick={() => void decide([item.id], "approved")}>
                  Approve
                </button>
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
