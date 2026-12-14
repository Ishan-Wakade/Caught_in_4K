import cv2
import numpy as np
import pytest

from recyclone_worker.crop_quality import assess_crop_quality, hand_scan_multiscale
from recyclone_worker.items import hand_box, hand_scan, iou


def test_quality_penalizes_blur_clipping_and_small_crops():
    x, y = np.indices((96, 96))
    textured = np.where((x // 4 + y // 4) % 2, 60, 195).astype(np.uint8)
    crop = cv2.cvtColor(textured, cv2.COLOR_GRAY2BGR)
    sharp = assess_crop_quality(crop)
    blurry = assess_crop_quality(cv2.GaussianBlur(crop, (25, 25), 5))
    clipped = assess_crop_quality(np.full_like(crop, 255))
    small = assess_crop_quality(crop[:24, :24])
    assert sharp.score > blurry.score > clipped.score > 0
    assert 0 <= sharp.score <= 1
    assert not sharp.is_blurry and blurry.is_blurry
    assert sharp.sharpness > blurry.sharpness
    assert sharp.contrast > blurry.contrast
    assert clipped.exposure == 0
    assert small.size_score == 0.25
    assert small.score < sharp.score


@pytest.mark.parametrize("shape", [(0, 20, 3), (1, 20, 3), (8, 8, 2)])
def test_invalid_crops_return_no_evidence(shape):
    quality = assess_crop_quality(np.zeros(shape, dtype=np.uint8))
    assert quality.is_blurry
    assert quality.score == 0


def test_hand_scan_multiscale_preserves_old_proposals_and_adds_tight_hand():
    kp = np.zeros((17, 3), dtype=np.float32)
    kp[0] = (200, 85, 0.9)
    kp[5] = (150, 160, 0.9)
    kp[6] = (250, 160, 0.9)
    kp[7] = (135, 195, 0.9)
    kp[9] = (130, 130, 0.9)
    w, h = 400, 350
    old = hand_scan(kp, w, h)
    boxes = hand_scan_multiscale(kp, w, h)

    assert len(old) == 3
    assert all(any(iou(b, candidate) >= 0.85 for candidate in boxes) for b in old)
    assert len(boxes) == 4
    standard = hand_box(kp, "L", w, h)
    tight = boxes[-1]
    assert tight[2] - tight[0] == pytest.approx(0.85 * (standard[2] - standard[0]))
    assert tight[3] - tight[1] == pytest.approx(0.85 * (standard[3] - standard[1]))


def test_hand_scan_multiscale_deduplicates_overlapping_hands():
    kp = np.zeros((17, 3), dtype=np.float32)
    kp[7] = kp[8] = (185, 215, 0.9)
    kp[9] = kp[10] = (190, 155, 0.9)
    boxes = hand_scan_multiscale(kp, 400, 350)
    assert len(boxes) == 3
    assert all(iou(a, b) < 0.85 for i, a in enumerate(boxes) for b in boxes[i + 1 :])
    assert all(0 <= x0 < x1 <= 400 and 0 <= y0 < y1 <= 350 for x0, y0, x1, y1 in boxes)
