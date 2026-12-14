import { CoreError } from "@recyclone/core";
import * as db from "./db";
import * as sample from "./sample";
import type {
  AnnouncementFilters, AnnouncementPageResponse, AnnouncementRecord, CatalogInput,
  DashboardBinsResponse, DashboardFilters, DashboardSitesResponse, DashboardSummary,
  DataMode, Destination, HeartbeatInput, Range, SiteBinBreakdown, Source,
} from "./types";

function invalid(field: string): never {
  throw new CoreError(400, "Invalid " + field);
}

export function parseRange(value: unknown): Range {
  if (value == null) return "7d";
  if (value === "today" || value === "7d" || value === "30d") return value;
  return invalid("range");
}

export function parseDestination(value: unknown): Destination | null {
  if (value == null) return null;
  if (value === "compost" || value === "recycle" || value === "trash" || value === "none") return value;
  return invalid("destination");
}

export function parseSource(value: unknown): Source | null {
  if (value == null) return null;
  if (value === "catalog" || value === "new_item" || value === "unsure" || value === "late") return value;
  return invalid("source");
}

function object(value: unknown, fields: string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid("object");
  for (const key of Object.keys(value)) if (!fields.includes(key)) invalid("field");
  return value as Record<string, unknown>;
}

function required(value: unknown, field: string, max = 128): string {
  if (typeof value !== "string" || !value.trim() || value.length > max || value.includes("\0")) invalid(field);
  return value.trim();
}

function optional(value: unknown, field: string, max = 1024) {
  return value == null ? null : required(value, field, max);
}

function metric(value: unknown, field: string, max: number) {
  if (value == null) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > max) invalid(field);
  return value;
}

const columns = [
  "id", "announced_at", "site_id", "camera_id", "track_id", "item_id", "item_name",
  "destination", "source", "confidence", "waited_s", "reason", "spoken", "model_backend",
] satisfies (keyof AnnouncementRecord)[];

function timestamp(value: unknown) {
  const iso = required(value, "announced_at");
  const date = new Date(iso);
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(iso)
    || !Number.isFinite(date.getTime()) || iso.slice(11, 13) > "23"
    || new Date(iso.slice(0, 10)).toISOString().slice(0, 10) !== iso.slice(0, 10)) invalid("announced_at");
  return date.toISOString();
}

export function validateAnnouncementInput(value: unknown): AnnouncementRecord {
  const row = object(value, columns);
  const destination = parseDestination(row.destination) ?? invalid("destination");
  const source = parseSource(row.source) ?? invalid("source");
  if ((source === "late" || source === "unsure") && destination !== "trash" && destination !== "none") invalid("fallback destination");
  return {
    id: required(row.id, "id"), announced_at: timestamp(row.announced_at),
    site_id: required(row.site_id, "site_id"), camera_id: required(row.camera_id, "camera_id"),
    track_id: Number.isSafeInteger(row.track_id) ? String(row.track_id) : optional(row.track_id, "track_id", 128),
    item_id: optional(row.item_id, "item_id", 128), item_name: required(row.item_name, "item_name", 256),
    destination, source, confidence: metric(row.confidence, "confidence", 1),
    waited_s: metric(row.waited_s, "waited_s", 86400), reason: optional(row.reason, "reason"),
    spoken: optional(row.spoken, "spoken", 2048), model_backend: optional(row.model_backend, "model_backend", 128),
  };
}

export function validateHeartbeatInput(value: unknown): HeartbeatInput {
  const hb = object(value, ["site_id", "camera_id", "status", "fps", "model_backend", "stream_url", "site_name", "camera_name"]);
  const { status = "online" } = hb;
  if (status !== "online" && status !== "degraded" && status !== "offline") invalid("status");
  const stream_url = optional(hb.stream_url, "stream_url", 2048);
  if (stream_url) {
    const url = URL.parse(stream_url);
    if (!url || !["https:", "http:"].includes(url.protocol) || url.username || url.password
      || url.search || url.hash) invalid("stream_url");
  }
  const site_name = optional(hb.site_name, "site_name", 128);
  const camera_name = optional(hb.camera_name, "camera_name", 128);
  return {
    site_id: required(hb.site_id, "site_id"), camera_id: required(hb.camera_id, "camera_id"),
    status, fps: metric(hb.fps, "fps", 1000), model_backend: optional(hb.model_backend, "model_backend", 128),
    stream_url,
    ...(site_name !== null ? { site_name } : {}),
    ...(camera_name !== null ? { camera_name } : {}),
  };
}

