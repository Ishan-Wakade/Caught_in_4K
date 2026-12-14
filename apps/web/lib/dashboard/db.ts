import { Pool, type PoolClient } from "pg";
import binsJson from "../../../../worker/rules/cambridge-ma-2022.bins.json";
import { emitDashboardEvent } from "./events";
import { SITES } from "./sample";
import type {
  AnnouncementFilters,
  AnnouncementRecord,
  CameraHealth,
  CatalogInput,
  Destination,
  HeartbeatInput,
  SiteWithCameras,
} from "./types";

export type { Destination } from "./types";
export type Status = "approved" | "pending" | "rejected";
export type CatalogRow = {
  id: string;
  name: string;
  destination: Destination;
  basis: string;
  status: Status;
  confidence: number | null;
  times_seen: number;
  first_seen_at: string;
  last_seen_at: string;
  reason?: string | null;
  material?: string | null;
  hazard_class?: string | null;
  reviewed_at?: string | null;
  updated_at?: string;
};

const MIGRATION = `
CREATE TABLE IF NOT EXISTS dashboard_catalog_items (
  id text PRIMARY KEY,
  name text NOT NULL,
  destination text NOT NULL CHECK (destination IN ('compost', 'recycle', 'trash', 'none')),
  basis text NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('approved', 'pending', 'rejected')),
  confidence real,
  times_seen integer NOT NULL DEFAULT 1,
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE dashboard_catalog_items
  ADD COLUMN IF NOT EXISTS reason text,
  ADD COLUMN IF NOT EXISTS material text,
  ADD COLUMN IF NOT EXISTS hazard_class text,
  ADD COLUMN IF NOT EXISTS reviewed_at timestamptz,
  ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();

CREATE TABLE IF NOT EXISTS dashboard_seed_versions (
  name text PRIMARY KEY
);

CREATE TABLE IF NOT EXISTS dashboard_sites (
  id text PRIMARY KEY,
  name text NOT NULL
);
CREATE TABLE IF NOT EXISTS dashboard_cameras (
  site_id text NOT NULL REFERENCES dashboard_sites(id),
  id text NOT NULL,
  name text NOT NULL,
  status text NOT NULL DEFAULT 'offline' CHECK (status IN ('online', 'degraded', 'offline')),
  fps double precision CHECK (fps >= 0),
  model_backend text,
  last_heartbeat_at timestamptz,
  offline_since timestamptz,
  stream_url text,
  PRIMARY KEY (site_id, id)
);
CREATE TABLE IF NOT EXISTS dashboard_announcements (
  id text PRIMARY KEY,
  announced_at timestamptz NOT NULL,
  site_id text NOT NULL,
  camera_id text NOT NULL,
  track_id text,
  item_id text,
  item_name text NOT NULL,
  destination text NOT NULL CHECK (destination IN ('compost', 'recycle', 'trash', 'none')),
  source text NOT NULL CHECK (source IN ('catalog', 'new_item', 'unsure', 'late')),
  confidence double precision CHECK (confidence BETWEEN 0 AND 1),
  waited_s double precision CHECK (waited_s >= 0),
  reason text,
  spoken text,
  model_backend text,
  FOREIGN KEY (site_id, camera_id) REFERENCES dashboard_cameras(site_id, id) DEFERRABLE INITIALLY DEFERRED
);
CREATE INDEX IF NOT EXISTS dashboard_announcements_at_idx ON dashboard_announcements (announced_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS dashboard_announcements_site_at_idx ON dashboard_announcements (site_id, announced_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS dashboard_catalog_status_last_seen_idx ON dashboard_catalog_items (status, last_seen_at DESC);
`;

export function slugify(name: string): string {
  return name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "item";
}

const BINS = (binsJson as {
  items: Record<string, { bin: Exclude<Destination, "none">; name: string; basis: string; reason?: string }>;
}).items;

let pool: Pool | null = null;
let migrated: Promise<void> | null = null;

export function isDatabaseConfigured(): boolean {
  return Boolean(process.env.DATABASE_URL?.trim());
}

