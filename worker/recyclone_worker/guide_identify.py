"""Causal identification with quality-weighted, decaying votes and redacted background naming.

Lock the first answer for a visit, except that special disposal always takes precedence.
Confidence and margin describe visual vote shares, not measured accuracy.
"""

import sys
from collections import deque
from pathlib import Path
from concurrent.futures import Executor, Future, ThreadPoolExecutor

import cv2
import numpy as np

from . import guide_message as gm
from .generic import for_event, generic_type
from .categories import ITEM_PROMPTS, PRODUCT_PARENT
from .crop_quality import assess_crop_quality, hand_scan_multiscale
from .rules_engine import RulesEngine

# Hazard votes use local special-disposal rules even if no outbound crop is available.
HAZARD_PROMPTS = {
    "hazard:sharps": ["a hypodermic needle", "a used syringe", "medical sharps"],
    "hazard:battery": ["a battery", "a lithium battery", "an AA battery", "a lithium-ion battery pack"],
    "hazard:electronics": ["a phone", "a charging cable", "a small electronic device", "an e-cigarette vape", "a light bulb"],
    "hazard:chemical": ["a can of paint", "a bottle of chemicals", "a propane canister", "an aerosol spray can", "a solvent bottle"],
}
FACE_KPS = (0, 1, 2, 3, 4)  # nose, eyes, ears
FACE_KP_MIN = 0.05          # fail closed: blank even face points the pose model is unsure about
SIZE_KP_MIN = 0.5           # only confident shoulder/hip pairs may SIZE a head (security review, 17 Oct)
HEAD_MIN_PX = 25.0          # smallest head box; a head that measures smaller than this is "unreliable" -> crop dropped


def head_box(kp):
    """((x0, y0, x1, y1), reliable) of a person's head, or None when no head point is seen at all (back turned).

    Around any face keypoint (even low confidence), else the square above the shoulders. Its size scales with the
    person (shoulder width, face span, body extent); "reliable" is False when none of those can be measured, and then
    a crop touching that head is dropped instead of sent (fail closed)."""
    def seen(j, c=FACE_KP_MIN):
        return kp[j][2] > c

    face = [kp[j][:2] for j in FACE_KPS if seen(j)]
    sh = [kp[j][:2] for j in (5, 6) if seen(j)]
    width = float(abs(sh[0][0] - sh[1][0])) if len(sh) == 2 and all(seen(j, SIZE_KP_MIN) for j in (5, 6)) else 0.0
    torso = [abs(float(kp[a][1] - kp[b][1])) for a, b in ((5, 11), (6, 12)) if seen(a, SIZE_KP_MIN) and seen(b, SIZE_KP_MIN)]
    span = float(max(p[0] for p in face) - min(p[0] for p in face)) if len(face) >= 2 else 0.0
    r = max(0.6 * width, 1.2 * span, 0.5 * max(torso, default=0.0))  # head ~ half a torso; only confident pairs
    reliable = r >= HEAD_MIN_PX
    r = max(r, HEAD_MIN_PX)
    if face:
        xs, ys = [float(p[0]) for p in face], [float(p[1]) for p in face]
        cx, cy = (min(xs) + max(xs)) / 2, (min(ys) + max(ys)) / 2
        return (cx - r, cy - r, cx + r, cy + r), reliable
    if sh:
        cx = float(sum(p[0] for p in sh)) / len(sh)
        top = float(min(p[1] for p in sh))
        return (cx - r, top - 2 * r, cx + r, top), reliable
    return None


FACE_MODEL_URL = "https://github.com/opencv/opencv_zoo/raw/main/models/face_detection_yunet/face_detection_yunet_2023mar.onnx"
FACE_MODEL = Path(__file__).resolve().parents[1] / "weights" / "face_detection_yunet_2023mar.onnx"
FACE_MODEL_MIN_BYTES = 100_000  # the published model is ~230 KB; anything smaller is a broken download
_DETECTOR: dict = {}


def ensure_face_detector() -> bool:
    """Download OpenCV's YuNet face detector once (temp file, size check, atomic rename); the guide calls this."""
    if not FACE_MODEL.exists():
        tmp = FACE_MODEL.with_suffix(".part")
        try:
            import os
            import urllib.request

            FACE_MODEL.parent.mkdir(parents=True, exist_ok=True)
            urllib.request.urlretrieve(FACE_MODEL_URL, tmp)
            if tmp.stat().st_size < FACE_MODEL_MIN_BYTES:
                raise ValueError("download too small")
            os.replace(tmp, FACE_MODEL)
        except Exception as e:  # noqa: BLE001
            tmp.unlink(missing_ok=True)
            print(f"note: face detector not available ({type(e).__name__}); no item crops will leave this machine",
                  file=sys.stderr)
            return False
    return face_detector_ready()


