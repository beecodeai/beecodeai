"""vision: 手机端读屏幕的三条独立命令（screenshot / tree / ocr）。

stdout 只输出一行紧凑 JSON；诊断信息走 stderr；退出码见 README。
"""

import argparse
import json
import os
import sys

import numpy as np

from PIL import Image

import annotate
import icons
import ocr
import screenshot
import tree
from geometry import row_groups

EXIT_OK = 0
EXIT_USAGE = 2
EXIT_ENV = 3
EXIT_INPUT = 4


def _json(payload):
    print(json.dumps(payload, ensure_ascii=False, separators=(",", ":")))


def _fail(code, message):
    sys.stderr.write(message + "\n")
    return code


def _models_dir():
    if os.environ.get("VISION_MODELS_DIR"):
        return os.environ["VISION_MODELS_DIR"]
    prefix = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
    return os.path.join(prefix, "share", "vision", "models")


def command_screenshot(args):
    out_path = args.out or os.path.join(".", "tmp", "screen.png")
    try:
        path, width, height = screenshot.capture(out_path)
    except Exception as error:  # noqa: BLE001
        return _fail(EXIT_ENV, str(error))
    _json({"path": path, "width": width, "height": height, "bytes": os.path.getsize(path)})
    return EXIT_OK


def command_tree(_args):
    try:
        nodes = tree.dump()
    except PermissionError as error:
        return _fail(EXIT_ENV, str(error))
    except Exception as error:  # noqa: BLE001
        return _fail(EXIT_ENV, str(error))
    _json({"nodes": nodes})
    return EXIT_OK


def command_ocr(args):
    try:
        image = Image.open(args.image).convert("RGB")
    except Exception as error:  # noqa: BLE001
        return _fail(EXIT_INPUT, "图片打不开: %s" % error)

    try:
        engine = ocr.OcrEngine(_models_dir())
    except Exception as error:  # noqa: BLE001
        return _fail(EXIT_ENV, "模型加载失败: %s" % error)

    texts = engine.recognize(image)
    gray = np.asarray(image.convert("L"))
    icons_found = icons.detect(gray)
    icons_found = icons.drop_icons_inside_text(icons_found, texts)
    texts = icons.drop_false_texts(texts, icons_found)

    nodes = [{"type": "text", "text": t["text"], "box": t["box"], "score": t["score"]} for t in texts]
    nodes.extend({"type": "icon", "box": box} for box in icons_found)
    ordered = row_groups(nodes)
    for index, node in enumerate(ordered, 1):
        node["id"] = index
    ordered = [{"id": n["id"], "type": n["type"], "box": n["box"], **({"text": n["text"], "score": n["score"]} if n["type"] == "text" else {})} for n in ordered]

    payload = {"width": image.width, "height": image.height, "nodes": ordered}
    if args.annotate:
        try:
            directory = os.path.dirname(os.path.abspath(args.annotate))
            if directory:
                os.makedirs(directory, exist_ok=True)
            annotate.draw(image, ordered).save(args.annotate, "PNG")
            payload["annotated"] = args.annotate
        except Exception as error:  # noqa: BLE001
            return _fail(EXIT_ENV, "标注图写入失败: %s" % error)
    _json(payload)
    return EXIT_OK


def build_parser():
    parser = argparse.ArgumentParser(prog="vision", description="手机端读屏幕：screenshot / tree / ocr")
    sub = parser.add_subparsers(dest="command", required=True)

    shot = sub.add_parser("screenshot", help="截屏并保存 PNG")
    shot.add_argument("--out", help="输出路径，默认 ./tmp/screen.png")
    shot.set_defaults(func=command_screenshot)

    tree_parser = sub.add_parser("tree", help="元素树 JSON")
    tree_parser.set_defaults(func=command_tree)

    ocr_parser = sub.add_parser("ocr", help="图片里的文字与图标候选")
    ocr_parser.add_argument("--image", required=True, help="输入图片路径")
    ocr_parser.add_argument("--annotate", help="输出带框和编号的标注图")
    ocr_parser.set_defaults(func=command_ocr)
    return parser


def main(argv=None):
    parser = build_parser()
    args = parser.parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
