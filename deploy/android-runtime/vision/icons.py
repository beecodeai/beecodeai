"""基于连通域的图标候选框选（无模型、无 OpenCV）。

规则与最终提案 §3.4 一致：
灰度 < 200 二值化 -> 3x3 闭运算两次 -> 行程并查集连通域 -> 间距 <=10 合并
-> 短边 16-96、长宽比 0.5-2.0 过滤。
"""

import numpy as np

from geometry import area, ccl, iou, merge_boxes

MIN_SIDE = 16
MAX_SIDE = 96
MIN_ASPECT = 0.5
MAX_ASPECT = 2.0
CLOSE_ITERATIONS = 2
MERGE_GAP = 10


def _dilate(mask):
    result = mask.copy()
    for dy in (-1, 0, 1):
        for dx in (-1, 0, 1):
            result |= np.roll(np.roll(mask, dy, 0), dx, 1)
    return result


def _erode(mask):
    result = mask.copy()
    for dy in (-1, 0, 1):
        for dx in (-1, 0, 1):
            result &= np.roll(np.roll(mask, dy, 0), dx, 1)
    return result


def _close(mask):
    for _ in range(CLOSE_ITERATIONS):
        mask = _erode(_dilate(mask))
    return mask


def detect(gray):
    """gray: HxW uint8 灰度图；返回候选图标框。"""
    mask = _close(gray < 200)
    boxes = merge_boxes(ccl(mask, connectivity=8), MERGE_GAP)
    result = []
    for box in boxes:
        width = box[2] - box[0]
        height = box[3] - box[1]
        if not (MIN_SIDE <= width <= MAX_SIDE and MIN_SIDE <= height <= MAX_SIDE):
            continue
        if height == 0 or not (MIN_ASPECT <= width / height <= MAX_ASPECT):
            continue
        result.append([int(v) for v in box])
    return result


def drop_icons_inside_text(icons, texts):
    """图标框与高置信文字框重合（IoU>=0.5）时，说明是文字被框成了图标。"""
    strong = [t for t in texts if t["score"] >= 0.95]
    kept = []
    for icon in icons:
        if any(iou(icon, t["box"]) >= 0.5 for t in strong):
            continue
        kept.append(icon)
    return kept


def _same_row(a, b):
    small = min(a[3] - a[1], b[3] - b[1])
    overlap = max(0, min(a[3], b[3]) - max(a[1], b[1]))
    return small > 0 and overlap >= 0.5 * small


def _has_neighbor(box, texts, limit=80):
    for text in texts:
        other = text["box"]
        if other is box or len(text["text"].strip()) < 2:
            continue
        if not _same_row(box, other):
            continue
        if other[0] >= box[2] - 2 and other[0] - box[2] <= limit:
            return True
        if other[2] <= box[0] + 2 and box[0] - other[2] <= limit:
            return True
    return False


def drop_false_texts(texts, icons):
    """把被误读成单字的图标从文字列表里去掉。

    条件（全部满足）：单字符、score<0.95、与某图标 IoU>=0.40、
    文字框面积>=图标框面积、同一行 80px 内没有其它文字（孤立单字）。
    """
    kept = []
    for text in texts:
        value = text["text"].strip()
        if len(value) == 1 and text["score"] < 0.95:
            best = 0.0
            best_box = None
            for icon in icons:
                value_iou = iou(text["box"], icon)
                if value_iou > best:
                    best, best_box = value_iou, icon
            if (
                best_box is not None
                and best >= 0.40
                and area(text["box"]) >= area(best_box)
                and not _has_neighbor(text["box"], texts)
            ):
                continue
        kept.append(text)
    return kept