def face_detector_ready() -> bool:
    """True only when the face detector is on disk AND loads. Crops leave the machine only then (fail closed)."""
    if "yunet" in _DETECTOR:
        return _DETECTOR["yunet"] is not None
    try:
        ok = FACE_MODEL.exists() and FACE_MODEL.stat().st_size >= FACE_MODEL_MIN_BYTES
        _DETECTOR["yunet"] = cv2.FaceDetectorYN.create(str(FACE_MODEL), "", (320, 320), 0.6, 0.3, 50) if ok else None
    except Exception:  # noqa: BLE001 - a model that does not load counts as missing
        _DETECTOR["yunet"] = None
    return _DETECTOR["yunet"] is not None


def detect_faces(crop: np.ndarray) -> list[tuple[int, int, int, int]]:
    """Faces in a crop (OpenCV YuNet), a blanking layer that does not depend on the skeleton."""
    det = _DETECTOR.get("yunet")
    h, w = crop.shape[:2]
    det.setInputSize((w, h))
    _, faces = det.detect(crop)
    return [] if faces is None else [(int(f[0]), int(f[1]), int(f[2]), int(f[3])) for f in faces]


def _redact(crop: np.ndarray, x0: int, y0: int, heads: list) -> np.ndarray | None:
    """The crop as it may leave the machine, or None (dropped). Fail closed: no detector -> None; a head whose size
    cannot be estimated touching the crop -> None; otherwise every head region and every detected face blacked out."""
    if not face_detector_ready():
        return None
    h, w = crop.shape[:2]
    for head in heads:
        if head is None:
            continue
        (hx0, hy0, hx1, hy1), reliable = head
        touches = hx1 - x0 > 0 and hy1 - y0 > 0 and hx0 - x0 < w and hy0 - y0 < h
        if touches and not reliable:
            return None
        if touches:
            cv2.rectangle(crop, (int(hx0) - x0, int(hy0) - y0), (int(hx1) - x0, int(hy1) - y0), (0, 0, 0), -1)
    try:
        faces = detect_faces(crop)
    except Exception:
        return None  # detector failure must never release an unredacted crop
    for fx, fy, fw, fh in faces:
        cv2.rectangle(crop, (fx, fy), (fx + fw, fy + fh), (0, 0, 0), -1)
    return crop


def guide_prompts() -> dict:
    """CLIP vocabulary for the voice guide: the catalog (answers from the bin table) plus dangerous items."""
    return {**ITEM_PROMPTS, **HAZARD_PROMPTS}


DECAY_HALF_LIFE_S = 2.0
MIN_MARGIN = 0.12
HAZARD_OVERRIDE_P = 0.30
ITEM_P = 0.5        # CLIP P(item) for a hand crop to count as holding something
KNOWN_P = 0.6       # share of category votes needed to answer from the catalog without the LLM
MIN_VOTES = 3       # crops voting before a catalog answer
MIN_CROPS = 2       # item crops before the LLM is asked
CROP_GAP_S = 0.5    # kept crops at least this far apart (different moments/angles)
KEEP_CROPS = 3
HOLD_WINDOW_S = 1.5  # "holding" ends after this long without an item seen in a hand
HOLD_RECENT = 5      # "holding" starts when HOLD_CONFIRM of the last HOLD_RECENT looks at the hands saw an item
HOLD_CONFIRM = 3     #   (0.3-0.5 s at OBSERVE_EVERY_S), so one odd frame neither starts nor ends it
OBSERVE_EVERY_S = 0.1  # CLIP on a person's hands at most 10 times a second (speed; the hand moves little in 0.1 s)


class _Person:
    def __init__(self, n_cats: int):
        self.votes = np.zeros(n_cats, np.float64)
        self.n_votes = 0
        self.last_vote = None
        self.last_sharp = -1e9
        self.confidence = self.margin = 0.0
        self.item_id = None
        self.crops: list[tuple[float, float, np.ndarray]] = []  # (t, p_item * quality, crop)
        self.last_held = -1e9
        self.recent: deque[bool] = deque(maxlen=HOLD_RECENT)
        self.confirmed = False
        self.locked: tuple[dict, str] | None = None  # the first answer, kept for the visit
        self.job: Future | None = None


