import { beforeEach, describe, expect, it, vi } from "vitest";
import * as db from "./db";
import {
  announcementsToCsv,
  getAnnouncements,
  getBins,
  getCatalogSnapshot,
  getSites,
  getSummary,
  parseDestination,
  parseRange,
  parseSource,
  validateAnnouncementInput,
  validateCatalogInput,
  validateHeartbeatInput,
} from "./queries";
import { CAMERA_OFFLINE_SINCE, CATALOG, PROPOSED, slice, windowFor } from "./sample";
import type { AnnouncementFilters, AnnouncementRecord } from "./types";

vi.mock("./db", () => ({
  isDatabaseConfigured: vi.fn(() => false),
  queryAnnouncements: vi.fn(),
  queryBins: vi.fn(),
  querySites: vi.fn(),
  querySummary: vi.fn(),
  listCatalogAll: vi.fn(),
}));

const announcement: AnnouncementRecord = {
  id: "event-1",
  announced_at: "2026-10-17T12:00:00.000Z",
  site_id: "mass-ave",
  camera_id: "mass-ave-patio",
  track_id: null,
  item_id: null,
  item_name: "aluminum can",
  destination: "recycle",
  source: "catalog",
  confidence: 0.8,
  waited_s: 0,
  reason: null,
  spoken: null,
  model_backend: null,
};
const filters: AnnouncementFilters = {
  site: "mass-ave", range: "7d", dest: null, source: null, q: "", limit: 10, offset: 0,
};

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(db.isDatabaseConfigured).mockReturnValue(false);
});

describe("dashboard queries", () => {
  it.each(["today", "7d", "30d"] as const)("uses consistent sample counts in the %s range", async (range) => {
    const { site } = filters;
    const { from, to } = windowFor(range);
    const sample = slice(site!, from, to);
    const [summary, bins, page] = await Promise.all([
      getSummary({ site, range }),
      getBins({ site, range }),
      getAnnouncements({ ...filters, range }),
    ]);
    expect(summary).toMatchObject({ site, range, total: sample.length, mode: "sample_fallback" });
    expect(bins).toMatchObject({ site, range, mode: "sample_fallback", sites: [{ site_id: site, total: sample.length }] });
    expect(page).toMatchObject({ total: sample.length, limit: 10, offset: 0, mode: "sample_fallback" });
    expect(page.rows).toHaveLength(10);
    expect(summary.buckets.reduce((sum, bucket) => sum + bucket.total, 0)).toBe(sample.length);
    for (const destination of ["recycle", "compost", "trash", "none"] as const) {
      expect(summary.counts[destination]).toBe(sample.filter((row) => row.dest === destination).length);
      expect(bins.sites[0].counts[destination]).toBe(summary.counts[destination]);
    }
    expect(summary.diversionRate).toBeCloseTo((summary.counts.recycle + summary.counts.compost) / (summary.total - summary.counts.none));
    expect(summary.fallbackRate).toBeCloseTo(sample.filter((row) => row.source === "late" || row.source === "unsure").length / sample.length);
    expect(summary.avgWaitedS).toBeNull();
    expect(db.queryAnnouncements).not.toHaveBeenCalled();
  });

  it("filters sample history before sorting and paginating", async () => {
    const options = { ...filters, dest: "recycle", source: "catalog", q: "ALUMINUM", offset: 1, limit: 2 } as const;
    const { from, to } = windowFor(options.range);
    const matches = slice(options.site!, from, to).filter((row) => row.dest === options.dest && row.source === options.source && row.item.includes("aluminum"));
    const page = await getAnnouncements(options);
    expect(page.total).toBe(matches.length);
    expect(page.rows.map((row) => row.announced_at)).toEqual(matches.reverse().slice(1, 3).map((row) => new Date(row.at).toISOString()));
    for (const row of page.rows) {
      expect(row).toMatchObject({ site_id: options.site, destination: options.dest, source: options.source, item_name: "aluminum can" });
    }
    expect((await getAnnouncements({ ...options, offset: page.total })).rows).toEqual([]);
  });

  it("uses deterministic camera and catalog snapshots in sample mode", async () => {
    const { mode, sites } = await getSites();
    expect(mode).toBe("sample_fallback");
    expect(sites.find((site) => site.id === "mass-ave")?.cameras).toContainEqual(expect.objectContaining({
      id: "mass-ave-indoor",
      status: "offline",
      offline_since: new Date(CAMERA_OFFLINE_SINCE["mass-ave-indoor"]).toISOString(),
    }));
    const catalog = await getCatalogSnapshot();
    expect(catalog.mode).toBe("sample_fallback");
    expect(catalog.items.filter((item) => item.status === "approved").map((item) => item.id).sort()).toEqual(CATALOG.map((item) => item.id).sort());
    expect(catalog.items.filter((item) => item.status === "pending").map((item) => item.id).sort()).toEqual(PROPOSED.map((item) => item.id).sort());
    expect(db.querySites).not.toHaveBeenCalled();
    expect(db.listCatalogAll).not.toHaveBeenCalled();
  });

  it("aggregates Postgres results and skips missing latency and confidence values", async () => {
    vi.mocked(db.isDatabaseConfigured).mockReturnValue(true);
    const currentRow = { ...announcement, announced_at: new Date().toISOString() };
    vi.mocked(db.querySummary).mockResolvedValueOnce([
      currentRow,
      { ...currentRow, destination: "compost", source: "new_item", confidence: 0.6, waited_s: 3 },
      { ...currentRow, destination: "trash", source: "unsure", confidence: 0.4, waited_s: null },
      { ...currentRow, destination: "trash", source: "late", confidence: null, waited_s: 6 },
      { ...currentRow, destination: "none", source: "catalog", confidence: null, waited_s: null },
    ]);
    const summary = await getSummary({ site: filters.site, range: "7d" });
    expect(summary).toMatchObject({
      mode: "postgres",
      total: 5,
      counts: { recycle: 1, compost: 1, trash: 2, none: 1 },
      sources: { catalog: 2, new_item: 1, unsure: 1, late: 1 },
      diversionRate: 0.5,
      fallbackRate: 0.4,
      avgWaitedS: 3,
    });
    expect(summary.avgConfidence).toBeCloseTo(0.6);
    expect(summary.buckets.reduce((sum, bucket) => sum + bucket.total, 0)).toBe(5);

    vi.mocked(db.queryAnnouncements).mockResolvedValueOnce({ rows: [currentRow], total: 15 });
    expect(await getAnnouncements(filters)).toEqual({ mode: "postgres", rows: [currentRow], total: 15, limit: 10, offset: 0 });
    expect(db.queryAnnouncements).toHaveBeenCalledWith(filters, expect.any(Date), expect.any(Date));
  });

  it("returns null measured averages for an empty result", async () => {
    const summary = await getSummary({ site: "unknown-site", range: "today" });
    expect(summary).toMatchObject({ total: 0, diversionRate: 0, fallbackRate: 0, avgWaitedS: null, avgConfidence: null });
  });
});