export function validateCatalogInput(value: unknown): CatalogInput;
export function validateCatalogInput(value: unknown, partial: true): Partial<CatalogInput>;
export function validateCatalogInput(value: unknown, partial = false): Partial<CatalogInput> {
  const fields = ["name", "destination", "basis", "reason", "material", "hazard_class"];
  const row = object(value, partial ? fields : [...fields, "id"]);
  const item: Partial<CatalogInput> = {};
  if (!partial || "name" in row) item.name = required(row.name, "name", 256);
  if (!partial) item.id = "id" in row ? required(row.id, "id") : db.slugify(item.name!);
  if (!partial || "basis" in row) item.basis = required(row.basis, "basis", 1024);
  if (!partial || "destination" in row) item.destination = parseDestination(row.destination) ?? invalid("destination");
  for (const key of ["reason", "material", "hazard_class"] as const) {
    if (key in row) item[key] = optional(row[key], key);
  }
  if (!Object.keys(item).length) invalid("empty patch");
  return item;
}

export function announcementsToCsv(rows: AnnouncementRecord[]): string {
  function cell(value: AnnouncementRecord[keyof AnnouncementRecord]) {
    const raw = String(value ?? "");
    const safe = /^[\s\uFEFF]*[=+@\-\t\r\n]/.test(raw) ? "'" + raw : raw;
    return '"' + safe.replaceAll('"', '""') + '"';
  }
  return [columns.join(","), ...rows.map(row => columns.map(key => cell(row[key])).join(","))].join("\r\n") + "\r\n";
}

const HOUR = 3600000;
const DAY = 24 * HOUR;
const emptyCounts = () => ({ compost: 0, recycle: 0, trash: 0, none: 0 });
const modeForRequest = (): DataMode => db.isDatabaseConfigured() ? "postgres" : "sample_fallback";

function period(range: Range, mode: DataMode) {
  const now = mode === "postgres" ? Date.now() : sample.NOW;
  const days = range === "today" ? 1 : range === "7d" ? 7 : 30;
  const from = new Date(sample.startOfDay(now) - (days - 1) * DAY);
  return { from, to: new Date(now + 1), days };
}

const sampleItems = new Map([...sample.CATALOG, ...sample.PROPOSED].map(item => [item.name, item]));
const sampleIndex = new Map(sample.ANNOUNCEMENTS.map((row, index) => [row, index]));

function sampleRows(site: string | null, from: Date, to: Date): AnnouncementRecord[] {
  return sample.slice(site ?? "all", +from, +to - 1).map(row => {
    const item = sampleItems.get(row.item);
    return {
      id: "sample-" + sampleIndex.get(row), announced_at: new Date(row.at).toISOString(),
      site_id: row.site, camera_id: row.camera, track_id: null, item_id: item?.id ?? null,
      item_name: row.item, destination: row.dest, source: row.source,
      confidence: item && "confidence" in item ? item.confidence : null,
      waited_s: null, reason: item?.basis ?? null, spoken: null, model_backend: null,
    };
  });
}

export async function getAnnouncements(filters: AnnouncementFilters): Promise<AnnouncementPageResponse> {
  const mode = modeForRequest();
  const { site, range, dest, source, q, limit, offset } = filters;
  const { from, to } = period(range, mode);
  if (mode === "postgres") {
    return { mode, limit, offset, ...await db.queryAnnouncements(filters, from, to) };
  }
  const term = q.toLowerCase();
  const rows = sampleRows(site, from, to).filter(row =>
    (!dest || dest === row.destination) && (!source || source === row.source)
    && (row.item_name.toLowerCase().includes(term) || row.item_id?.toLowerCase().includes(term))
  ).reverse();
  return { mode, limit, offset, rows: rows.slice(offset, offset + limit), total: rows.length };
}

