"""PP-OCRv6 检测 + 识别（ONNX Runtime CPU，无 OpenCV）。

流程与最终提案 §3.4 一致：
尺寸自适应（小图放大 / 长截图切片 / 其余单次）-> det -> 连通域取框 -> 扩框
-> rec -> CTC 解码 -> 行合并。
"""

import os
import warnings

import numpy as np
from PIL import Image

# Android 是官方不列出的平台，但 CPU 推理可用；这条警告每次都会打，属于噪音。
warnings.filterwarnings("ignore", message=r"Unsupported platform \(android\)\..*")

import onnxruntime as ort  # noqa: E402

from geometry import ccl, iou


def _overlap(a, b):
    return iou(a, b)

DET_THRESHOLD = 0.3
DET_BOX_SCORE = 0.3
BOX_EXPAND_X = 0.3
BOX_EXPAND_Y = 0.5
DET_LIMIT = 960

TILE_HEIGHT = 1024
TILE_OVERLAP = 80
REC_HEIGHT = 48
REC_MIN_WIDTH = 320
REC_MAX_WIDTH = 640


def _varint(data, index):
    value = 0
    shift = 0
    while True:
        byte = data[index]
        index += 1
        value |= (byte & 0x7F) << shift
        if not byte & 0x80:
            return value, index
        shift += 7


def read_metadata(path):
    """不依赖 onnx 包，从 ONNX 文件里读出 metadata_props（只解析需要的字段）。"""
    data = open(path, "rb").read()
    index = 0
    result = {}
    while index < len(data):
        key, index = _varint(data, index)
        field, wire = key >> 3, key & 7
        if wire == 0:
            _, index = _varint(data, index)
            continue
        if wire == 1:
            index += 8
            continue
        if wire == 5:
            index += 4
            continue
        if wire != 2:
            raise ValueError("不支持的 protobuf wire type: %s" % wire)
        length, index = _varint(data, index)
        chunk = data[index:index + length]
        index += length
        if field != 14:
            continue
        pos = 0
        entry = {}
        while pos < len(chunk):
            sub_key, pos = _varint(chunk, pos)
            sub_field, sub_wire = sub_key >> 3, sub_key & 7
            if sub_wire != 2:
                if sub_wire == 0:
                    _, pos = _varint(chunk, pos)
                elif sub_wire == 1:
                    pos += 8
                elif sub_wire == 5:
                    pos += 4
                else:
                    raise ValueError("metadata 字段格式错误")
                continue
            size, pos = _varint(chunk, pos)
            value = chunk[pos:pos + size].decode("utf-8")
            pos += size
            entry[sub_field] = value
        if 1 in entry and 2 in entry:
            result[entry[1]] = entry[2]
    return result


def _det_input(image, limit):
    width, height = image.size
    scale = min(limit / max(width, height), 1.0)
    if max(width, height) < limit:
        scale = limit / max(width, height)
    target_w = max(32, int(round(width * scale / 32)) * 32)
    target_h = max(32, int(round(height * scale / 32)) * 32)
    resized = image.resize((target_w, target_h), Image.BILINEAR)
    array = np.asarray(resized).astype(np.float32) / np.float32(255.0)
    mean = np.array([0.485, 0.456, 0.406], dtype=np.float32)
    std = np.array([0.229, 0.224, 0.225], dtype=np.float32)
    array = (array - mean) / std
    return array.transpose(2, 0, 1)[None], scale


def _rec_input(image):
    width, height = image.size
    target_w = max(REC_MIN_WIDTH, int(round(width * REC_HEIGHT / max(height, 1))))
    target_w = min(REC_MAX_WIDTH, target_w)
    target_w = max(8, int(round(target_w / 8)) * 8)
    resized = image.resize((target_w, REC_HEIGHT), Image.BILINEAR)
    array = np.asarray(resized).astype(np.float32) / np.float32(255.0)
    array = (array - np.float32(0.5)) / np.float32(0.5)
    return array.transpose(2, 0, 1)[None]


