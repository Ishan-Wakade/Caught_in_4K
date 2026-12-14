import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as getAnnouncements, POST as postAnnouncements } from "../../app/api/dashboard/announcements/route";
import { GET as getBins } from "../../app/api/dashboard/bins/route";
import { GET as getCatalog, POST as postCatalog } from "../../app/api/dashboard/catalog/route";
import { DELETE as deleteCatalog, PATCH as patchCatalog } from "../../app/api/dashboard/catalog/[id]/route";
import { POST as postHeartbeat } from "../../app/api/dashboard/heartbeat/route";
import { POST as postBulk } from "../../app/api/dashboard/proposed/bulk/route";
import { GET as getSites } from "../../app/api/dashboard/sites/route";
import { GET as getStream } from "../../app/api/dashboard/stream/route";
import { GET as getSummary } from "../../app/api/dashboard/summary/route";
import * as db from "./db";
import * as events from "./events";
import type { AnnouncementRecord } from "./types";

vi.mock("./db", () => ({
  isDatabaseConfigured: vi.fn(() => false),
  listApproved: vi.fn(),
  ingestAnnouncements: vi.fn(),
  recordHeartbeat: vi.fn(),
  upsertCatalogItem: vi.fn(),
  updateCatalogItem: vi.fn(),
  deleteCatalogItem: vi.fn(),
  bulkDecide: vi.fn(),
}));

function get(path: string, options?: RequestInit) {
  return new Request(`http://localhost/api/dashboard/${path}`, options);
}

function write(path: string, method: string, value: unknown, token?: string) {
  const headers = new Headers({ "Content-Type": "application/json" });
  if (token) headers.set("Authorization", `Bearer ${token}`);
  return get(path, { method, headers, body: value === undefined ? undefined : JSON.stringify(value) });
}

