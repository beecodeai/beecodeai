# beecodeai Logo（艺爪编程）

beecodeai / 艺爪编程 的品牌标志（正面「蜜蜂」）。本目录同时存放**设计原稿**（矢量源）与**交付稿**（各平台导出资产），并已接入 Webapp / Android / iOS。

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

- **App 图标**：白底蓝标（默认，Android 自适应背景 `#FFFFFF` 不变）；另备蓝底白标。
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
├── deliverables/               # 交付稿
│   ├── app-icon/{white,blue}/  # APP 图标 1024 / 512 / 192 / 180 / 152 / 120 / 96 / 76 / 64 / 48
│   ├── android/mipmap-*/       # ic_launcher / ic_launcher_round / ic_launcher_foreground（各密度）
│   ├── ios/AppIcon-512@2x.png  # 1024×1024
│   ├── favicon/                # 白底 / 透明，各 48 / 32 / 16
│   └── mark/                   # 透明底 PNG（蓝 / 白 / 黑），1024 / 512 / 256
└── mockups/                    # 效果预览（设计稿，非真实环境截图）
```

## 交付稿清单

| 资产 | 文件 | 规格 |
|---|---|---|
| APP 图标（白底） | `deliverables/app-icon/white/app-icon-white-*.png` | 纯白底 + `#5292E5`，mark 占画布 80%，`mode=RGB`（无 alpha） |
| APP 图标（蓝底） | `deliverables/app-icon/blue/app-icon-blue-*.png` | `#5292E5` 底 + 白标，mark 占画布 80% |
| Android legacy | `deliverables/android/mipmap-{mdpi,hdpi,xhdpi,xxhdpi,xxxhdpi}/ic_launcher{,_round}.png` | 48 / 72 / 96 / 144 / 192 |
| Android 自适应前景 | 同上目录 `ic_launcher_foreground.png` | 108dp：108 / 162 / 216 / 324 / 432；透明、居中，mark 占**可见区 72dp 的 80% ≈ 画布 53%** |
| iOS | `deliverables/ios/AppIcon-512@2x.png` | 1024×1024，纯白底、无 alpha |
| favicon | `deliverables/favicon/favicon-{white,transparent}-{48,32,16}.png` | mark 占画布 84% / 92% |
| 透明 mark | `deliverables/mark/mark-{blue,white,black}-{1024,512,256}.png` | 供 Webapp 透明底使用 |

## 效果预览（mockups）

| 文件 | 场景 |
|---|---|
| `browser-and-header.png` | 浏览器标签栏（浅 / 深）+ 网站页头 |
| `loading-screen.png` | APP 加载页（浅 / 深，透明底 mark） |
| `android-home.jpg` | Android 主屏（真实截图合成，替换「纳米 AI」位） |
| `ios-home.png` | iOS 主屏 |
| `brand-assets.png` | mark 尺寸 / 深浅底 / APP 图标 / favicon |

## 已接入位置

| 位置 | 内容 |
|---|---|
| `webapp/src/components/brand-mark.tsx` | `viewBox = 0 0 800 643` + 5 段路径，`fill=currentColor` |
| `webapp/src/index.css` | 新增 `--brand: #5292e5` 与 `--color-brand`（Tailwind `text-brand`） |
| `webapp/src/components/loading-screen.tsx` | 加载页 mark 用 `text-brand` |
| `webapp/public/favicon.svg` | 同 `source/favicon-white.svg` |
| `webapp/android/app/src/main/res/mipmap-*/` | `ic_launcher{,_round,_foreground}.png` 同名替换 |
| `webapp/ios/App/App/Assets.xcassets/AppIcon.appiconset/AppIcon-512@2x.png` | 同名替换 |

Android 自适应 `mipmap-anydpi-v26/ic_launcher{,_round}.xml` 与 `values/ic_launcher_background.xml`（`#FFFFFF`）不变。

## 待办

- 中文文字标（`艺爪编程`）的专门字型：尚未做，当前界面沿用系统字体。
