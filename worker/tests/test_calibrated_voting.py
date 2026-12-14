import json
from types import SimpleNamespace

import numpy as np
import pytest

from recyclone_worker import guide_identify as gi
from recyclone_worker.categories import PROMPT_TEMPLATES, ensemble_text_embeddings
from recyclone_worker.guide import Guide
from recyclone_worker.identify import Gallery
from recyclone_worker.items import Scorer
from recyclone_worker.rules_engine import RulesEngine


class Scoring:
    backend_name = "fake"
    cats = ["item_generic_can", "item_napkin", "hazard:battery", "hazard:sharps"]

    def __call__(self, crops):
        return np.ones(len(crops)), np.tile(self.row, (len(crops), 1))


@pytest.fixture
def watcher(monkeypatch):
    monkeypatch.setattr(gi, "face_detector_ready", lambda: False)
    rules = RulesEngine()
    return gi.ItemWatcher(lambda crops: crops, Scoring(), rules.to_bin_table(), rules_engine=rules)


def observe(watcher, rows, start=0, blurry=False):
    frame = np.random.default_rng(9).integers(30, 230, (300, 300, 3), dtype=np.uint8)
    if blurry:
        frame.fill(20)
    kp = np.zeros((17, 3))
    kp[7], kp[9] = (150, 50, 1), (150, 150, 1)
    for i, watcher.scorer.row in enumerate(rows):
        watcher.observe(7, start + i * .6, frame, kp)


def test_hazard_sum_overrides_locked_answer_and_stays_special(watcher):
    observe(watcher, [(1, 0, 0, 0)] * 3)
    assert watcher.answer(7, 2)[1] == "catalog"
    observe(watcher, [(.3, 0, .3, .4)] * 3, 2)
    assert watcher.answer(7, 4)[0]["bin"] == "none"
    observe(watcher, [(1, 0, 0, 0)] * 8, 4)
    assert watcher.answer(7, 9)[0]["bin"] == "none"


def test_threshold_boundary(watcher):
    observe(watcher, [(.70, 0, .15, .15)] * 3)
    assert watcher.answer_detail(7, 2)["confidence"] == pytest.approx(.3)
    assert watcher.answer(7, 2)[0]["bin"] == "none"


def test_decay_and_skip_blur(watcher):
    observe(watcher, [(1, 0, 0, 0)])
    observe(watcher, [(0, 1, 0, 0)], 1, blurry=True)
    assert watcher.people[7].n_votes == 1
    observe(watcher, [(0, 1, 0, 0)], gi.DECAY_HALF_LIFE_S)
    assert watcher.people[7].votes[0] == pytest.approx(watcher.people[7].votes[1] / 2)


def test_margin_is_independent_gate(watcher, monkeypatch):
    monkeypatch.setattr(gi, "KNOWN_P", .50)
    observe(watcher, [(.55, .45, 0, 0)] * 3)
    assert watcher.answer_detail(7, 2) is None


def test_detail_logged_and_sink_heartbeat(watcher, tmp_path):
    observe(watcher, [(.8, .2, 0, 0)] * 3)
    log = tmp_path / "out.jsonl"
    events, beats = [], []
    sink = SimpleNamespace(emit=events.append, send_heartbeat=beats.append)
    guide = Guide(lambda frame: [], watcher, SimpleNamespace(area=None),
                  SimpleNamespace(speak=lambda *args: None), log, dashboard_sink=sink)
    guide._speak(10, 2, 7, *watcher.answer(7, 2))
    for t in [2, 16, 17, 31, 32]:
        guide.step(1, t, None)
    assert beats == [0.] * 3
    assert events == [json.loads(log.read_text())]
    assert events[0]["model_backend"] == "fake"
    assert events[0]["item_id"] == "item_generic_can"
    assert events[0]["margin"] == pytest.approx(.6)
    assert events[0]["confidence"] == pytest.approx(.8)


def test_rules_before_advisor(watcher):
    watcher.namer = SimpleNamespace(name=lambda crops: {"what": "an object"},
                                    describe=lambda crops: {"name": "foil", "material": "metal", "form": "sheet"})
    watcher.advisor = SimpleNamespace(suggest=lambda gt: pytest.fail("unnecessary advisor call"))
    assert watcher._identify([])["bin"] == "recycle"


def test_scorer_fusion_and_templates():
    seen = []
    def texts(prompts):
        seen.extend(prompts)
        return np.tile([0., 1.], (len(prompts), 1))

    clip = SimpleNamespace(texts=texts, recommended_logit_scale=3, logit_bias=-1)
    np.testing.assert_allclose(ensemble_text_embeddings(clip, ["can"]), [[0, 1]])
    assert seen == [s.format(p="can") for s in PROMPT_TEMPLATES]
    gallery = Gallery()
    gallery.add("can", [1., 0.])
    scorer = Scorer(clip, {"can": ["can"], "other": ["other"]}, gallery=gallery, ensemble_templates=True)
    assert scorer.logit_scale == 3 and scorer.logit_bias == -1
    item, cats = scorer(np.array([[1., 0.]]))
    assert item[0] == pytest.approx(cats.sum())
    assert cats[0, 0] / cats[0, 1] == pytest.approx(np.exp(.35 * 3))


def test_pack_special_disposal_wins_locally_and_from_description(tmp_path):
    pack = tmp_path / "rules.json"
    pack.write_text(json.dumps({
        "items": {"item_generic_can": {"bin": "none", "name": "pressurized can", "place": "local depot"}},
        "hazard_overrides": {"battery": "local battery collection"},
    }))
    rules = RulesEngine(pack)
    watcher = gi.ItemWatcher(lambda crops: crops, Scoring(), rules.to_bin_table(), rules_engine=rules)
    observe(watcher, [(1, 0, 0, 0)] * 3)
    assert watcher.answer(7, 2)[0]["place"] == "local depot"
    watcher.namer = SimpleNamespace(name=lambda crops: {"what": "object"},
                                    describe=lambda crops: {"name": "battery", "form": "cell", "hazardous": True})
    assert watcher._identify([])["place"] == "local battery collection"


def test_pack_is_provider_context_unless_overridden(monkeypatch):
    from recyclone_worker import cli

    seen = []
    monkeypatch.setattr(cli, "cmd_guide", lambda args, parts: seen.append(args.local_rules))
    argv = ["guide", "--rules", "local.json", "--source", "0", "--area", "pick"]
    cli.main(argv)
    cli.main(argv + ["--local-rules", "source.md"])
    assert seen == ["local.json", "source.md"]


def test_detector_failure_drops_outbound_crop(monkeypatch):
    monkeypatch.setattr(gi, "face_detector_ready", lambda: True)

    def failed(crop):
        raise RuntimeError("bad detector")

    monkeypatch.setattr(gi, "detect_faces", failed)
    assert gi._redact(np.zeros((32, 32, 3), dtype=np.uint8), 0, 0, []) is None
