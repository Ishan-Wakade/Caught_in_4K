"""Exercise dashboard persistence and HTTP mapping with local fakes."""

import hashlib
import json
import queue
import threading

from recyclone_worker import dashboard_sink as ds


def _record(source="catalog", **extra):
    return {
        "announced_at": "2026-10-17T12:00:00+00:00",
        "frame": 18,
        "t": 0.6,
        "track_id": 7,
        "message": {"item": "aluminum can", "bin": "recycle", "reason": "metal cans can be recycled"},
        "source": source,
        "spoken": "Recycling. Aluminum can should be placed in recycling because metal cans can be recycled.",
        "waited_s": 0.2,
        **extra,
    }


class _Response:
    status = 201

    def __enter__(self):
        return self

    def __exit__(self, *_):
        pass


def _fake_opener(monkeypatch, send):
    class Opener:
        def open(self, request, timeout):
            return send(request, timeout)

    monkeypatch.setattr(ds.urllib.request, "build_opener", lambda *_: Opener())


def _sink(path):
    return ds.DashboardAnnouncementSink("https://dashboard.invalid/", "test-token", "site-1", "camera-1", path)


def test_send_announcements_and_heartbeat(monkeypatch, tmp_path):
    requests = queue.Queue()

    def send(request, timeout):
        requests.put((request, timeout))
        return _Response()

    _fake_opener(monkeypatch, send)
    path = tmp_path / "pending.jsonl"
    sink = _sink(path)
    try:
        sink.emit(_record("llm", confidence=0.8, model_backend="siglip", item_id="metal_can"))
        request, timeout = requests.get(timeout=3)
        assert request.full_url == "https://dashboard.invalid/api/dashboard/announcements"
        assert request.get_method() == "POST"
        assert request.get_header("Authorization") == "Bearer test-token"
        assert timeout == 3.0
        identity = b'["site-1","camera-1",7,"2026-10-17T12:00:00+00:00",18,0.6]'
        assert json.loads(request.data) == {
            "id": "ann_" + hashlib.sha256(identity).hexdigest()[:16],
            "announced_at": "2026-10-17T12:00:00+00:00",
            "site_id": "site-1",
            "camera_id": "camera-1",
            "track_id": 7,
            "item_id": "metal_can",
            "item_name": "aluminum can",
            "destination": "recycle",
            "source": "new_item",
            "confidence": 0.8,
            "waited_s": 0.2,
            "reason": "metal cans can be recycled",
            "spoken": _record()["spoken"],
            "model_backend": "siglip",
        }
        sink.send_heartbeat(24.5, "online", site_name="Main", camera_name="Bins")
        request, _ = requests.get(timeout=3)
        assert request.full_url == "https://dashboard.invalid/api/dashboard/heartbeat"
        assert json.loads(request.data) == {
            "site_id": "site-1", "camera_id": "camera-1", "fps": 24.5, "status": "online",
            "site_name": "Main", "camera_name": "Bins",
        }
    finally:
        sink.close()
    assert path.read_text() == ""


def test_durable_before_send_and_retries_on_restart(monkeypatch, tmp_path):
    requests = queue.Queue()
    path = tmp_path / "subdir" / "pending.jsonl"

    def offline(request, timeout):
        requests.put((json.loads(request.data), path.read_text()))
        raise TimeoutError

    _fake_opener(monkeypatch, offline)
    sink = _sink(path)
    try:
        sink.emit(_record("default"))
        payload, persisted = requests.get(timeout=3)
    finally:
        sink.close()
    assert json.loads(persisted) == payload
    assert json.loads(path.read_text()) == payload
    assert payload["source"] == "late"
    assert payload["item_id"] == "aluminum_can"
    assert payload["confidence"] is None
    assert "test-token" not in persisted

    def online(request, timeout):
        requests.put(json.loads(request.data))
        return _Response()

    _fake_opener(monkeypatch, online)
    sink = _sink(path)
    try:
        assert requests.get(timeout=3) == payload
    finally:
        sink.close()
    assert path.read_text() == ""


def test_emit_queues_during_blocked_request(monkeypatch, tmp_path):
    started = threading.Event()
    release = threading.Event()

    def send(request, timeout):
        started.set()
        release.wait(timeout=3)
        raise TimeoutError

    _fake_opener(monkeypatch, send)
    path = tmp_path / "pending.jsonl"
    sink = _sink(path)
    try:
        sink.emit(_record())
        assert started.wait(timeout=3)
        sink.emit(_record("unsure", track_id=8))
        assert not release.is_set()
    finally:
        release.set()
        sink.close()
    assert [json.loads(line)["source"] for line in path.read_text().splitlines()] == ["catalog", "unsure"]


def test_retry_in_background_without_another_announcement(monkeypatch, tmp_path):
    monkeypatch.setattr(ds, "_RETRY_S", 0.01)
    requests = queue.Queue()
    path = tmp_path / "pending.jsonl"

    def send(request, timeout):
        payload = json.loads(request.data)
        requests.put(payload)
        if not send.has_failed:
            send.has_failed = True
            raise TimeoutError
        return _Response()

    send.has_failed = False
    _fake_opener(monkeypatch, send)
    sink = _sink(path)
    try:
        sink.emit(_record())
        assert requests.get(timeout=3) == requests.get(timeout=3)
    finally:
        sink.close()
    assert path.read_text() == ""


def test_invalid_records_do_not_reach_the_outbox(monkeypatch, tmp_path):
    requests = queue.Queue()

    def send(request, timeout):
        requests.put(request)
        return _Response()

    _fake_opener(monkeypatch, send)
    path = tmp_path / "pending.jsonl"
    sink = _sink(path)
    sink.emit({})
    sink.emit(_record(confidence=float("nan")))
    sink.close()
    assert requests.empty()
    assert not path.exists()


def test_replay_yields_to_new_records_before_next_post(monkeypatch, tmp_path):
    path = tmp_path / "pending.jsonl"
    path.write_text("".join(json.dumps({"id": i, "site_id": "site-1", "camera_id": "camera-1"}) + "\n"
                            for i in ["old1", "old2"]))
    started, release = threading.Event(), threading.Event()
    snapshots = queue.Queue()

    def send(request, timeout):
        if json.loads(request.data)["id"] == "old1":
            started.set()
            release.wait(timeout=3)
        else:
            snapshots.put([json.loads(line) for line in path.read_text().splitlines()])
        return _Response()

    _fake_opener(monkeypatch, send)
    sink = _sink(path)
    try:
        assert started.wait(timeout=3)
        sink.emit(_record())
        release.set()
        assert any(row.get("track_id") == 7 for row in snapshots.get(timeout=3))
    finally:
        release.set()
        sink.close()
