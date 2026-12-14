# beecodeai Logo（艺爪编程）

beecodeai / 艺爪编程 的品牌标志（正面「蜜蜂」）。本目录以**设计原稿**（矢量源）为准；各平台所需的位图从原稿导出后直接放入对应工程目录，不在此重复保存（例外：`png/` 保留 1024 / 256 两份对外取用的 logo）。品牌资产已接入 Webapp / Android / iOS / Windows 桌面 / macOS 桌面。

## 品牌规格

| 项 | 值 |
|---|---|
| 造型 | 正面蜜蜂：圆头身 + 两对叶形翅 + 两道腹带 + 触角 + 尖尾刺；眼睛为白眼球（挖空）+ 同色圆瞳 + 高光缺口；翅与身体之间为等宽负形缝 |
| 主色 | `#5292E5`（Webapp `--brand` token；取样自晴空照片的中段蓝） |
| 深底 | `#FFFFFF`（单色反相，同一形状） |
| 单色 | 黑 `#111111` / 白（透明挖空） |
| 配色 | 只用品牌蓝 + 白，不用渐变 |
| mark viewBox | `0 0 800 643`（紧致，内容即 bbox） |
| 几何 | 连通域 5（主体含腹带挖空 + 双翅 + 双瞳）；孔洞 4（双腹带 + 双眼白）；左右镜像逐像素差异 = 0 |

> 主色 `--brand` 只用于品牌标 / favicon / APP 图标，**不等于** UI 语义色 `--primary`（仍为 `#1976d2`）。

### 底色与使用规则

- **App 图标**：白底蓝标（默认，Android 自适应背景 `#FFFFFF` 不变）；另备蓝底白标。移动端源图保持直角，由 iOS / Android 系统遮罩裁切；Windows 桌面 ICO / PNG 额外烘 2px@48 等比圆角（16→0.67、48→2、256→10.67、512→21.33；角外 alpha 0）。
- **favicon**：**白底 tile**（浅色 / 深色标签栏都可见）；另备透明底。
- **Webapp 内 logo**：透明底 mark，用 `text-brand` 着色（浅色主题蓝标 / 深色主题白标）。

## 目录结构

```
docs/logo/
├── README.md
├── source/                     # 设计原稿（矢量源）
│   ├── logo-mark.svg           # 主 mark（currentColor，透明底，单形状）
│   ├── logo-mark-white.svg     # 白标（透明挖空）
│   ├── logo-mark-mono.svg      # 单色黑
│   ├── favicon-white.svg       # favicon 白底 tile
│   └── favicon-transparent.svg # favicon 透明底
├── png/                        # 对外取用的 logo 位图（1024 / 256）
└── mockups/                    # 效果预览（设计稿，非真实环境截图）
```

## 各平台资产

各平台所需的位图（APP 图标、Android mipmap、iOS AppIcon、favicon、透明 mark PNG）从 `source/` 的 SVG 导出后直接写入对应工程目录，仓库不保存重复的交付稿。导出规格：

