"""Deterministic decision regression benchmark. No model weights, cameras or network.

Synthetic probabilities are inputs, not predictions of real-world performance.
JSON goes to stdout, the human-readable table to stderr.
"""

import json
import sys
from unittest.mock import patch

import numpy as np

from recyclone_worker import guide_identify as gi
from recyclone_worker.rules_engine import RulesEngine


class SyntheticScorer:
    cats = ["item_generic_can", "item_napkin", "hazard:battery", "hazard:chemical"]
    backend_name = "synthetic"

    def __call__(self, crops):
        return np.ones(len(crops)), np.tile(self.row, (len(crops), 1))


def benchmark():
    rules = RulesEngine()
    table = rules.to_bin_table()
    rng = np.random.default_rng(42)
    sharp = rng.integers(30, 225, (320, 320, 3), dtype=np.uint8)
    blurry = np.full_like(sharp, 125)
    kp = np.zeros((17, 3), dtype=np.float32)
    kp[7], kp[9] = (160, 80, 1), (160, 160, 1)
    can, napkin = (1, 0, 0, 0), (0, 1, 0, 0)
    suites = {
        "blurry": ([napkin] * 2 + [can] * 3, {0, 1}, "recycle"),
        "noisy": ([(.56, .44, 0, 0)] * 3 + [napkin], set(), "compost"),
        "hazard": ([(.68, 0, .2, .12)] * 3, set(), "none"),
        "ambiguous": ([(.53, .47, 0, 0)] * 3, set(), "defer"),
    }
    results = {}
    # Simulate a camera with no face detector. Only local, causal decisions are possible.
    with patch.object(gi, "face_detector_ready", return_value=False):
        for suite, (rows, blurred, expected) in suites.items():
            scorer = SyntheticScorer()
            watcher = gi.ItemWatcher(lambda crops: crops, scorer, table, rules_engine=rules)
            raw = "defer"
            for i, scorer.row in enumerate(rows):
                t = i * 1.1
                watcher.observe(1, t, blurry if i in blurred else sharp, kp)
                answer = watcher.answer(1, t)  # Guide warms speech at the first actionable result.
                if raw == "defer" and i + 1 >= gi.MIN_VOTES:
                    mean = np.mean(rows[:i + 1], axis=0)
                    cid = scorer.cats[int(np.argmax(mean))]
                    if cid in table and mean.max() >= gi.KNOWN_P:
                        raw = table[cid]["bin"]
            actual = answer[0]["bin"] if answer else "defer"
            results[suite] = {"baseline": raw, "pipeline": actual, "expected": expected, "frames": len(rows)}
    return results


if __name__ == "__main__":
    results = benchmark()
    print(json.dumps({"synthetic": True, "suites": results}, indent=2))
    print("Synthetic suite   Baseline    Pipeline    Expected", file=sys.stderr)
    for name, row in results.items():
        print(f"{name:17} {row['baseline']:11} {row['pipeline']:11} {row['expected']}", file=sys.stderr)
    if any(row["pipeline"] != row["expected"] for row in results.values()):
        sys.exit(1)