function getPool(): Pool {
  if (!pool) {
    const connectionString = process.env.DATABASE_URL?.trim();
    if (!connectionString) throw new Error("DATABASE_URL is required for the dashboard database.");
    pool = new Pool({ connectionString, max: 3 });
  }
  return pool;
}

async function withTransaction<T>(action: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await getPool().connect();
  let discard: Error | boolean | undefined;
  try {
    await client.query("BEGIN");
    try {
      const result = await action(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        discard = rollbackError instanceof Error ? rollbackError : true;
      }
      throw error;
    }
  } finally {
    client.release(discard);
  }
}

async function ensureSite(client: PoolClient, id: string, name = id): Promise<void> {
  await client.query(
    "INSERT INTO dashboard_sites (id, name) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING",
    [id, name],
  );
}

async function ensureCamera(client: PoolClient, site: string, id: string, name = id): Promise<void> {
  await client.query(
    "INSERT INTO dashboard_cameras (site_id, id, name) VALUES ($1, $2, $3) ON CONFLICT (site_id, id) DO NOTHING",
    [site, id, name],
  );
}

/** Serializes migrations across worker processes and permits retrying after a transient failure. */
function ensureReady(): Promise<void> {
  if (!migrated) {
    migrated = withTransaction(async (client) => {
      await client.query("SELECT pg_advisory_xact_lock($1, $2)", [20261017, 1]);
      const { rows: [before] } = await client.query<{ catalog_exists: boolean }>(
        "SELECT to_regclass('dashboard_catalog_items') IS NOT NULL AS catalog_exists",
      );
      await client.query(MIGRATION);
      const seed = await client.query(
        "INSERT INTO dashboard_seed_versions (name) VALUES ($1) ON CONFLICT DO NOTHING RETURNING name",
        ["catalog-v1"],
      );
      if (seed.rowCount || before?.catalog_exists === false) {
        for (const [id, row] of Object.entries(BINS)) {
          await client.query(
            `INSERT INTO dashboard_catalog_items (id, name, destination, basis, reason, status)
             VALUES ($1, $2, $3, $4, $5, 'approved') ON CONFLICT (id) DO UPDATE
             SET reason = EXCLUDED.reason
             WHERE dashboard_catalog_items.reason IS NULL
               AND dashboard_catalog_items.basis = EXCLUDED.basis
               AND dashboard_catalog_items.destination = EXCLUDED.destination`,
            [id, row.name, row.bin, row.basis, row.reason ?? null],
          );
        }
      }
      const { rows: [state] } = await client.query<{ sites_empty: boolean; cameras_empty: boolean }>(
        `SELECT NOT EXISTS (SELECT 1 FROM dashboard_sites) AS sites_empty,
                NOT EXISTS (SELECT 1 FROM dashboard_cameras) AS cameras_empty`,
      );
      if (state?.sites_empty || state?.cameras_empty) {
        for (const site of SITES) {
          await ensureSite(client, site.id, site.name);
          if (state.cameras_empty) {
            for (const camera of site.cameras) await ensureCamera(client, site.id, camera.id, camera.name);
          }
        }
      }
    }).catch((error) => {
      migrated = null;
      throw error;
    });
  }
  return migrated;
}

export async function listApproved(): Promise<CatalogRow[]> {
  await ensureReady();
  const { rows } = await getPool().query<CatalogRow>(
    "SELECT * FROM dashboard_catalog_items WHERE status = 'approved' ORDER BY name",
  );
  return rows;
}

export async function listPending(): Promise<CatalogRow[]> {
  await ensureReady();
  const { rows } = await getPool().query<CatalogRow>(
    "SELECT * FROM dashboard_catalog_items WHERE status = 'pending' ORDER BY last_seen_at DESC",
  );
  return rows;
}

export async function listCatalogAll(): Promise<CatalogRow[]> {
  await ensureReady();
  const { rows } = await getPool().query<CatalogRow>(
    "SELECT * FROM dashboard_catalog_items ORDER BY name, id",
  );
  return rows;
}

export type Sighting = { id: string; name: string; destination: Destination; basis: string; confidence?: number | null };