| 资产 | 规格 |
|---|---|
| APP 图标（白底 / 蓝底） | 纯白底 + `#5292E5` 或 `#5292E5` 底 + 白标；mark 占画布 80%，`mode=RGB`（无 alpha）；1024 / 512 / 192 / 180 / 152 / 120 / 96 / 76 / 64 / 48 |
| Android legacy | `ic_launcher{,_round}.png` 48 / 72 / 96 / 144 / 192 |
| Android 自适应前景 | `ic_launcher_foreground.png` 108dp：108 / 162 / 216 / 324 / 432；透明、居中，mark 占可见区 72dp 的 80% ≈ 画布 53% |
| iOS | `AppIcon-512@2x.png` 1024×1024，纯白底、无 alpha |
| Windows 桌面 | `icon.ico` 帧顺序 **32 在前**，其后 16 / 20 / 24 / 40 / 48 / 64 / 128 / 256（256 为 PNG 帧，其余 BMP）；`icon.png` 512×512，纯白底、RGBA、2px@48 等比圆角。<br>**窗口（标题栏）小图标 = ICO 第一帧**：Tauri 2.11 的 codegen 只取 `entries[0]` 当 `default_window_icon`，再由 tao 设成 ICON_SMALL，所以第一帧必须是 32×32（100% 缩到 16、125% 到 20、150% 到 24、200% 正好 32，全部缩小或等大）。<br>**小尺寸硬化**：16 / 20 / 24 / 32 帧做二值化（墨够的地方上品牌蓝、其余归白），去掉 1px 以下细节（眼睛高光、触角末端圆点、腹带抗锯齿），保证 16px 下仍能辨形；40 及以上按 512 等比缩放保留圆角与抗锯齿。默认 mark 占画布 80%。 |
| macOS 桌面 | `icon.icns`：1024 画布，824×824 圆角方块（圆角 185），四边留 100；白底 + 品牌蓝 mark，mark 占方块 80%，带轻投影；16 / 32 / 64 / 128 / 256 / 512 / 1024 十个 rep。<br>`tray-template.png`：36×36 单色模板（对应 18pt@2x），黑色形状 + 透明底，Tauri 设 `icon_as_template`，深浅菜单栏自动反色。 |
| favicon | `favicon-{white,transparent}-{48,32,16}.png`，mark 占画布 84% / 92% |
| 透明 mark | `mark-{blue,white,black}-{1024,512,256}.png`，供 Webapp 透明底使用 |
| logo PNG（头像 / 通用） | `png/logo-{1024,256}.png`：纯白底 `#FFFFFF`、直角（圆角交给平台遮罩，源图不烘圆角），品牌蓝 mark 占画布 76% 宽（左右留白各 12%）；按目标尺寸从 `source/favicon-white.svg` 的 mark 直接栅格化，不要缩放旧图 |

## 效果预览（mockups）

| 文件 | 场景 |
|---|---|
| `loading-screen.png` | APP 加载页（浅 / 深，透明底 mark） |
| `ios-home.png` | iOS 主屏 |
| `brand-assets.png` | mark 尺寸 / 深浅底 / APP 图标 / favicon |

## 已接入位置

| 位置 | 内容 |
|---|---|
| `webapp/src/components/brand-mark.tsx` | `viewBox = 0 0 800 643` + 5 段路径，`fill=currentColor` |
| `webapp/src/index.css` | 新增 `--brand-rgb: 82 146 229` 与 `--brand`（Tailwind `text-brand`） |
| `webapp/src/components/loading-screen.tsx` | 加载页 mark 用 `text-brand` |
| `webapp/public/favicon.svg` | 同 `source/favicon-white.svg` |
| `webapp/android/app/src/main/res/mipmap-*/` | `ic_launcher{,_round,_foreground}.png` 同名替换 |
| `webapp/ios/App/App/Assets.xcassets/AppIcon.appiconset/AppIcon-512@2x.png` | 同名替换 |
| `daemon/desktop/src-tauri/icons/{icon.ico,icon.png}` | Windows 桌面 exe / 窗口 / 任务栏 / 托盘 / Setup / 快捷方式图标（窗口小图标取 ICO 第一帧 = 32px） |
| `daemon/desktop/src-tauri/icons/{icon.icns,tray-template.png}` | macOS 桌面 App 图标（Dock / 关于面板 / 访达）与菜单栏模板图标（18pt） |

Android 自适应 `mipmap-anydpi-v26/ic_launcher{,_round}.xml` 与 `values/ic_launcher_background.xml`（`#FFFFFF`）不变。Windows 桌面图标额外烘 2px@48 等比圆角；macOS 桌面图标烘 824 圆角方块与轻投影；移动端 iOS / Android 源图保持直角，由系统遮罩裁切，不在源图里烘圆角。

## 待办

- 中文文字标（`艺爪编程`）的专门字型：尚未做，当前界面沿用系统字体。
