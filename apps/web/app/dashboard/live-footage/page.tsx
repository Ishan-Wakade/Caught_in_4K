"use client";

import { useEffect, useRef, useState } from "react";
import { useFilters } from "@/components/dashboard/DashboardContext";
import { ago, num } from "@/lib/dashboard/format";
import type { CameraHealth } from "@/lib/dashboard/types";

type DemoClip = { file: string; label: string; test?: boolean };

/** Drop processed clips in apps/web/public/footage/ and list them here — a CCTV-style wall. `test` tags a clip as not-yet-reviewed. */
const CAMERAS: DemoClip[] = [
  { file: "IMG_9117_demo.mp4", label: "CAM 01" },
  { file: "IMG_9118_demo.mp4", label: "CAM 02" },
  { file: "IMG_9119_demo.mp4", label: "CAM 03" },
  { file: "IMG_9120_demo.mp4", label: "CAM 04" },
  { file: "IMG_9121_demo.mp4", label: "CAM 05" },
  { file: "IMG_7986_demo.mp4", label: "CAM 06" },
  { file: "IMG_7987_demo.mp4", label: "CAM 07" },
  { file: "IMG_2958_demo.mp4", label: "CAM 08", test: true },
  { file: "IMG_2959_demo.mp4", label: "CAM 09", test: true },
  { file: "IMG_2960_demo.mp4", label: "CAM 10", test: true },
  { file: "IMG_9096_demo.mp4", label: "CAM 11", test: true },
  { file: "IMG_9097_demo.mp4", label: "CAM 12", test: true },
  { file: "IMG_9100_demo.mp4", label: "CAM 13", test: true },
  { file: "IMG_9101_demo.mp4", label: "CAM 14", test: true },
  { file: "IMG_9102_demo.mp4", label: "CAM 15", test: true },
];

const CAMERA_STATUS: Record<CameraHealth["status"], { label: string; dot: string }> = {
  online: { label: "Online", dot: "bg-compost" },
  degraded: { label: "Degraded", dot: "bg-amber-500" },
  offline: { label: "Offline", dot: "bg-clay-light" },
};

const CLIP_FILTERS = ["All", "Reviewed", "Test"] as const;
type ClipFilter = (typeof CLIP_FILTERS)[number];

type Selection =
  | { kind: "clip"; file: string }
  | { kind: "camera"; siteId: string; cameraId: string };

function Telemetry({ camera }: { camera: CameraHealth }) {
  const { label, dot } = CAMERA_STATUS[camera.status];
  return (
    <span className="inline-flex max-w-full flex-wrap items-center gap-x-2 gap-y-1 rounded-full bg-white/10 px-3 py-1 text-xs text-white">
      <span aria-hidden="true" className={`size-2 shrink-0 rounded-full ${dot}`} />
      <span>{label}</span>
      <span className="break-words">{camera.model_backend ?? "Model unavailable"}</span>
      <span className="whitespace-nowrap tabular-nums">
        {camera.fps == null ? "FPS unavailable" : `${num(camera.fps)} FPS`}
      </span>
    </span>
  );
}

function ClipTag({ test }: { test?: boolean }) {
  return (
    <span className="rounded bg-black/70 px-2 py-1 text-[10px] font-bold tracking-wider text-white uppercase">
      {test ? "Test" : "Reviewed"}
    </span>
  );
}

function ClipTile({ clip, onExpand }: { clip: DemoClip; onExpand: () => void }) {
  return (
    <button
      type="button"
      onClick={onExpand}
      aria-label={`Expand ${clip.label} ${clip.test ? "test" : "reviewed"} clip`}
      className="group relative aspect-video overflow-hidden rounded-md border border-[#3A3C38] bg-night text-left"
    >
      <video
        src={`/footage/${clip.file}`}
        autoPlay
        loop
        muted
        playsInline
        preload="metadata"
        className="h-full w-full object-cover transition-transform duration-200 group-hover:scale-[1.02]"
      />
      <div className="pointer-events-none absolute inset-x-0 top-0 flex items-center justify-between gap-2 p-2.5">
        <span className="rounded bg-black/70 px-2 py-1 text-xs font-bold tracking-wide text-white">{clip.label}</span>
        <ClipTag test={clip.test} />
      </div>
    </button>
  );
}