class OcrEngine(object):
    def __init__(self, models_dir, threads=4):
        options = ort.SessionOptions()
        options.intra_op_num_threads = threads
        options.inter_op_num_threads = 1
        det_path = os.path.join(models_dir, "det.onnx")
        rec_path = os.path.join(models_dir, "rec.onnx")
        self.det = ort.InferenceSession(det_path, options, providers=["CPUExecutionProvider"])
        self.rec = ort.InferenceSession(rec_path, options, providers=["CPUExecutionProvider"])
        metadata = read_metadata(rec_path)
        self.chars = metadata["character"].split("\n")
        self.blank = 0
        self.space = len(self.chars) + 1

    def _detect(self, image, limit):
        array, scale = _det_input(image, limit)
        prob = self.det.run(None, {"x": array})[0][0, 0]
        components = ccl(prob > DET_THRESHOLD, connectivity=4)
        scored = []
        for x0, y0, x1, y1 in components:
            if x1 - x0 < 12 or y1 - y0 < 12:
                continue
            score = float(prob[y0:y1, x0:x1].mean())
            if score < DET_BOX_SCORE:
                continue
            expand_x = int((x1 - x0) * BOX_EXPAND_X)
            expand_y = int((y1 - y0) * BOX_EXPAND_Y)
            scored.append((score, [x0 - expand_x, y0 - expand_y, x1 + expand_x, y1 + expand_y]))
        scored.sort(key=lambda item: -item[0])
        kept = []
        for score, box in scored:
            if any(_overlap(box, other) >= 0.5 for other in kept):
                continue
            kept.append(box)
        mapped = []
        for b in kept:
            box = [int(b[0] / scale), int(b[1] / scale), int(b[2] / scale), int(b[3] / scale)]
            if box[2] - box[0] < 5 or box[3] - box[1] < 5:
                continue
            mapped.append(box)
        return mapped

    def _decode(self, logits):
        indices = logits.argmax(-1)
        probs = logits.max(-1)
        chars = []
        scores = []
        previous = self.blank
        for index, prob in zip(indices, probs):
            if index != self.blank and index != previous:
                if index == self.space:
                    chars.append(" ")
                elif index - 1 < len(self.chars):
                    chars.append(self.chars[index - 1])
                scores.append(float(prob))
            previous = index
        text = "".join(chars).strip()
        score = sum(scores) / len(scores) if scores else 0.0
        return text, score

    def _recognize_tile(self, image, offset_y, limit):
        texts = []
        for box in self._detect(image, limit):
            x0 = max(0, box[0])
            y0 = max(0, box[1])
            x1 = min(image.width, box[2])
            y1 = min(image.height, box[3])
            if x1 - x0 < 4 or y1 - y0 < 4:
                continue
            crop = image.crop((x0, y0, x1, y1))
            logits = self.rec.run(None, {"x": _rec_input(crop)})[0][0]
            text, score = self._decode(logits)
            if not text:
                continue
            texts.append({
                "text": text,
                "box": [x0, y0 + offset_y, x1, y1 + offset_y],
                "score": round(score, 3),
            })
        return texts

    def recognize(self, image):
        width, height = image.size
        long_side = max(width, height)
        tiles = []
        limit = 1280 if long_side > 1280 else long_side
        if long_side < DET_LIMIT:
            scale = DET_LIMIT / long_side
            limit = DET_LIMIT
            tiles = [(0, 0, image.resize((int(width * scale), int(height * scale)), Image.BILINEAR))]
        elif long_side > 1600 and height / width > 1.5:
            step = TILE_HEIGHT - TILE_OVERLAP
            y = 0
            while y < height:
                y2 = min(height, y + TILE_HEIGHT)
                tiles.append((y, y2, image.crop((0, y, width, y2))))
                if y2 >= height:
                    break
                y += step
        else:
            tiles = [(0, height, image)]

        texts = []
        for index, (y0, _y1, tile) in enumerate(tiles):
            if index == 0 and len(tiles) == 1 and tile is not image:
                # 小图放大路径：坐标要除回原尺寸
                scale = tile.width / float(width)
                for item in self._recognize_tile(tile, 0, limit):
                    item["box"] = [int(v / scale) for v in item["box"]]
                    texts.append(item)
                continue
            texts.extend(self._recognize_tile(tile, y0, limit))


        return self._merge_tiles(texts)

    @staticmethod
    def _merge_tiles(texts):
        texts.sort(key=lambda t: (t["box"][1] + t["box"][3]) / 2)
        kept = []
        for item in texts:
            duplicate = False
            for other in kept:
                same_text = item["text"] == other["text"]
                close_y = abs((item["box"][1] + item["box"][3]) / 2 - (other["box"][1] + other["box"][3]) / 2) <= 15
                close_x = abs(item["box"][0] - other["box"][0]) <= 16
                if same_text and close_y and close_x:
                    if item["score"] > other["score"]:
                        other.update(item)
                    duplicate = True
                    break
            if not duplicate:
                kept.append(dict(item))
        kept.sort(key=lambda t: -t["score"])
        deduped = []
        for item in kept:
            if any(iou(item["box"], other["box"]) >= 0.3 for other in deduped):
                continue
            deduped.append(item)
        deduped.sort(key=lambda t: (t["box"][1], t["box"][0]))
        return deduped