async function writeSighting(item: Sighting, db: Pool | PoolClient): Promise<void> {
  await db.query(
    `INSERT INTO dashboard_catalog_items (id, name, destination, basis, confidence)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (id) DO UPDATE
     SET times_seen = dashboard_catalog_items.times_seen + 1, last_seen_at = now(), updated_at = now()`,
    [item.id, item.name, item.destination, item.basis, item.confidence ?? null],
  );
}

/** Upserts a sighting: a new id is inserted as pending; a repeat just bumps sighting counts and timestamps. */
export async function recordSighting(item: Sighting): Promise<void> {
  await ensureReady();
  await writeSighting(item, getPool());
  emitDashboardEvent("catalog", { id: item.id });
}

export async function decide(id: string, decision: "approved" | "rejected"): Promise<CatalogRow | null> {
  await ensureReady();
  const { rows } = await getPool().query<CatalogRow>(
    "UPDATE dashboard_catalog_items SET status = $2, reviewed_at = now(), updated_at = now() WHERE id = $1 RETURNING *",
    [id, decision],
  );
  if (rows[0]) emitDashboardEvent("catalog", { id });
  return rows[0] ?? null;
}

export async function ingestAnnouncements(items: AnnouncementRecord[]): Promise<{ inserted: number; duplicates: number }> {
  await ensureReady();
  const inserted = await withTransaction(async (client) => {
    let count = 0;
    for (const item of items) {
      const result = await client.query(
        `INSERT INTO dashboard_announcements (
           id, announced_at, site_id, camera_id, track_id, item_id, item_name,
           destination, source, confidence, waited_s, reason, spoken, model_backend
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
         ON CONFLICT (id) DO NOTHING RETURNING id`,
        [
          item.id, item.announced_at, item.site_id, item.camera_id, item.track_id, item.item_id, item.item_name,
          item.destination, item.source, item.confidence, item.waited_s, item.reason, item.spoken, item.model_backend,
        ],
      );
      if (!result.rowCount) continue;
      count++;
      await ensureSite(client, item.site_id);
      await ensureCamera(client, item.site_id, item.camera_id);
      if (item.source === "new_item") {
        await writeSighting({
          id: item.item_id ?? slugify(item.item_name),
          name: item.item_name,
          destination: item.destination,
          basis: item.reason ?? "",
          confidence: item.confidence,
        }, client);
      }
    }
    return count;
  });
  if (inserted) emitDashboardEvent("announcement", { inserted });
  return { inserted, duplicates: items.length - inserted };
}

export async function recordHeartbeat(hb: HeartbeatInput): Promise<void> {
  await ensureReady();
  await withTransaction(async (client) => {
    await ensureSite(client, hb.site_id, hb.site_name ?? hb.site_id);
    await client.query(
      `INSERT INTO dashboard_cameras (
         site_id, id, name, status, fps, model_backend, last_heartbeat_at, offline_since, stream_url
       ) VALUES ($1, $2, $7, $3, $4, $5, statement_timestamp(),
                 CASE WHEN $3 = 'offline' THEN statement_timestamp() END, $6)
       ON CONFLICT (site_id, id) DO UPDATE SET
         name = COALESCE($8, dashboard_cameras.name),
         status = EXCLUDED.status, fps = EXCLUDED.fps, model_backend = EXCLUDED.model_backend,
         last_heartbeat_at = EXCLUDED.last_heartbeat_at,
         offline_since = CASE WHEN EXCLUDED.status = 'offline'
                              THEN COALESCE(dashboard_cameras.offline_since, EXCLUDED.offline_since) END,
         stream_url = EXCLUDED.stream_url
       WHERE dashboard_cameras.last_heartbeat_at IS NULL
          OR dashboard_cameras.last_heartbeat_at <= EXCLUDED.last_heartbeat_at`,
      [
        hb.site_id, hb.camera_id, hb.status, hb.fps, hb.model_backend, hb.stream_url,
        hb.camera_name ?? hb.camera_id, hb.camera_name ?? null,
      ],
    );
  });
  emitDashboardEvent("heartbeat", { site_id: hb.site_id, camera_id: hb.camera_id });
}