function ExpandedCamera({ title, clip, camera, onClose }: {
  title: string;
  clip?: DemoClip;
  camera?: CameraHealth;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);

  return (
    <dialog
      ref={dialog}
      aria-label={title}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
      className="m-auto w-[min(90vw,56rem)] overflow-visible rounded-xl bg-night p-0 text-white backdrop:bg-black/80"
    >
      <div className="flex max-h-[90vh] flex-col gap-4 overflow-auto p-4">
        <div className="flex items-start justify-between gap-4">
          <div className="flex min-w-0 flex-col items-start gap-2">
            <h2 className="m-0 break-words text-lg font-bold">{title}</h2>
            {camera && <Telemetry camera={camera} />}
            {clip && <ClipTag test={clip.test} />}
          </div>
          <button
            type="button"
            onClick={onClose}
            className="shrink-0 rounded-md bg-white/10 px-3 py-1.5 text-sm font-bold hover:bg-white/20"
          >
            Close
          </button>
        </div>
        {clip && (
          <video
            src={`/footage/${clip.file}`}
            autoPlay
            loop
            muted
            playsInline
            controls
            aria-label={`Recorded clip from ${clip.label}`}
            className="max-h-[70vh] w-full rounded-md object-contain"
          />
        )}
        {camera && (
          <p className="m-0 text-sm text-white/80">
            {camera.last_heartbeat_at
              ? <>Last heartbeat <time dateTime={camera.last_heartbeat_at}>{ago(camera.last_heartbeat_at)}</time></>
              : "No heartbeat recorded"}
          </p>
        )}
      </div>
    </dialog>
  );
}

export default function LiveFootagePage() {
  const { sites, sitesError, mode } = useFilters();
  const [filter, setFilter] = useState<ClipFilter>("All");
  const [expanded, setExpanded] = useState<Selection | null>(null);
  const activeClip = expanded?.kind === "clip" ? CAMERAS.find((clip) => clip.file === expanded.file) : undefined;
  const activeSite = expanded?.kind === "camera" ? sites.find((site) => site.id === expanded.siteId) : undefined;
  const activeCamera = expanded?.kind === "camera" ? activeSite?.cameras.find((camera) => camera.id === expanded.cameraId) : undefined;
  const clips = CAMERAS.filter((clip) => filter === "All" || (filter === "Test" ? clip.test : !clip.test));

  return (
    <>
      <h1 className="m-0 font-display text-[40px] leading-none font-bold">Live footage</h1>
      <section aria-labelledby="site-cameras-heading" className="flex flex-col gap-4">
        <h2 id="site-cameras-heading" className="m-0 font-display text-[22px] font-bold">Site cameras</h2>
        {sitesError && <p role="alert" className="m-0 text-sm text-clay-deep">Unable to refresh camera telemetry.</p>}
        {!mode && !sitesError && <p role="status" className="m-0 text-sm text-muted">Loading cameras…</p>}
        {mode && !sites.some((site) => site.cameras.length) && <p className="m-0 text-sm text-muted">No cameras reporting.</p>}
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {sites.flatMap((site) => site.cameras.map((camera) => (
            <button
              key={JSON.stringify([site.id, camera.id])}
              type="button"
              onClick={() => setExpanded({ kind: "camera", siteId: site.id, cameraId: camera.id })}
              aria-label={`View telemetry for ${camera.name} at ${site.name}`}
              className="flex min-w-0 flex-col items-start gap-1 rounded-md bg-night p-3.5 text-left text-white hover:ring-2 hover:ring-forest"
            >
              <span className="text-xs text-white/80">{site.name}</span>
              <span className="font-bold">{camera.name}</span>
              <span className="mt-1"><Telemetry camera={camera} /></span>
            </button>
          )))}
        </div>
      </section>
      <section aria-labelledby="recorded-demos-heading" className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 id="recorded-demos-heading" className="m-0 font-display text-[22px] font-bold">Recorded demo clips</h2>
          <div role="group" aria-label="Filter recorded clips" className="flex gap-1 rounded-lg bg-paper-deep p-1">
            {CLIP_FILTERS.map((option) => (
              <button
                key={option}
                type="button"
                aria-pressed={filter === option}
                onClick={() => setFilter(option)}
                className={`rounded-md px-3 py-1.5 text-sm font-bold ${filter === option ? "bg-forest text-white" : "text-ink-2 hover:bg-card"}`}
              >
                {option}
              </button>
            ))}
          </div>
        </div>
        {/* Break out of the dashboard's max width so four tiles can span the browser. */}
        <div className="relative left-1/2 grid w-screen -translate-x-1/2 grid-cols-1 gap-4 px-4 sm:grid-cols-2 sm:px-6 lg:grid-cols-4">
          {clips.map((clip) => (
            <ClipTile key={clip.file} clip={clip} onExpand={() => setExpanded({ kind: "clip", file: clip.file })} />
          ))}
        </div>
      </section>
      {activeClip && (
        <ExpandedCamera title={`${activeClip.label} recording`} clip={activeClip} onClose={() => setExpanded(null)} />
      )}
      {activeCamera && activeSite && (
        <ExpandedCamera
          title={`${activeCamera.name} · ${activeSite.name}`}
          camera={activeCamera}
          onClose={() => setExpanded(null)}
        />
      )}
    </>
  );
}
