"""纯 numpy 的几何工具：连通域、框合并、IoU、行分组。

运行环境没有 OpenCV，所以连通域用"行程编码 + 并查集"实现：
逐行找出连续的墨点区间（run），再把相邻行里重叠的 run 并起来。
"""

import numpy as np


def ccl(mask, connectivity=4):
    """返回连通域外接框列表 [[x0, y0, x1, y1], ...]（右下开区间）。

    connectivity=4 时只合并上下行有重叠的 run；=8 时允许斜对角相接。
    """
    height, width = mask.shape
    runs = []
    row_runs = []
    for y in range(height):
        row = mask[y].astype(np.int8)
        if not row.any():
            row_runs.append((len(runs), len(runs)))
            continue
        diff = np.diff(np.concatenate(([0], row, [0])))
        starts = np.where(diff == 1)[0]
        ends = np.where(diff == -1)[0]
        begin = len(runs)
        runs.extend((y, int(a), int(b)) for a, b in zip(starts, ends))
        row_runs.append((begin, len(runs)))

    parent = list(range(len(runs)))

    def find(i):
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    for y in range(1, height):
        prev_begin, prev_end = row_runs[y - 1]
        cur_begin, cur_end = row_runs[y]
        i = prev_begin
        for j in range(cur_begin, cur_end):
            _, bx0, bx1 = runs[j]
            slack = 1 if connectivity == 8 else 0
            while i < prev_end and runs[i][2] < bx0 - slack:
                i += 1
            k = i
            while k < prev_end and runs[k][1] <= bx1 + slack:
                ra, rb = find(k), find(j)
                if ra != rb:
                    parent[rb] = ra
                k += 1

    boxes = {}
    for idx, (y, x0, x1) in enumerate(runs):
        root = find(idx)
        if root not in boxes:
            boxes[root] = [x0, y, x1, y]
        else:
            box = boxes[root]
            if x0 < box[0]:
                box[0] = x0
            if y < box[1]:
                box[1] = y
            if x1 > box[2]:
                box[2] = x1
            if y > box[3]:
                box[3] = y
    return [[x0, y0, x1, y1 + 1] for x0, y0, x1, y1 in boxes.values()]


def merge_boxes(boxes, gap=10):
    """把间距不超过 gap 的框合并，避免一个图标被拆成几块。"""
    boxes = [list(b) for b in boxes]
    changed = True
    while changed:
        changed = False
        merged = []
        used = [False] * len(boxes)
        for i, box in enumerate(boxes):
            if used[i]:
                continue
            current = box[:]
            for j in range(i + 1, len(boxes)):
                if used[j]:
                    continue
                other = boxes[j]
                if (
                    current[2] + gap < other[0]
                    or other[2] + gap < current[0]
                    or current[3] + gap < other[1]
                    or other[3] + gap < current[1]
                ):
                    continue
                current = [
                    min(current[0], other[0]),
                    min(current[1], other[1]),
                    max(current[2], other[2]),
                    max(current[3], other[3]),
                ]
                used[j] = True
                changed = True
            used[i] = True
            merged.append(current)
        boxes = merged
    return boxes


def intersection(a, b):
    width = max(0, min(a[2], b[2]) - max(a[0], b[0]))
    height = max(0, min(a[3], b[3]) - max(a[1], b[1]))
    return width * height


def iou(a, b):
    inter = intersection(a, b)
    union = (a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter
    return inter / union if union > 0 else 0.0


def area(box):
    return max(0, box[2] - box[0]) * max(0, box[3] - box[1])


def row_groups(nodes, ratio=0.5):
    """按"纵向重叠 ≥ 较小高度的一半"把节点分行，返回按行、列排序的列表。"""
    ordered = sorted(nodes, key=lambda n: ((n["box"][1] + n["box"][3]) / 2, n["box"][0]))
    rows = []
    for node in ordered:
        placed = False
        for row in rows:
            anchor = row[0]
            small = min(node["box"][3] - node["box"][1], anchor["box"][3] - anchor["box"][1])
            overlap = max(0, min(node["box"][3], anchor["box"][3]) - max(node["box"][1], anchor["box"][1]))
            if small > 0 and overlap >= ratio * small:
                row.append(node)
                placed = True
                break
        if not placed:
            rows.append([node])
    rows.sort(key=lambda row: min(n["box"][1] for n in row))
    result = []
    for row in rows:
        row.sort(key=lambda n: n["box"][0])
        result.extend(row)
    return result