const catalog = { id: "can", name: "aluminum can", destination: "recycle", basis: "Metal cans are accepted" } as const;
const catalogRow = {
  ...catalog,
  status: "approved",
  confidence: null,
  times_seen: 1,
  first_seen_at: "2026-10-17T12:00:00Z",
  last_seen_at: "2026-10-17T12:00:00Z",
} as const;
const context = { params: Promise.resolve({ id: "can" }) };
const announcement: AnnouncementRecord = {
  id: "event-1",
  announced_at: "2026-10-17T12:00:00.000Z",
  site_id: "mass-ave",
  camera_id: "mass-ave-patio",
  track_id: null,
  item_id: "can",
  item_name: "aluminum can",
  destination: "recycle",
  source: "catalog",
  confidence: 0.8,
  waited_s: 0,
  reason: "metal cans are accepted",
  spoken: null,
  model_backend: null,
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("DATABASE_URL", undefined);
  vi.stubEnv("MANAGER_API_TOKEN", "manager-test-token");
  vi.stubEnv("WORKER_INGEST_TOKEN", "worker-test-token");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("dashboard read routes", () => {
  it("serves summary, bins, sites and history in sample mode", async () => {
    const summary = await getSummary(get("summary?site=mass-ave&range=today"));
    const bins = await getBins(get("bins?site=mass-ave&range=today"));
    const sites = await getSites();
    const history = await getAnnouncements(get("announcements?site=mass-ave&range=today&limit=1"));
    for (const response of [summary, bins, sites, history]) {
      expect(response.status).toBe(200);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
    }
    const [summaryData, binsData, sitesData, historyData] = await Promise.all([
      summary.json(), bins.json(), sites.json(), history.json(),
    ]);
    for (const data of [summaryData, binsData, sitesData, historyData]) {
      expect(data.mode).toBe("sample_fallback");
    }
    expect(historyData.total).toBe(summaryData.total);
    expect(historyData.rows).toHaveLength(1);
    expect(sitesData.sites).toContainEqual(expect.objectContaining({ id: "mass-ave" }));
  });

  it.each(["range=week", "dest=glass", "source=default", "limit=0", "limit=2.5", "offset=-1", "format=xml"])(
    "rejects invalid announcement filter %s", async (query) => {
      expect((await getAnnouncements(get(`announcements?${query}`))).status).toBe(400);
    },
  );

  it("exports filtered history as a CSV download", async () => {
    const response = await getAnnouncements(get("announcements?format=csv&dest=compost&limit=1"));
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toContain("text/csv");
    expect(response.headers.get("Content-Disposition")).toMatch(/attachment.*\.csv/);
    expect(await response.text()).toContain("compost");
  });

  it("keeps the catalog's approved array response and supports sample catalog reads", async () => {
    vi.mocked(db.listApproved).mockResolvedValueOnce([catalogRow]);
    expect(await (await getCatalog(get("catalog"))).json()).toEqual([catalogRow]);

    const sample = await getCatalog(get("catalog?fallback=1"));
    expect(sample.status).toBe(200);
    expect(await sample.json()).toContainEqual(expect.objectContaining({ status: "approved", name: "aluminum can" }));
  });
});

describe("dashboard write routes", () => {
  it("authenticates announcements and heartbeat before reading their bodies", async () => {
    for (const [path, handler] of [["announcements", postAnnouncements], ["heartbeat", postHeartbeat]] as const) {
      expect((await handler(write(path, "POST", null))).status).toBe(401);
      expect((await handler(write(path, "POST", null, "worker-test-tokeN"))).status).toBe(401);
    }
    vi.stubEnv("WORKER_INGEST_TOKEN", undefined);
    expect((await postAnnouncements(write("announcements", "POST", null))).status).toBe(503);
    expect((await postHeartbeat(write("heartbeat", "POST", null))).status).toBe(503);
    expect(db.ingestAnnouncements).not.toHaveBeenCalled();
    expect(db.recordHeartbeat).not.toHaveBeenCalled();
  });

  it("returns 400 for malformed, empty or invalid ingestion and 413 for oversized batches and bodies", async () => {
    const malformed = get("announcements", {
      method: "POST", headers: { Authorization: "Bearer worker-test-token" }, body: "{",
    });
    expect((await postAnnouncements(malformed)).status).toBe(400);
    for (const input of [[], [{}], { items: "string" }]) {
      expect((await postAnnouncements(write("announcements", "POST", input, "worker-test-token"))).status).toBe(400);
    }
    for (const input of [Array.from({ length: 101 }, () => ({})), "x".repeat(1_000_001)]) {
      expect((await postAnnouncements(write("announcements", "POST", input, "worker-test-token"))).status).toBe(413);
    }
    expect((await postHeartbeat(write("heartbeat", "POST", {}, "worker-test-token"))).status).toBe(400);
    expect(db.ingestAnnouncements).not.toHaveBeenCalled();
    expect(db.recordHeartbeat).not.toHaveBeenCalled();
  });

  it("passes validated worker messages to ingestion and preserves duplicate counts", async () => {
    vi.mocked(db.ingestAnnouncements).mockResolvedValueOnce({ inserted: 1, duplicates: 1 });
    const response = await postAnnouncements(write("announcements", "POST", { items: [announcement, announcement] }, "worker-test-token"));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ inserted: 1, duplicates: 1 });
    expect(db.ingestAnnouncements).toHaveBeenCalledWith([announcement, announcement]);

    const heartbeat = { site_id: "mass-ave", camera_id: "mass-ave-patio", status: "degraded", fps: 3.5 };
    const healthResponse = await postHeartbeat(write("heartbeat", "POST", heartbeat, "worker-test-token"));
    expect(healthResponse.status).toBe(200);
    expect(await healthResponse.json()).toEqual({ ok: true });
    expect(db.recordHeartbeat).toHaveBeenCalledWith(expect.objectContaining(heartbeat));
  });

  it("protects catalog mutations and bulk review with manager authentication", async () => {
    const calls = [
      (token?: string) => postCatalog(write("catalog", "POST", catalog, token)),
      (token?: string) => patchCatalog(write("catalog/can", "PATCH", catalog, token), context),
      (token?: string) => deleteCatalog(write("catalog/can", "DELETE", undefined, token), context),
      (token?: string) => postBulk(write("proposed/bulk", "POST", { ids: ["can"], decision: "approved" }, token)),
    ];
    for (const call of calls) {
      expect((await call()).status).toBe(401);
      expect((await call("manager-test-tokeN")).status).toBe(401);
      expect((await call("worker-test-token")).status).toBe(401);
    }
    vi.stubEnv("MANAGER_API_TOKEN", undefined);
    for (const call of calls) expect((await call("manager-test-token")).status).toBe(503);
    for (const mutation of [db.upsertCatalogItem, db.updateCatalogItem, db.deleteCatalogItem, db.bulkDecide]) {
      expect(mutation).not.toHaveBeenCalled();
    }
  });

  it("validates catalog mutations and reports missing catalog items", async () => {
    vi.mocked(db.updateCatalogItem).mockResolvedValueOnce(null);
    vi.mocked(db.deleteCatalogItem).mockResolvedValueOnce(false);
    expect((await postCatalog(write("catalog", "POST", {}, "manager-test-token"))).status).toBe(400);
    expect((await patchCatalog(write("catalog/can", "PATCH", { destination: "glass" }, "manager-test-token"), context)).status).toBe(400);
    expect((await patchCatalog(write("catalog/can", "PATCH", { destination: "trash" }, "manager-test-token"), context)).status).toBe(404);
    expect((await deleteCatalog(write("catalog/can", "DELETE", undefined, "manager-test-token"), context)).status).toBe(404);
  });

  it("delegates valid catalog creation, updates and deletion", async () => {
    vi.mocked(db.upsertCatalogItem).mockResolvedValueOnce(catalogRow);
    vi.mocked(db.updateCatalogItem).mockResolvedValueOnce({ ...catalogRow, reason: "Metal cans are accepted" });
    vi.mocked(db.deleteCatalogItem).mockResolvedValueOnce(true);
    const added = await postCatalog(write("catalog", "POST", catalog, "manager-test-token"));
    expect(added.status).toBe(200);
    expect(await added.json()).toEqual(catalogRow);
    expect(db.upsertCatalogItem).toHaveBeenCalledWith(catalog);

    const patch = { reason: "Metal cans are accepted" };
    const updated = await patchCatalog(write("catalog/can", "PATCH", patch, "manager-test-token"), context);
    expect(updated.status).toBe(200);
    expect(await updated.json()).toEqual({ ...catalogRow, ...patch });
    expect(db.updateCatalogItem).toHaveBeenCalledWith("can", patch);

    const deleted = await deleteCatalog(write("catalog/can", "DELETE", undefined, "manager-test-token"), context);
    expect(deleted.status).toBe(200);
    expect(await deleted.json()).toEqual({ ok: true });
    expect(db.deleteCatalogItem).toHaveBeenCalledWith("can");
  });

  it("delegates a valid bulk review with the destination override and rejects invalid reviews", async () => {
    for (const input of [{ ids: [], decision: "approved" }, { ids: [42], decision: "approved" }, { ids: ["can"], decision: "pending" }, { ids: ["can"], decision: "approved", destination: "glass" }]) {
      expect((await postBulk(write("proposed/bulk", "POST", input, "manager-test-token"))).status).toBe(400);
    }
    expect(db.bulkDecide).not.toHaveBeenCalled();
    const tooMany = { ids: Array.from({ length: 101 }, (_, index) => `can-${index}`), decision: "approved" };
    expect((await postBulk(write("proposed/bulk", "POST", tooMany, "manager-test-token"))).status).toBe(413);

    vi.mocked(db.bulkDecide).mockResolvedValueOnce([catalogRow]);
    const response = await postBulk(write("proposed/bulk", "POST", { ids: ["can"], decision: "approved", destination: "recycle" }, "manager-test-token"));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ items: [catalogRow] });
    expect(db.bulkDecide).toHaveBeenCalledWith(["can"], "approved", "recycle");
  });
});

