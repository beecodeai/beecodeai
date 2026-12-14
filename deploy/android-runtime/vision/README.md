# vision

手机运行时里的"读屏幕"命令，三条命令互相独立：

    vision screenshot [--physical] [--out <path>]   # 截屏成 PNG（默认 ./tmp/screen.png）
    vision tree [--physical]                        # 元素树 JSON（ADB/vtree 或无障碍）
    vision ocr --image <path> [--annotate <out.png>] # 图片里的文字 + 图标候选

默认取当前任务持有的虚拟屏幕（第二块屏幕）；没有虚拟屏时读物理屏；有虚拟屏但被别的任务占用时报「屏幕已被 … 占用」，不静默读物理屏；加 `--physical` 直接读物理屏。
`vision screenshot/tree --physical` 在 ADB 不可用或失败时，改用 App 的本机无障碍服务；`source` 说明实际路径：`adb`（物理屏经 ADB）、`accessibility`（物理屏经无障碍）、`virtual`（虚拟屏）。

元素树按 displayId 取（vtree.jar）：虚拟屏用控制面返回的 id，物理屏是 display 0；Android 12 及以下产品不建虚拟屏，物理屏仍走 uiautomator dump。`source` 同时出现在 screenshot 和 tree 的输出里。
stdout 只输出一行紧凑 JSON；诊断信息走 stderr。

## 退出码

| 码 | 含义 |
| --- | --- |
| 0 | 成功（空结果也是 0） |
| 2 | 参数错误 / 屏幕被其他任务占用 |
| 3 | 环境错误（adb/截屏/模型/锁屏） |
| 4 | 输入错误（图片打不开） |

## ocr 输出

    {"width":1080,"height":496,"nodes":[
      {"id":1,"type":"text","text":"@成员","box":[56,74,214,111],"score":1.0},
      {"id":2,"type":"icon","box":[75,77,108,109]}
    ]}

- text 节点：OCR 识别出的文字、框、置信度；
- icon 节点：纯几何候选，没有文字和语义；
- 编号按阅读顺序（先分行，再从左到右）；
- `--annotate` 时额外写一张带框和编号的 PNG，并在 JSON 里给出 `annotated` 路径。

## 依赖与资产

- 运行时：Termux Python 3.14 + python-numpy 2.5.5 + python-onnxruntime 1.32.0 + python-pillow 13.0.0，及全部传递依赖；文件清单（含这两个模型）在 packages.lock.json，构建时逐文件校验大小与 sha256；
- 模型：PP-OCRv6 det/rec（Apache-2.0），构建时从资产目录 `vision/` 复制到
  `usr/share/vision/models/{det,rec}.onnx`，大小与 sha256 由清单里 `vision/` 那两个条目校验；
- 许可文本：`usr/share/licenses/ppocr/LICENSE`。

## 本地开发

    VISION_MODELS_DIR=<含 det.onnx / rec.onnx 的目录> python3 deploy/android-runtime/vision/main.py ocr --image shot.png

单元测试不依赖模型：

    python3 -m unittest discover -s deploy/android-runtime/vision/tests -v
