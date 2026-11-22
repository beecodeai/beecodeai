import os
import sys
import unittest

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from geometry import ccl, iou, merge_boxes, row_groups  # noqa: E402
import icons  # noqa: E402


class GeometryTest(unittest.TestCase):
    def test_ccl_splits_two_blocks(self):
        mask = np.zeros((20, 30), dtype=bool)
        mask[2:8, 2:10] = True
        mask[12:18, 18:28] = True
        boxes = ccl(mask)
        self.assertEqual(len(boxes), 2)
        self.assertEqual(sorted(boxes), [[2, 2, 10, 8], [18, 12, 28, 18]])

    def test_merge_boxes(self):
        merged = merge_boxes([[0, 0, 10, 10], [14, 0, 20, 10]], gap=10)
        self.assertEqual(merged, [[0, 0, 20, 10]])

    def test_iou(self):
        self.assertAlmostEqual(iou([0, 0, 10, 10], [0, 0, 10, 10]), 1.0)
        self.assertAlmostEqual(iou([0, 0, 10, 10], [5, 0, 15, 10]), 1 / 3)

    def test_row_group_reads_top_to_bottom(self):
        nodes = [
            {"box": [100, 50, 200, 80], "id": 2},
            {"box": [10, 50, 90, 80], "id": 1},
            {"box": [10, 200, 90, 230], "id": 3},
        ]
        ordered = row_groups(nodes)
        self.assertEqual([n["id"] for n in ordered], [1, 2, 3])


class IconsTest(unittest.TestCase):
    def test_detect_square(self):
        gray = np.full((200, 200), 255, dtype=np.uint8)
        gray[60:120, 60:120] = 40
        boxes = icons.detect(gray)
        self.assertEqual(len(boxes), 1)
        self.assertEqual(boxes[0], [60, 60, 120, 120])

    def test_drop_single_char_over_icon(self):
        texts = [
            {"text": "0", "box": [188, 358, 244, 413], "score": 0.89},
        ]
        boxes = [[194, 363, 239, 411]]
        kept = icons.drop_false_texts(texts, boxes)
        self.assertEqual(kept, [])

    def test_keep_high_score_char(self):
        texts = [{"text": "1", "box": [52, 87, 84, 131], "score": 1.0}]
        boxes = [[60, 94, 79, 125]]
        self.assertEqual(len(icons.drop_false_texts(texts, boxes)), 1)

    def test_keep_low_score_char_with_neighbor(self):
        texts = [
            {"text": "1", "box": [40, 70, 90, 120], "score": 0.84},
            {"text": "待办事项", "box": [100, 80, 260, 115], "score": 0.98},
        ]
        boxes = [[45, 72, 88, 118]]
        self.assertEqual(len(icons.drop_false_texts(texts, boxes)), 2)


if __name__ == "__main__":
    unittest.main()