describe("dashboard input validation", () => {
  it("parses supported query values and rejects unknown values", () => {
    expect(parseRange(null)).toBe("7d");
    expect(parseRange("30d")).toBe("30d");
    expect(parseDestination(null)).toBeNull();
    expect(parseDestination("none")).toBe("none");
    expect(parseSource(null)).toBeNull();
    expect(parseSource("new_item")).toBe("new_item");
    expect(() => parseRange("7 days")).toThrow();
    expect(() => parseDestination("recycling")).toThrow();
    expect(() => parseSource("default")).toThrow();
  });

  it("accepts complete announcements and checks types, timestamps and finite measurement bounds", () => {
    expect(validateAnnouncementInput(announcement)).toEqual(announcement);
    for (const invalid of [
      { id: "" }, { announced_at: "2026-10-17" }, { announced_at: "yesterday" },
      { item_name: "contains\0null" }, { confidence: "0.8" }, { confidence: 1.01 },
      { confidence: NaN }, { waited_s: -1 }, { waited_s: Infinity },
      { source: "default" }, { destination: "glass" },
    ]) {
      expect(() => validateAnnouncementInput({ ...announcement, ...invalid })).toThrow();
    }
  });

  it("checks heartbeat state and catalog fields", () => {
    const heartbeat = { site_id: "mass-ave", camera_id: "mass-ave-patio", fps: 12.5 };
    expect(validateHeartbeatInput(heartbeat)).toMatchObject({ ...heartbeat, status: "online" });
    for (const invalid of [{ camera_id: "" }, { fps: -1 }, { status: "stale" }, { stream_url: "javascript:alert(1)" }]) {
      expect(() => validateHeartbeatInput({ ...heartbeat, ...invalid })).toThrow();
    }
    const item = { id: "can", name: "aluminum can", destination: "recycle", basis: "metal cans are accepted" };
    expect(validateCatalogInput(item)).toMatchObject(item);
    expect(validateCatalogInput({ destination: "trash" }, true)).toEqual({ destination: "trash" });
    expect(() => validateCatalogInput({ ...item, name: "" })).toThrow();
    expect(() => validateCatalogInput({ ...item, destination: "invalid" })).toThrow();
  });
});

describe("announcement CSV", () => {
  it.each(["=1+1", "+1+1", "-1+1", "@SUM(1+1)", "\t=1+1", "\r=1+1"])("neutralizes %j in text cells", (value) => {
    const csv = announcementsToCsv([{ ...announcement, item_name: value }]);
    expect(csv).toContain(`"'${value}"`);
  });

  it("escapes commas, quotes and line breaks in a cell", () => {
    const csv = announcementsToCsv([{ ...announcement, item_name: 'soup, "small"\nleftovers' }]);
    expect(csv).toContain('"soup, ""small""\nleftovers"');
    expect(csv.split(/\r?\n/, 1)[0].split(",")).toEqual(Object.keys(announcement));
    expect(announcementsToCsv([]).split(/\r?\n/).filter(Boolean)).toHaveLength(1);
  });
});