export async function upsertCatalogItem(item: CatalogInput): Promise<CatalogRow> {
  await ensureReady();
  const { id } = item;
  const { rows: [row] } = await getPool().query<CatalogRow>(
    `INSERT INTO dashboard_catalog_items (
       id, name, destination, basis, reason, material, hazard_class, status, reviewed_at, times_seen
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'approved', now(), 0)
     ON CONFLICT (id) DO UPDATE SET
       name = EXCLUDED.name, destination = EXCLUDED.destination, basis = EXCLUDED.basis,
       reason = EXCLUDED.reason, material = EXCLUDED.material, hazard_class = EXCLUDED.hazard_class,
       status = EXCLUDED.status, reviewed_at = EXCLUDED.reviewed_at, updated_at = now()
     RETURNING *`,
    [id, item.name, item.destination, item.basis, item.reason ?? null, item.material ?? null, item.hazard_class ?? null],
  );
  emitDashboardEvent("catalog", { id });
  return row;
}

export async function updateCatalogItem(id: string, patch: Partial<CatalogInput>): Promise<CatalogRow | null> {
  await ensureReady();
  const { rows: [row] } = await getPool().query<CatalogRow>(
    `UPDATE dashboard_catalog_items SET
       name = COALESCE($2, name), destination = COALESCE($3, destination), basis = COALESCE($4, basis),
       reason = CASE WHEN $5 THEN $6 ELSE reason END,
       material = CASE WHEN $7 THEN $8 ELSE material END,
       hazard_class = CASE WHEN $9 THEN $10 ELSE hazard_class END,
       updated_at = now()
     WHERE id = $1 RETURNING *`,
    [
      id, patch.name ?? null, patch.destination ?? null, patch.basis ?? null,
      patch.reason !== undefined, patch.reason ?? null,
      patch.material !== undefined, patch.material ?? null,
      patch.hazard_class !== undefined, patch.hazard_class ?? null,
    ],
  );
  if (row) emitDashboardEvent("catalog", { id });
  return row ?? null;
}

export async function deleteCatalogItem(id: string): Promise<boolean> {
  await ensureReady();
  const { rowCount } = await getPool().query("DELETE FROM dashboard_catalog_items WHERE id = $1", [id]);
  if (rowCount) emitDashboardEvent("catalog", { id });
  return Boolean(rowCount);
}

export async function bulkDecide(
  ids: string[],
  decision: "approved" | "rejected",
  overrideDestination?: Destination,
): Promise<CatalogRow[]> {
  await ensureReady();
  const { rows } = await getPool().query<CatalogRow>(
    `UPDATE dashboard_catalog_items SET
       status = $2, destination = COALESCE($3, destination), reviewed_at = now(), updated_at = now()
     WHERE id = ANY($1::text[]) AND status = 'pending' RETURNING *`,
    [ids, decision, decision === "approved" ? overrideDestination ?? null : null],
  );
  if (rows.length) emitDashboardEvent("catalog", { ids: rows.map((row) => row.id) });
  return rows;
}

type AnnouncementRow = Omit<AnnouncementRecord, "announced_at"> & {
  announced_at: Date | string;
};

function toIso(value: Date | string): string {
  return new Date(value).toISOString();
}

function announcement(row: AnnouncementRow): AnnouncementRecord {
  return { ...row, announced_at: toIso(row.announced_at) };
}

export async function queryAnnouncements(
  filters: AnnouncementFilters, from: Date, to: Date,
): Promise<{ rows: AnnouncementRecord[]; total: number }> {
  await ensureReady();
  const { rows: [page] } = await getPool().query<{ total: string | number; rows: AnnouncementRow[] }>(
    `WITH filtered AS (
       SELECT * FROM dashboard_announcements
       WHERE announced_at >= $1 AND announced_at < $2
         AND ($3::text IS NULL OR site_id = $3)
         AND ($4::text IS NULL OR destination = $4)
         AND ($5::text IS NULL OR source = $5)
         AND ($6::text = '' OR strpos(lower(item_name), lower($6)) > 0
              OR strpos(lower(COALESCE(item_id, '')), lower($6)) > 0)
     ), page AS (
       SELECT * FROM filtered ORDER BY announced_at DESC, id DESC LIMIT $7 OFFSET $8
     )
     SELECT (SELECT count(*) FROM filtered) AS total,
            COALESCE(json_agg(page ORDER BY page.announced_at DESC, page.id DESC), '[]') AS rows
     FROM page`,
    [from, to, filters.site, filters.dest, filters.source, filters.q, filters.limit, filters.offset],
  );
  return { rows: page.rows.map(announcement), total: Number(page.total) };
}