export async function getSummary(filters: DashboardFilters): Promise<DashboardSummary> {
  const mode = modeForRequest();
  const { site, range } = filters;
  const { from, to, days } = period(range, mode);
  const rows = mode === "postgres" ? await db.querySummary(site, from, to) : sampleRows(site, from, to);
  const counts = emptyCounts();
  const sources = { catalog: 0, new_item: 0, unsure: 0, late: 0 };
  const size = range === "today" ? HOUR : DAY;
  const buckets = Array.from({ length: days * DAY / size }, (_, i) => {
    const t = +from + i * size;
    return {
      start: new Date(t).toISOString(), label: size === HOUR ? sample.hourLabel(t) : sample.dayLabel(t),
      counts: emptyCounts(), total: 0,
    };
  });
  let wait = 0, waits = 0, confidence = 0, scores = 0;
  for (const row of rows) {
    counts[row.destination]++;
    sources[row.source]++;
    const bucket = buckets[Math.floor((Date.parse(row.announced_at) - +from) / size)];
    if (bucket) {
      bucket.counts[row.destination]++;
      bucket.total++;
    }
    if (row.waited_s != null) { wait += row.waited_s; waits++; }
    if (row.confidence != null) { confidence += row.confidence; scores++; }
  }
  const total = rows.length;
  return {
    mode, site, range, total, counts, sources, buckets,
    diversionRate: (counts.compost + counts.recycle) / Math.max(1, total - counts.none),
    fallbackRate: (sources.unsure + sources.late) / Math.max(1, total),
    avgWaitedS: waits ? wait / waits : null, avgConfidence: scores ? confidence / scores : null,
  };
}

export async function getSites(): Promise<DashboardSitesResponse> {
  const mode = modeForRequest();
  if (mode === "postgres") return { mode, sites: await db.querySites() };
  return {
    mode,
    sites: sample.SITES.map(({ id, name, cameras }) => ({
      id, name, cameras: cameras.map(camera => {
        const offline = sample.CAMERA_OFFLINE_SINCE[camera.id];
        return {
          ...camera, status: offline ? "offline" : "online", fps: null, model_backend: null,
          last_heartbeat_at: null, offline_since: offline ? new Date(offline).toISOString() : null,
          stream_url: null,
        };
      }),
    })),
  };
}

export async function getBins({ site, range }: DashboardFilters): Promise<DashboardBinsResponse> {
  const { sites, mode } = await getSites();
  const { from, to } = period(range, mode);
  const grouped = new Map<string, SiteBinBreakdown>();
  function group(id: string, name: string) {
    const entry: SiteBinBreakdown = { site_id: id, name, total: 0, counts: emptyCounts(), items: [] };
    grouped.set(id, entry);
    return entry;
  }
  for (const { id, name } of sites) if (!site || site === id) group(id, name);
  const rows = mode === "postgres" ? await db.queryBins(site, from, to)
    : sampleRows(site, from, to).map(row => ({ ...row, count: 1 }));
  for (const { site_id, item_name, destination, count } of rows) {
    const entry = grouped.get(site_id) ?? group(site_id, site_id);
    entry.total += count;
    entry.counts[destination] += count;
    const item = mode === "sample_fallback" && entry.items.find(i => i.item_name === item_name && i.destination === destination);
    if (item) item.count += count;
    else entry.items.push({ item_name, destination, count });
  }
  for (const entry of grouped.values()) entry.items.sort((a, b) => b.count - a.count || a.item_name.localeCompare(b.item_name));
  return { mode, site, range, sites: [...grouped.values()] };
}

export async function getCatalogSnapshot(): Promise<{ mode: DataMode; items: db.CatalogRow[] }> {
  const mode = modeForRequest();
  if (mode === "postgres") return { mode, items: await db.listCatalogAll() };
  const sightings = new Map<string, number[]>();
  for (const row of sample.ANNOUNCEMENTS) {
    const times = sightings.get(row.item) ?? [];
    times.push(row.at);
    sightings.set(row.item, times);
  }
  const items = Array.from(sampleItems.values(), (item): db.CatalogRow => {
    const times = sightings.get(item.name) ?? [];
    return {
      id: item.id, name: item.name, basis: item.basis,
      destination: "dest" in item ? item.dest : item.suggested,
      status: "dest" in item ? "approved" : "pending",
      confidence: "confidence" in item ? item.confidence : null,
      times_seen: times.length, first_seen_at: new Date(times[0] ?? sample.NOW).toISOString(),
      last_seen_at: new Date(times.at(-1) ?? sample.NOW).toISOString(),
    };
  });
  return { mode, items: items.sort((a, b) => a.name.localeCompare(b.name)) };
}
