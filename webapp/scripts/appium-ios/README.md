# iOS Appium WebView 验收

该脚本通过 Appium/XCUITest 和 Apple Web Inspector 附着已安装的 Capacitor iOS App，完成 Login、Home、Profile、Keychain 重启恢复与 logout 删除验收。Playwright 的 CDP 和 Android WebView API 只支持 Chromium/Android，不能直接附着 App 内的 WKWebView；Playwright 自带的桌面 WebKit 也不能替代本流程。

## 前置条件

- macOS、Xcode 和已启动的 iOS Simulator。
- App 已从待验收远程 SHA 构建并安装。脚本只使用 `bundleId` 附着，不接受 App 路径，也不会构建或安装目标 App。
- `--bundle-id` 随构建的 `--deployment <代号>` 生成（`com.beecodeai.app.<代号>`，prod 即 `com.beecodeai.app.prod`），必须与安装的 App 一致。
- WKWebView 必须可检查。Capacitor Debug Simulator build 默认满足；非 Debug build 需由产品构建明确启用 `ios.webContentsDebuggingEnabled` 后再使用。
- Node.js 24 与 npm。脚本在系统临时目录安装并固定使用 Appium 3.7.0、XCUITest driver 12.10.0、WebdriverIO 9.31.5，不修改全局 Appium 配置。
- email 和 password 分别放在独立普通文件中，权限必须为 `0600`。不得使用 shell 参数、环境变量或剪贴板传值。

## 运行

```bash
npm run acceptance:ios -- \
  --udid '<Simulator UDID>' \
  --bundle-id 'com.beecodeai.app.<代号>' \
  --server-url 'http://127.0.0.1:18080' \
  --email-file '<0600 email 文件>' \
  --password-file '<0600 password 文件>' \
  --output-dir '<截图与结果目录>' \
  --appium-port '<本机空闲端口>' \
  --delete-inputs
```

脚本会先记录 Simulator 中目标 App 主 executable 的 SHA-256，并在每个阶段复核该值不变。每个短生命周期 WebDriver Session 最多等待 10 秒取得 `WEBVIEW_*`；超时立即失败。email/password 逐字段从文件读入内存，再经 stdin 交给独立 client。password 只比较页面中的长度，不从页面读回、打印或写入正文。Appium 与 client 固定使用 error 日志级别，不输出请求正文。

完整顺序为：连接 Server（如当前仍在 Connect 页）→ 确认空 Login → 登录 → terminate/launch 后恢复 Home → 普通点击底部“我的”并确认可见 Profile 控件 → logout → 再次 terminate/launch 后保持 Login。Login/Home/Profile 使用 `simctl io screenshot` 生成原生 PNG，三份文件必须可读且 SHA-256 两两不同；哈希检查不能替代交付前逐张打开核对。

成功或失败都会按实际输入值扫描本轮 Appium/client/WDA 与 CoreSimulator 日志，报告只包含命中数量。任何失败都停止业务步骤并先完成扫描：尚未提交登录时 terminate 目标 App，避免输入字段继续可见；已提交登录或已认证时先尝试从可见 Profile logout/remove，再 terminate。若无法证明 Session 已删除，运行明确失败并保留输入文件，须擦除专用 Simulator 或由授权人员完成收口后才能重试。随后脚本卸载独立 WebDriverAgent runner，并删除 Appium、WDA DerivedData 与日志临时目录。

成功结果只在 Appium/WDA 与临时目录全部清理成功后原子发布；cleanup 失败不会留下成功结果，也不会删除输入。`--delete-inputs` 仅在业务与 cleanup 全部成功后删除两份输入文件，然后发布结果。

## 测试

```bash
npm run test:appium-ios
```

测试使用非秘密 canary，覆盖参数解析、0600 权限、bundleId-only capabilities、秘密只走 stdin、WEBVIEW 有界等待和清理顺序。真实验收仍需在最终远程 SHA 构建的已安装 App 上执行，并在前后核对 executable hash、截图和零命中扫描。
