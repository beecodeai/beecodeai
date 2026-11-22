"""把 nodes 画到图片上：text 蓝框、icon 绿框、编号牌在上方。"""

from PIL import ImageDraw, ImageFont

TEXT_COLOR = (25, 105, 235)
ICON_COLOR = (0, 155, 75)
WHITE = (255, 255, 255)


def _font(size):
    try:
        return ImageFont.load_default(size=size)
    except TypeError:
        return ImageFont.load_default()


def draw(image, nodes):
    image = image.convert("RGB")
    draw = ImageDraw.Draw(image)
    size = max(16, min(40, int(image.height / 60)))
    font = _font(size)
    placed = []

    def free(rect):
        for other in placed:
            if not (
                rect[2] <= other[0]
                or rect[0] >= other[2]
                or rect[3] <= other[1]
                or rect[1] >= other[3]
            ):
                return False
        return True

    for node in nodes:
        box = node["box"]
        color = TEXT_COLOR if node["type"] == "text" else ICON_COLOR
        draw.rectangle(box, outline=color, width=2)
        label = str(node["id"])
        label_w = int(draw.textlength(label, font=font)) + 8
        label_h = size + 4
        candidates = [
            [box[0], box[1] - label_h - 2],
            [box[2] - label_w, box[1] - label_h - 2],
            [box[0], box[3] + 2],
            [box[2] - label_w, box[3] + 2],
        ]
        for step in range(1, 6):
            candidates.append([box[0], box[1] - label_h - 2 - step * (label_h + 1)])
            candidates.append([box[0], box[3] + 2 + step * (label_h + 1)])
        position = None
        for x, y in candidates:
            x = max(0, min(x, image.width - label_w))
            y = max(0, min(y, image.height - label_h))
            rect = [x, y, x + label_w, y + label_h]
            if free(rect):
                position = rect
                break
        if position is None:
            position = [box[0], box[1] + 1, box[0] + label_w, box[1] + 1 + label_h]
        placed.append(position)
        draw.rectangle(position, fill=color)
        draw.text((position[0] + 4, position[1] + 2), label, fill=WHITE, font=font)
    return image
