export type Destination = "compost" | "recycle" | "trash" | "none";
export type Source = "catalog" | "new_item" | "unsure" | "late";
export type Range = "today" | "7d" | "30d";
export type DataMode = "postgres" | "sample_fallback";

export type HeartbeatInput = {
  site_id: string;
  camera_id: string;
  status: "online" | "offline" | "degraded";
  fps: number | null;
  model_backend: string | null;
  stream_url: string | null;
  site_name?: string | null;
  camera_name?: string | null;
};
export type CameraHealth = Omit<HeartbeatInput, "site_id" | "camera_id"> & {
  id: string;
  name: string;
  last_heartbeat_at: string | null;
  offline_since: string | null;
};
export type SiteWithCameras = { id: string; name: string; cameras: CameraHealth[] };

export type AnnouncementRecord = {
  id: string;
  announced_at: string;
  site_id: string;
  camera_id: string;
  track_id: string | null;
  item_id: string | null;
  item_name: string;
  destination: Destination;
  source: Source;
  confidence: number | null;
  waited_s: number | null;
  reason: string | null;
  spoken: string | null;
  model_backend: string | null;
};
export type CatalogInput = {
  id: string;
  name: string;
  destination: Destination;
  basis: string;
  reason?: string | null;
  material?: string | null;
  hazard_class?: string | null;
};
export type DashboardFilters = { site: string | null; range: Range };
export type AnnouncementFilters = DashboardFilters & {
  dest: Destination | null;
  source: Source | null;
  q: string;
  limit: number;
  offset: number;
};
type Counts = Record<Destination, number>;
export type TimeBucket = { start: string; label: string; counts: Counts; total: number };
export type DashboardSummary = DashboardFilters & {
  mode: DataMode;
  total: number;
  counts: Counts;
  sources: Record<Source, number>;
  /** Fractions of announcements. Diversion excludes special disposal from its denominator. */
  diversionRate: number;
  fallbackRate: number;
  avgWaitedS: number | null;
  avgConfidence: number | null;
  buckets: TimeBucket[];
};
export type SiteBinBreakdown = {
  site_id: string;
  name: string;
  total: number;
  counts: Counts;
  items: { item_name: string; destination: Destination; count: number }[];
};
export type DashboardBinsResponse = DashboardFilters & { mode: DataMode; sites: SiteBinBreakdown[] };
export type DashboardSitesResponse = { mode: DataMode; sites: SiteWithCameras[] };
export type AnnouncementPageResponse = {
  mode: DataMode;
  rows: AnnouncementRecord[];
  total: number;
  limit: number;
  offset: number;
};
