"""Send announcement metadata from the guide's background dashboard worker."""

from __future__ import annotations

import hashlib
import json
import logging
import os
import queue
import re
import tempfile
import threading
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from time import monotonic

from .guide_message import NOT_SURE, NOT_SURE_WHERE

_LOG = logging.getLogger(__name__)
_RETRY_S = 5.0
_SOURCES = {"catalog": "catalog", "llm": "new_item", "rules": "new_item", "new_item": "new_item",
            "unsure": "unsure", "default": "late", "late": "late"}


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        # Bearer credentials are scoped to the configured dashboard.
        return None


class DashboardAnnouncementSink:
    """Use a dedicated outbox per dashboard and camera, with one writer at a time.

    The worker persists announcements before a delivery attempt. Once on disk,
    a restart can retry them with their original IDs. Heartbeats are ephemeral.
    """

    def __init__(self, api_base, token, site_id, camera_id, outbox_path,
                 model_backend="clip", timeout_s=3.0):
        self.api_base = api_base.rstrip("/")
        self.token = token
        self.site_id = site_id
        self.camera_id = camera_id
        self.outbox_path = Path(outbox_path)
        self.model_backend = model_backend
        self.timeout_s = timeout_s
        self._opener = urllib.request.build_opener(_NoRedirect)
        self._queue = queue.Queue()
        self._lock = threading.Lock()
        self._closed = False
        self._thread = threading.Thread(target=self._run, name="dashboard-sink", daemon=True)
        self._thread.start()

    def emit(self, record: dict) -> None:
        """Queue a guide announcement without performing disk or network I/O."""
        try:
            message = record["message"]
            announced_at = record.get("announced_at") or datetime.now(timezone.utc).isoformat()
            name = message["item"]
            source = _SOURCES.get(record["source"], "unsure")
            if source == "new_item" and message["bin"] == "trash" and message["reason"] in (NOT_SURE, NOT_SURE_WHERE):
                source = "unsure"
            identity = [self.site_id, self.camera_id, record["track_id"], record.get("announced_at"),
                        record.get("frame"), record.get("t")]
            digest = hashlib.sha256(json.dumps(identity, separators=(",", ":")).encode()).hexdigest()
            self._enqueue("announcements", {
                "id": f"ann_{digest[:16]}",
                "announced_at": announced_at,
                "site_id": self.site_id,
                "camera_id": self.camera_id,
                "track_id": record["track_id"],
                "item_id": record.get("item_id") or re.sub(r"[^a-z0-9]+", "_", name.lower()).strip("_") or None,
                "item_name": name,
                "destination": message["bin"],
                "source": source,
                "confidence": record.get("confidence"),
                "waited_s": record["waited_s"],
                "reason": message["reason"],
                "spoken": record["spoken"],
                "model_backend": record.get("model_backend") or self.model_backend,
            })
        except Exception:
            _LOG.warning("Could not queue dashboard announcement")

    def send_heartbeat(self, fps, status="online", site_name=None, camera_name=None) -> None:
        """Queue the current camera status."""
        try:
            payload = {"site_id": self.site_id, "camera_id": self.camera_id, "fps": fps, "status": status}
            if site_name is not None:
                payload["site_name"] = site_name
            if camera_name is not None:
                payload["camera_name"] = camera_name
            self._enqueue("heartbeat", payload)
        except Exception:
            _LOG.warning("Could not queue dashboard heartbeat")

    def _enqueue(self, endpoint: str, payload: dict) -> None:
        # Validate serializability before a malformed event reaches the outbox.
        json.dumps(payload, allow_nan=False)
        with self._lock:
            if not self._closed:
                self._queue.put_nowait((endpoint, payload))

    def close(self) -> None:
        """Stop accepting records and finish persisting the queued announcements."""
        try:
            with self._lock:
                if not self._closed:
                    self._closed = True
                    self._queue.put_nowait((None, None))
            self._thread.join(timeout=max(1.0, self.timeout_s * 2 + 1))
            if self._thread.is_alive():
                _LOG.warning("Dashboard sender was still running at shutdown")
        except Exception:
            _LOG.warning("Could not close dashboard sender")

    def _post(self, endpoint: str, payload: dict) -> bool:
        request = urllib.request.Request(
            f"{self.api_base}/api/dashboard/{endpoint}",
            data=json.dumps(payload, allow_nan=False).encode(),
            headers={"Authorization": f"Bearer {self.token}", "Content-Type": "application/json"},
            method="POST",
        )
        try:
            with self._opener.open(request, timeout=self.timeout_s) as response:
                return 200 <= response.status < 300
        except urllib.error.HTTPError as exc:
            exc.close()
            # An announcement conflict indicates the deterministic ID already exists.
            if endpoint == "announcements" and exc.code == 409:
                return True
            _LOG.warning("Dashboard rejected %s (HTTP %s)", endpoint, exc.code)
        except Exception:
            _LOG.warning("Dashboard %s delivery failed", endpoint)
        return False

    def _load(self) -> dict:
        pending = {}
        try:
            with self.outbox_path.open(encoding="utf-8") as existing:
                for line in existing:
                    if not line.strip():
                        continue
                    try:
                        payload = json.loads(line)
                        if (payload["site_id"], payload["camera_id"]) == (self.site_id, self.camera_id):
                            pending[payload["id"]] = payload
                        else:
                            raise ValueError("outbox belongs to another camera")
                    except (KeyError, TypeError, json.JSONDecodeError):
                        _LOG.warning("Skipped an invalid dashboard outbox entry")
        except FileNotFoundError:
            pass
        return pending

    def _save(self, pending: dict) -> None:
        self.outbox_path.parent.mkdir(parents=True, exist_ok=True)
        # Replace atomically after flushing the complete new snapshot.
        with tempfile.NamedTemporaryFile(dir=self.outbox_path.parent, delete=False, mode="w",
                                         encoding="utf-8") as outbox:
            temp_path = Path(outbox.name)
            try:
                for payload in pending.values():
                    outbox.write(json.dumps(payload, allow_nan=False) + "\n")
                outbox.flush()
                os.fsync(outbox.fileno())
                outbox.close()
                temp_path.replace(self.outbox_path)
            finally:
                temp_path.unlink(missing_ok=True)

    def _run(self) -> None:
        pending = None
        changes = {}
        heartbeat = None
        stopping = False
        poll_s = 0.0
        retry_at = 0.0
        while not stopping:
            try:
                requests = [self._queue.get(timeout=poll_s)]
                for _ in range(self._queue.qsize()):
                    requests.append(self._queue.get_nowait())
            except queue.Empty:
                requests = []
            poll_s = _RETRY_S
            for endpoint, payload in requests:
                if endpoint is None:
                    stopping = True
                elif endpoint == "heartbeat":
                    heartbeat = payload
                else:
                    changes[payload["id"]] = payload
            try:
                if pending is None:
                    pending = self._load()
                if changes:
                    updated = pending | changes
                    self._save(updated)
                    pending = updated
                    changes.clear()
                sent = set()
                failed = None
                if monotonic() >= retry_at:
                    for event_id, payload in pending.items():
                        if not self._post("announcements", payload):
                            failed = event_id
                            retry_at = monotonic() + _RETRY_S
                            break
                        sent.add(event_id)
                        # Flush new arrivals between retries even when there is a large backlog.
                        if self._closed or not self._queue.empty():
                            break
                if sent:
                    updated = {k: v for k, v in pending.items() if k not in sent}
                    self._save(updated)
                    pending = updated
                if failed is not None:
                    pending[failed] = pending.pop(failed)
                if heartbeat is not None:
                    self._post("heartbeat", heartbeat)
                    heartbeat = None
            except Exception:
                _LOG.warning("Could not process dashboard outbox")