describe("dashboard event stream", () => {
  it("delivers events and keepalives and unsubscribes on abort", async () => {
    vi.useFakeTimers();
    const unsubscribe = vi.fn();
    const subscribe = events.subscribeDashboardEvents;
    vi.spyOn(events, "subscribeDashboardEvents").mockImplementation((listener) => {
      const dispose = subscribe(listener);
      return () => { unsubscribe(); dispose(); };
    });
    const controller = new AbortController();
    const response = await getStream(get("stream", { signal: controller.signal }));
    expect(response.headers.get("Content-Type")).toContain("text/event-stream");
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    try {
      expect(decoder.decode((await reader.read()).value)).toMatch(/^:.*\n\n$/);
      events.emitDashboardEvent("announcement", { inserted: 1 });
      expect(decoder.decode((await reader.read()).value)).toBe('event: announcement\ndata: {"inserted":1}\n\n');
      await vi.advanceTimersByTimeAsync(15_000);
      expect(decoder.decode((await reader.read()).value)).toMatch(/^:.*\n\n$/);
    } finally {
      controller.abort();
    }
    expect(await reader.read()).toMatchObject({ done: true });
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("clears keepalives when the reader cancels and avoids starting an aborted request", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const response = await getStream(get("stream", { signal: controller.signal }));
    expect(vi.getTimerCount()).toBe(1);
    await response.body!.getReader().cancel();
    expect(vi.getTimerCount()).toBe(0);

    controller.abort();
    const aborted = await getStream(get("stream", { signal: controller.signal }));
    expect(await aborted.body!.getReader().read()).toMatchObject({ done: true });
    expect(vi.getTimerCount()).toBe(0);
  });
});