type SummaryRecord = Pick<AnnouncementRecord, "announced_at" | "source" | "destination" | "waited_s" | "confidence">;
type SummaryQueryRow = Omit<SummaryRecord, "announced_at"> & { announced_at: Date | string };

export async function querySummary(site: string | null, from: Date, to: Date): Promise<SummaryRecord[]> {
  await ensureReady();
  const { rows } = await getPool().query<SummaryQueryRow>(
    `SELECT announced_at, source, destination, waited_s, confidence FROM dashboard_announcements
     WHERE announced_at >= $1 AND announced_at < $2 AND ($3::text IS NULL OR site_id = $3)`,
    [from, to, site],
  );
  return rows.map((row) => ({ ...row, announced_at: toIso(row.announced_at) }));
}

type BinQueryRow = Pick<AnnouncementRecord, "site_id" | "item_name" | "destination"> & { count: number };

export async function queryBins(site: string | null, from: Date, to: Date): Promise<BinQueryRow[]> {
  await ensureReady();
  const { rows } = await getPool().query<BinQueryRow>(
    `SELECT site_id, item_name, destination, count(*)::int AS count
     FROM dashboard_announcements
     WHERE announced_at >= $1 AND announced_at < $2 AND ($3::text IS NULL OR site_id = $3)
     GROUP BY site_id, item_name, destination`,
    [from, to, site],
  );
  return rows;
}

const HEARTBEAT_DEGRADED_SECONDS = 60;
const HEARTBEAT_OFFLINE_SECONDS = 180;

type SiteQueryRow = {
  site_id: string;
  site_name: string;
  camera_id: string | null;
  camera_name: string | null;
} & Omit<CameraHealth, "id" | "name" | "last_heartbeat_at" | "offline_since"> & {
  last_heartbeat_at: Date | string | null;
  offline_since: Date | string | null;
};

export async function querySites(): Promise<SiteWithCameras[]> {
  await ensureReady();
  const { rows } = await getPool().query<SiteQueryRow>(
    `SELECT s.id AS site_id, s.name AS site_name, c.id AS camera_id, c.name AS camera_name,
       CASE WHEN c.status = 'offline' OR c.last_heartbeat_at IS NULL
                   OR c.last_heartbeat_at <= now() - make_interval(secs => $2) THEN 'offline'
            WHEN c.status = 'degraded' OR c.last_heartbeat_at <= now() - make_interval(secs => $1) THEN 'degraded'
            ELSE 'online' END AS status,
       c.fps, c.model_backend, c.last_heartbeat_at,
       CASE WHEN c.status = 'offline' THEN c.offline_since
            WHEN c.last_heartbeat_at <= now() - make_interval(secs => $2)
            THEN c.last_heartbeat_at + make_interval(secs => $2) END AS offline_since,
       c.stream_url
     FROM dashboard_sites s LEFT JOIN dashboard_cameras c ON c.site_id = s.id
     ORDER BY s.name, s.id, c.name, c.id`,
    [HEARTBEAT_DEGRADED_SECONDS, HEARTBEAT_OFFLINE_SECONDS],
  );
  const sites = new Map<string, SiteWithCameras>();
  for (const row of rows) {
    let site = sites.get(row.site_id);
    if (!site) {
      site = { id: row.site_id, name: row.site_name, cameras: [] };
      sites.set(row.site_id, site);
    }
    if (row.camera_id !== null && row.camera_name !== null) {
      site.cameras.push({
        id: row.camera_id,
        name: row.camera_name,
        status: row.status,
        fps: row.fps,
        model_backend: row.model_backend,
        last_heartbeat_at: row.last_heartbeat_at === null ? null : toIso(row.last_heartbeat_at),
        offline_since: row.offline_since === null ? null : toIso(row.offline_since),
        stream_url: row.stream_url,
      });
    }
  }
  return [...sites.values()];
}