class ItemWatcher:
    def __init__(self, embed, scorer, table: dict, namer=None, advisor=None, executor: Executor | None = None,
                 rules_engine: RulesEngine | None = None):
        """embed(list[crop]) -> embeddings; scorer(emb) -> (p_item[n], p_cat[n, cats]) with scorer.cats."""
        self.embed, self.scorer, self.table = embed, scorer, table
        self.namer, self.advisor = namer, advisor
        self.rules_engine = rules_engine
        entries = rules_engine.list_items() if rules_engine else ()
        self.special = {entry.item_id: entry for entry in entries if entry.bin == "none"}
        self.executor = executor or ThreadPoolExecutor(max_workers=2)
        self.people: dict[int, _Person] = {}
        self.last_observed: dict[int, float] = {}
        self.heads: list = []

    def _person(self, track_id: int) -> _Person:
        return self.people.setdefault(track_id, _Person(len(self.scorer.cats)))

    def observe(self, track_id: int, t: float, frame: np.ndarray, kp) -> None:
        if t - self.last_observed.get(track_id, -1e9) < OBSERVE_EVERY_S:
            return
        self.last_observed[track_id] = t
        h, w = frame.shape[:2]
        crops, origins = [], []
        for b in hand_scan_multiscale(kp, w, h):
            x0, y0, x1, y1 = (int(v) for v in b)
            if x1 > x0 + 4 and y1 > y0 + 4:
                crops.append(frame[y0:y1, x0:x1])  # CLIP sees the raw crop, on this machine only
                origins.append((x0, y0))
        if not crops:
            return
        p_item, p_cat = self.scorer(self.embed(crops))
        qualities = [assess_crop_quality(c) for c in crops]
        eligible = [i for i, prob in enumerate(p_item) if prob >= ITEM_P]
        sharp = [i for i in eligible if not qualities[i].is_blurry]
        k = max(sharp or eligible, key=lambda i: p_item[i] * qualities[i].score) if eligible else 0
        p = self._person(track_id)
        if t - p.last_held > HOLD_WINDOW_S:  # the hand was empty for a while: confirm afresh
            p.recent.clear()
            p.confirmed = False
        p.recent.append(bool(p_item[k] >= ITEM_P))
        p.confirmed = p.confirmed or sum(p.recent) >= HOLD_CONFIRM
        if p_item[k] < ITEM_P:
            return
        p.last_held = t
        quality = qualities[k]
        if quality.is_blurry and t - p.last_sharp <= HOLD_WINDOW_S:
            return
        if not quality.is_blurry:
            p.last_sharp = t
        if p.last_vote is not None:
            p.votes *= 2 ** (-(t - p.last_vote) / DECAY_HALF_LIFE_S)
        p.last_vote = t
        weight = float(p_item[k]) * quality.score
        p.votes += p_cat[k] * weight
        p.n_votes += 1
        if all(abs(t - c[0]) >= CROP_GAP_S for c in p.crops):  # kept for the LLM: redacted, or not kept at all
            safe = _redact(crops[k].copy(), *origins[k], [head_box(kp), *self.heads])
            if safe is not None:
                p.crops.append((t, weight, safe))
                p.crops = sorted(p.crops, key=lambda c: -c[1])[:KEEP_CROPS]
        if p.n_votes >= MIN_VOTES:
            hazard, share, margin = self._hazard(p)
            if hazard and (not p.locked or p.locked[0]["bin"] != "none"):
                if hazard in self.special:
                    message = self.special[hazard].to_message()
                else:
                    label = hazard.split(":", 1)[1]
                    message = self.rules_engine.resolve_description(label) if self.rules_engine else None
                    if not message or message["bin"] != "none":
                        message = gm.from_suggestion({"name": label, "hazardous": True})
                p.locked = message, "rules"
                p.confidence, p.margin, p.item_id = share, margin, None
        if (p.locked is None and p.job is None and self.namer is not None and len(p.crops) >= MIN_CROPS and p.n_votes >= MIN_VOTES
                and self._catalog(p) is None):  # CLIP had its votes and still is not sure: ask the LLM
            p.job = self.executor.submit(self._identify, [c[2] for c in sorted(p.crops)])

    def holding(self, track_id: int, now: float) -> bool:
        p = self.people.get(track_id)
        return p is not None and p.confirmed and now - p.last_held <= HOLD_WINDOW_S

    def _hazard(self, p):
        votes = {c: v for c, v in zip(self.scorer.cats, p.votes) if c.startswith("hazard:") or c in self.special}
        total = float(p.votes.sum())
        share = float(sum(votes.values())) / total if total else 0.0
        if share + 1e-7 >= HAZARD_OVERRIDE_P:
            return max(votes, key=votes.get), share, 2 * share - 1
        return None, share, 0.0

    def _catalog(self, p: _Person) -> dict | None:
        total = float(p.votes.sum())
        if p.n_votes < MIN_VOTES or total <= 0 or self._hazard(p)[0]:
            return None
        raw = dict(zip(self.scorer.cats, p.votes))
        pooled = {}
        for cid, vote in raw.items():
            parent = PRODUCT_PARENT.get(cid, cid)
            if parent not in self.table or self.table.get(cid, {}).get("bin") != self.table[parent]["bin"]:
                parent = cid
            pooled[parent] = pooled.get(parent, 0.0) + vote
        for votes in (raw, pooled):
            cid = max(votes, key=votes.get)
            runner = max((v for c, v in votes.items() if c != cid), default=0.0)
            p.confidence = float(votes[cid] / total)
            p.margin = float((votes[cid] - runner) / total)
            if cid in self.table and p.confidence >= KNOWN_P and p.margin >= MIN_MARGIN:
                p.item_id = cid
                return gm.from_catalog(cid, self.table)
        return None

    def answer(self, track_id: int, now: float) -> tuple[dict, str] | None:
        p = self.people.get(track_id)
        if p is None:
            return None
        result = None
        if p.job is not None and p.job.done() and not p.job.cancelled() and p.job.exception() is None:
            result = p.job.result()
        if result and result["bin"] == "none" and (not p.locked or p.locked[0]["bin"] != "none"):
            p.locked, p.item_id = (result, "llm"), None
        if p.locked is None:
            known = self._catalog(p)
            if known is not None:
                p.locked = known, "catalog"
            elif result is not None:
                p.locked = result, "llm"
        return p.locked

    def answer_detail(self, track_id: int, now: float) -> dict | None:
        answer = self.answer(track_id, now)
        if answer is None:
            return None
        p = self.people[track_id]
        return {"message": answer[0], "source": answer[1], "confidence": p.confidence,
                "margin": p.margin, "model_backend": getattr(self.scorer, "backend_name", "clip")}

    def catalog_id(self, track_id: int) -> str | None:
        return self.people[track_id].item_id

    def set_heads(self, heads: list) -> None:
        """head_box() of everyone in the current frame (the guide sets this each frame)."""
        self.heads = [h for h in heads if h is not None]

    def forget(self, track_id: int) -> None:
        """The person is gone: drop their crops and votes, and cancel an LLM job that has not started."""
        p = self.people.pop(track_id, None)
        if p is not None and p.job is not None:
            p.job.cancel()
        self.last_observed.pop(track_id, None)

    def failed(self, track_id: int) -> bool:
        p = self.people.get(track_id)
        return p is not None and p.job is not None and p.job.done() and p.job.exception() is not None

    def _identify(self, crops: list[np.ndarray]) -> dict | None:
        try:
            ans = self.namer.name(crops)
            what = (ans or {}).get("what")
            cid = (ans or {}).get("catalog_item_id")
            if cid in self.special:
                return self.special[cid].to_message()
            named_rule = None
            if self.rules_engine and what:
                named_rule = self.rules_engine.resolve_description(what, ans.get("material"))
                if named_rule and named_rule["bin"] == "none":
                    return named_rule
            if cid in self.table:
                return gm.from_catalog(cid, self.table)
            description = self.namer.describe(crops) or {}
            gt = generic_type({"what": what, "generic": description})
            if gt is None:
                if self.rules_engine and description.get("name"):
                    hazard = self.rules_engine.resolve_description(description["name"], description.get("material"))
                    if hazard and hazard["bin"] == "none":
                        return hazard
                if description.get("hazardous"):
                    return gm.from_suggestion({"name": description.get("name") or what, "hazardous": True})
                return (named_rule if not description else None) or gm.default_trash(what)
            rule = None
            if self.rules_engine:
                rule = self.rules_engine.resolve_description(
                    gt["name"], gt["material"], gt["condition"] in ("food_residue", "liquid"))
                if rule and rule["bin"] == "none":
                    return rule
                form = self.rules_engine.resolve_description(gt["form"].replace("_", " "))
                if form and form["bin"] == "none":
                    return form
            special = gm.from_suggestion(for_event(gt))
            if special["bin"] == "none":
                return special
            if rule:
                return rule
            if self.advisor is not None and getattr(self.advisor, "available", True):
                gt = self.advisor.suggest(gt)
            return gm.from_suggestion(for_event(gt), description.get("reasons"))
        except Exception as e:
            print(f"note: identification failed ({type(e).__name__}); trash on arrival", file=sys.stderr)
            raise
