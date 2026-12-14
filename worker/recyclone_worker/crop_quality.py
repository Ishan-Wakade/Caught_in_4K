"""Low-cost crop quality signals and hand proposals for live identification."""

from dataclasses import dataclass

import cv2
import numpy as np


@dataclass(frozen=True)
class CropQuality:
    sharpness: float
    exposure: float
    contrast: float
    size_score: float
    score: float
    is_blurry: bool


def assess_crop_quality(crop: np.ndarray, min_sharpness: float = 35.0) -> CropQuality:
    """Score a uint8 BGR, BGRA, or grayscale crop on a 0–1 scale."""
    if crop.ndim not in (2, 3) or crop.size == 0 or min(crop.shape[:2]) < 2:
        return CropQuality(0.0, 0.0, 0.0, 0.0, 0.0, True)
    if crop.ndim == 2:
        gray = crop
    elif crop.shape[2] == 1:
        gray = crop[:, :, 0]
    elif crop.shape[2] in (3, 4):
        gray = cv2.cvtColor(crop, cv2.COLOR_BGR2GRAY)
    else:
        return CropQuality(0.0, 0.0, 0.0, 0.0, 0.0, True)
    sharpness = float(cv2.Laplacian(gray, cv2.CV_64F).var())
    exposure = float(1.0 - np.mean((gray <= 8) | (gray >= 247)))
    contrast = float(gray.std())
    size_score = min(1.0, min(gray.shape) / 96.0)
    sharpness_score = min(1.0, sharpness / max(float(min_sharpness), 1e-6))
    contrast_score = min(1.0, contrast / 40.0)
    # Each factor can reduce the weight without erasing evidence when no better frame exists.
    score = size_score * (0.2 + 0.8 * sharpness_score) * (0.2 + 0.8 * exposure) * (0.3 + 0.7 * contrast_score)
    return CropQuality(sharpness, exposure, contrast, size_score, score, sharpness < min_sharpness)


def hand_scan_multiscale(kp, w: int, h: int) -> list:
    """Add tight hand boxes to the existing standard, expanded, and raised-hand proposals."""
    from .items import hand_box, hand_scan, iou

    boxes = hand_scan(kp, w, h)
    for side in ("L", "R"):
        box = hand_box(kp, side, w, h)
        if box is None:
            continue
        x0, y0, x1, y1 = box
        dx, dy = 0.075 * (x1 - x0), 0.075 * (y1 - y0)
        boxes.append((x0 + dx, y0 + dy, x1 - dx, y1 - dy))

    unique = []
    for box in boxes:
        if not any(iou(box, earlier) >= 0.85 for earlier in unique):
            unique.append(box)
    return unique
