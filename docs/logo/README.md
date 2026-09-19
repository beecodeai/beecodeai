# beecodeai Logo（艺爪编程）

beecodeai / 艺爪编程 的品牌标志（正脸圆身「机器蜂」）。本目录同时存放**设计原稿**（矢量源）与**交付稿**（各平台导出资产）。

> 本 PR 只新增设计资产，**不改动任何代码**；把 logo 接入 Webapp / Android / iOS 是后续独立实施。

## 品牌规格

| 项 | 值 |
|---|---|
| 造型 | 正脸圆身机器蜂：圆头/身 + 方形圆角眼 + 方帽触角 + 两道腹带 + 实心尾刺 + 两侧细线环翅 |
| 主色 | `#1976d2`（= Webapp `--primary`） |
| 深底 | `#1565c0` |
| 单色 | 黑 / 白（透明挖空） |
| 配色 | 只用蓝 + 白，不用渐变 |
| mark viewBox | 紧致（内容 bbox + 仅 5% 留白） |
| 几何 | 4 连通域（主体含双翅 + 腹带 ×2 + 尾刺）；左右镜像 3×3 差异块 = 0 |

### 底色与使用规则

- **App 图标**：纯白底 `#FFFFFF`，满幅、无圆角、无 alpha（圆角由系统裁）。
- **favicon**：**白底 tile**（推荐，浅色 / 深色标签栏都可见）；另备透明底版本。
- **Webapp 内 logo**：一律用**透明底 mark**（浅色主题蓝标 / 深色主题白标），不套白底或色块。

## 目录结构

```
docs/logo/
├── README.md
├── source/                     # 设计原稿（矢量源）
│   ├── logo-mark.svg           # 主 mark（currentColor，透明底）
│   ├── logo-mark-white.svg     # 白标（透明挖空）
│   ├── logo-mark-mono.svg      # 单色（透明挖空）
│   ├── favicon-white.svg       # favicon 白底 tile
│   └── favicon-transparent.svg # favicon 透明底
├── deliverables/               # 交付稿
│   ├── app-icon/{white,blue}/  # APP 图标 1024 / 512 / 192 / 180 / 152 / 120 / 96 / 76 / 64 / 48
│   ├── android/mipmap-*/       # ic_launcher / ic_launcher_round / ic_launcher_foreground（各密度）
│   ├── ios/AppIcon-512@2x.png  # 1024×1024
│   ├── favicon/                # 白底 / 透明，各 48 / 32 / 16
│   └── mark/                   # 透明底 PNG（蓝 / 白），供 Webapp 使用
└── mockups/                    # 效果预览（设计稿，非真实环境截图）
```

## 交付稿清单

| 资产 | 文件 | 规格 |
|---|---|---|
| APP 图标（白底） | `deliverables/app-icon/white/app-icon-white-*.png` | 纯白底 + `#1976d2`，mark 占 80%，`mode=RGB` |
| APP 图标（蓝底） | `deliverables/app-icon/blue/app-icon-blue-*.png` | `#1976d2` 底 + 白标 |
| Android legacy | `deliverables/android/mipmap-{mdpi,hdpi,xhdpi,xxhdpi,xxxhdpi}/ic_launcher{,_round}.png` | 48 / 72 / 96 / 144 / 192 |
| Android 自适应前景 | 同上目录 `ic_launcher_foreground.png` | 108dp：108 / 162 / 216 / 324 / 432；透明、居中，mark 占可见区（72dp）80% ≈ 画布 53% |
| iOS | `deliverables/ios/AppIcon-512@2x.png` | 1024×1024，纯白底、无 alpha |
| favicon | `deliverables/favicon/favicon-{white,transparent}-{48,32,16}.png` | mark 占 84% / 92% |
| 透明 mark | `deliverables/mark/mark-{blue,white}.png` | 供 Webapp 透明底使用 |

## 效果预览（mockups）

| 文件 | 场景 |
|---|---|
| `browser-and-header.png` | 浏览器标签栏（浅 / 深）+ 网站页头组合标 |
| `loading-screen.png` | APP 加载页（浅 / 深，透明底 mark） |
| `android-home.jpg` | Android 主屏（真实截图，替换「纳米 AI」位） |
| `ios-home.png` | iOS 主屏 |
| `brand-assets.png` | 组合标 / mark 三态 / APP 图标 / favicon |

> 以上为**设计稿预览**，用于看效果；真实环境证据（浏览器 favicon、加载页、真机图标）在后续接入实施后产出。

## 接入指引（后续实施，不在本 PR）

| 位置 | 现状 | 目标 |
|---|---|---|
| `webapp/public/favicon.svg` | 紫色模板 `#863bff` | `source/favicon-white.svg` |
| `webapp/src/components/loading-screen.tsx` | lucide `Bot` + 色块容器 | 透明底 mark（去色块） |
| `webapp/android/.../mipmap-*/ic_launcher*.png` | 默认 | `deliverables/android/mipmap-*/` 同名替换 |
| `webapp/ios/.../AppIcon.appiconset/AppIcon-512@2x.png` | 默认 | `deliverables/ios/AppIcon-512@2x.png` |

Android 自适应 `mipmap-anydpi-v26/ic_launcher{,_round}.xml` 与 `values/ic_launcher_background.xml`（`#FFFFFF`）无需改动。

## 待办

- 中文文字标（`艺爪编程`）的专门字型：当前 mockup 中为系统字体占位，尚未做专门字型。
