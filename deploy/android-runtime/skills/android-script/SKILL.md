---
name: android-script
description: 在 Android 14+ 的 App 内运行 BeanShell 脚本，直接使用 context 和公开 Android API；需要组合、循环、等待、BLE 回调、无障碍 AIDL 原语、剪贴板、安装 APK、运行时权限，或固定 CLI 表达不了时使用。Android 10-13 不支持。
---

# 智能体能力（beanshell，Android 14+）

App 里有一个独立的 :script 进程跑 BeanShell 3.0。你写 Java 代码，可以直接用 App 的 context、import android.*、调公开 Android API。脚本使用 App 已授予的权限；Android 14+ 才有这个引擎。

## 什么时候用

- 固定 CLI 表达不了的组合：循环、条件、批量文件、按结果分支。
- 需要直接调 Android API：PackageManager、Intent、SensorManager、文件、网络、BLE 等。
- 需要在一个脚本里完成「取数 → 判断 → 下一步」。
- 需要操作物理屏（点按、滑动、输入、返回/主页）、申请权限、剪贴板或安装 APK：直接调 Android API/accessibility。

## 什么时候不用

- 一条 vision / screen / browser 命令就能完成的读屏、虚拟屏或浏览器动作。
- 只是读写普通文件、跑 shell 命令：用 shell。
- 需要常驻后台的服务：不要用 beanshell 跑常驻进程。
- 需要 App 自定义 UI / Activity：脚本没有 Activity，不能显示自定义界面；运行时权限用 `activity.startForResult(PermissionActivity)`（见下），系统权限框需要 App 前台。

## 命令

~~~text
beanshell run <codefile> [--timeout 3m] [--json]
~~~

- 只支持 codefile；不支持 stdin。
- --timeout 默认 3m，最大 1h；超过 1h 是用法错误。
- codefile 最大 1MB；超过拒绝。
- 没有 --status/--stop。
- 多个 beanshell run 可以同时跑；每个请求一个 Interpreter，结果互不影响；共享 :script，System.exit/OOM 会一起失败。

退出码：

~~~text
0 成功
1 用法错误
2 脚本报错
4 脚本引擎不可用 / Android 14 以下
5 超时
6 连不上控制面或鉴权失败
~~~

Android 10-13 会退出 4，提示需要 Android 14 及以上；不要在低版本上反复试。

## 脚本环境

| 对象 | 说明 |
|---|---|
| context | App 的 Application Context；getSystemService、getPackageName、getFilesDir 等 |
| cwd | 你运行 beanshell 时所在的工作目录（CLI process.cwd()） |
| Thread.sleep(ms) | 休眠 |
| print(...) | 写到 stdout |
| callbacks | 队列回调桥：callbacks.create(Class, tag)、callbacks.poll(ms)、callbacks.close()；需要构造参数/方法筛选时用 ProxyBuilder（见下） |
| accessibility | AIDL 代理，直接是 Android 原语：getServiceInfo()/getWindows()/getRootInActiveWindow()/getParent(node)/getChild(node,i)/refresh(node)/findAccessibilityNodeInfosByText(root,text)/findAccessibilityNodeInfosByViewId(root,viewId)/getRootInWindow(window)/getChildWindow(window,i)/getParentWindow(window)/performAction(node,action,Bundle)/performGlobalAction(action)/dispatchGesture(GestureDescription)/takeScreenshot() |
| activity | ActivityBridge：startForResult(Intent, timeoutMs) → Bundle；宿主 ResultReceiver 回调，用于权限/剪贴板读 |

- import android.*、java.*、org.json.* 等公开类。
- 不能定义新类、不能用 lambda；匿名接口实现可以。
- 抽象类回调（ScanCallback/BluetoothGattCallback 等）不能直接 new；用 callbacks.create 生成，需要构造参数/方法筛选时用 ProxyBuilder（见下）。
- 不要调隐藏 API。
- 脚本线程不是主线程；需要 Looper 的 API 自己 Looper.prepare()。
- 文件用 new File(cwd, ...) 或绝对路径；new File("x") 不跟 cwd 走。
- 脚本创建的线程不会自动清理；结束前自己 join。

## 无障碍（AIDL 透传）

`accessibility` 是 `IAccessibilityBridge` 的 Binder 代理，方法就是 Android 原语：

- `getServiceInfo()` → `AccessibilityServiceInfo`；`getWindows()` → `List<AccessibilityWindowInfo>`。
- `getRootInActiveWindow()`/`getParent(node)`/`getChild(node,i)`/`refresh(node)` → `AccessibilityNodeInfo`/boolean；`find...ByText`/`find...ByViewId` → `List<AccessibilityNodeInfo>`。
- `getRootInWindow(window)` → 节点；`getChildWindow(window,i)`/`getParentWindow(window)` → 子/父窗口（`AccessibilityWindowInfo`，不是节点）。
- `findAccessibilityNodeInfosByText(root,text)`；`performAction(node, action, Bundle)`；`performGlobalAction(action)`；`dispatchGesture(GestureDescription)`；`takeScreenshot()` → PNG byte[]。

~~~java
import android.view.accessibility.AccessibilityNodeInfo;
import android.accessibilityservice.AccessibilityService;
import android.accessibilityservice.GestureDescription;
import android.graphics.Path;
import android.graphics.Rect;
import android.os.Bundle;

info = accessibility.getServiceInfo();
root = accessibility.getRootInActiveWindow();
nodes = accessibility.findAccessibilityNodeInfosByText(root, "设置");
node = nodes.get(0);
rect = new Rect();
node.getBoundsInScreen(rect);
print(node.getText() + " " + rect);

args = new Bundle();
args.putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, "蓝牙");
print(accessibility.performAction(node, AccessibilityNodeInfo.ACTION_SET_TEXT, args));
print(accessibility.performAction(node, AccessibilityNodeInfo.ACTION_CLICK, null));
print(accessibility.performGlobalAction(AccessibilityService.GLOBAL_ACTION_BACK));

path = new Path();
path.moveTo(585, 1167);
gesture = new GestureDescription.Builder()
    .addStroke(new GestureDescription.StrokeDescription(path, 0, 100))
    .build();
print(accessibility.dispatchGesture(gesture));
~~~

- 脚本自己找节点/构造手势/判断 `isClickable()`；没有 `tap/click/setText` 之类方法。
- 遍历和动作必须走 `accessibility`：`accessibility.getChild(node,i)`/`getParent(node)`/`performAction(...)`/`refresh(node)`。节点对象在 :script 里只有本地字段，直接 `node.getChild(i)` 返回 null、`node.performAction(...)` 返回 false（实测）；`getText()`/`isClickable()`/`getBoundsInScreen()` 这类读字段可以直接调。
- 用 `getRootInActiveWindow` 拿不到内容时（输入法/系统弹层压在上面），用 `getWindows()` 按包名挑目标窗口的 `getRootInWindow(window)`。
- `performAction` 返回 Android boolean；false 就是系统没接受，不抛自定义错误码。`dispatchGesture` 异步，睡一下再重新读节点确认。
- `takeScreenshot` 返回 PNG 字节；黑图/安全窗口/息屏是系统限制。

## 权限

- `context.checkSelfPermission(name)`、`Settings.canDrawOverlays(context)`、`context.getPackageManager().canRequestPackageInstalls()` 直接调。
- 特殊设置直接 `startActivity(new Intent(Settings.ACTION_...))`；不包 `open()`。
- 运行时权限用宿主 `activity.startForResult`，没有结果文件/轮询：

~~~java
import android.content.*;

clazz = context.getClassLoader().loadClass("com.beecodeai.app.server.PermissionActivity");
i = new Intent(context, clazz);
i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
i.putExtra("permissions", new String[]{"android.permission.POST_NOTIFICATIONS"});
r = activity.startForResult(i, 60000);
print(r);   // {state, granted:[], denied:[]}
~~~

- `foreground-required` = 3s 内没有 `STARTED`（App 后台/BAL）；`timeout` = 用户没处理；不循环弹。

## 剪贴板

~~~java
import android.content.*;

cm = (ClipboardManager) context.getSystemService(Context.CLIPBOARD_SERVICE);
cm.setPrimaryClip(ClipData.newPlainText("", "要粘贴的文字"));
~~~

- 写直接；系统显示提示/预览，不要写密码等敏感内容。
- 读需要前台焦点，用 `activity.startForResult`：

~~~java
clazz = context.getClassLoader().loadClass("com.beecodeai.app.server.ClipboardActivity");
i = new Intent(context, clazz);
i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
r = activity.startForResult(i, 10000);
print(r.getString("text"));   // 或 state=foreground-required/timeout/focus
~~~

- `ClipboardActivity` 在焦点后 `send(RESULT)`；后台没有 `STARTED`，返回 `foreground-required`；没有结果文件。
- 和 `accessibility.performAction(ACTION_SET_TEXT)` 分工：能定位输入框直接 setText；跨 App/输入框不接受时用剪贴板。

## 安装 APK

~~~java
import android.content.*;
import android.provider.Settings;
import android.net.Uri;
import java.io.File;
import java.nio.file.Files;

apk = new File("/sdcard/Download/app.apk");
pm = context.getPackageManager();
if (!pm.canRequestPackageInstalls()) {
    s = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
        Uri.parse("package:" + context.getPackageName()));
    s.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
    context.startActivity(s);
} else {
    cache = new File(context.getCacheDir(), "install.apk");
    Files.copy(apk.toPath(), cache.toPath(), java.nio.file.StandardCopyOption.REPLACE_EXISTING);
    uri = androidx.core.content.FileProvider.getUriForFile(
        context, context.getPackageName() + ".fileprovider", cache);
    i = new Intent(Intent.ACTION_VIEW);
    i.setDataAndType(uri, "application/vnd.android.package-archive");
    i.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
    context.startActivity(i);
}
~~~

- 系统安装器要用户确认；`ACTION_VIEW` 不行再 `ACTION_INSTALL_PACKAGE`；装没装用 `pm.getPackageInfo`/`pm list packages`。
- App 后台 startActivity 被 BAL 拦截；切前台再试，不静默安装。

## BLE / 抽象类回调（方案 B）

~~~java
scanner = context.getSystemService(android.content.Context.BLUETOOTH_SERVICE).getAdapter().getBluetoothLeScanner();
cb = (android.bluetooth.le.ScanCallback) callbacks.create(Class.forName("android.bluetooth.le.ScanCallback"), "scan");
scanner.startScan(null, null, cb);

for (int i = 0; i < 20; i++) {
    e = callbacks.poll(1000);
    if (e == null) continue;
    print(e.tag + "." + e.method + " " + e.args);
    if (e.method.equals("onScanResult")) break;
}
scanner.stopScan((android.bluetooth.le.ScanCallback) cb);
callbacks.close();
~~~

- create 生成抽象类的子类；回调只入队，不会在 BLE 线程调 Interpreter。
- 脚本线程 poll；不要在回调线程直接跑脚本。
- GATT 同理：class 用 android.bluetooth.BluetoothGattCallback；连接后 poll onConnectionStateChange/onCharacteristicChanged。
- 权限：蓝牙 legacy + 位置（target 28）。先用 context.checkSelfPermission(ACCESS_FINE_LOCATION) 检查；denied 时用 `activity.startForResult(PermissionActivity)`/系统设置处理；startScan 在 Android 15/target 28 可能不抛异常，只是无结果/超时，startDiscovery 返回 false；不要假定 SecurityException。App 不做权限 UI。

## 需要构造参数 / 方法筛选：直接用 ProxyBuilder

`callbacks` 只服务「无参构造 + 回调入队 + 脚本线程 poll」。需要构造参数、只拦某些方法、拿真实返回值时，直接用 APK 里的 DexMaker（2.28.6）：

~~~java
import com.android.dx.stock.ProxyBuilder;
import java.lang.reflect.InvocationHandler;
import java.lang.reflect.Method;

h = new InvocationHandler() {
    public Object invoke(Object proxy, Method method, Object[] args) { return null; }
};
onReceive = android.os.ResultReceiver.class.getDeclaredMethod("onReceiveResult", int.class, android.os.Bundle.class);
rr = (android.os.ResultReceiver) ProxyBuilder.forClass(android.os.ResultReceiver.class)
    .handler(h)
    .onlyMethods(new Method[]{onReceive})
    .constructorArgTypes(new Class[]{android.os.Handler.class})
    .constructorArgValues(new Object[]{new android.os.Handler(android.os.Looper.getMainLooper())})
    .dexCache(context.getCodeCacheDir())
    .build();
print(rr.getClass().getName());
~~~

- **线程**：handler 在调用方线程同步执行；BLE 这类异步回调在 Binder 线程。handler 里只入队，不 print、不跑脚本逻辑、不碰共享变量，回到脚本线程再处理。
- **构造器先确认再 build**：`callbacks.create` 生成前会校验无参构造；raw 没有这层保护——参数写错会先生成类再报错，类就留在常驻的 :script 里。
- **形状缓存**：同一个类在进程内第一次生成的形状为准。`onlyMethods`/`callSuper` 要用没代理过的类；一次失败会污染到进程重启。
- **返回值**：handler 必须按方法声明的类型返回（`int` 方法返回非 Integer 会 ClassCastException）。不要 `print("x=" + proxy)`，那会走 handler 的 `toString`。
- **并发**：多个 `beanshell run` 不要同时对同一个类 raw 生成；并发场景用 `callbacks`（有静态锁）。
- **接口**：不要用 ProxyBuilder，直接匿名实现（走 java.lang.reflect.Proxy）。
- **能做**：抽象类子类、指定构造参数、只拦部分方法、`callSuper` 回父实现。
- **不能做**：final 类/方法（VerifyError）、private 构造（IllegalAccessError）、接口、生成的 Parcelable 跨进程（对端按类名找不到这个类）、隐藏类（实测到的都是 final 或没有 public 构造）。

## 例子

~~~java
import android.os.Build;
import java.io.File;

print("model=" + Build.MODEL);
print("pkg=" + context.getPackageName());

File dir = new File(cwd);
print("cwd=" + dir.getAbsolutePath());

for (int i = 0; i < 3; i++) {
    print("tick " + i);
    Thread.sleep(500);
}
~~~

## 文件与输出

- print 和 System.out 会返回给 beanshell；输出过大导致引擎退出时，引擎自动重启，下一次不受影响。
- 不要把密钥、令牌打印到输出里。
- 需要长期保存的产物写到 cwd 下的文件。

## 排错

| 现象 | 处理 |
|---|---|
| accessibility == null | AIDL 未绑定/服务没起来：重试；确认 :supervisor 在跑 |
| performAction 返回 false | 节点不支持/过期/参数不对：重新 getRootInActiveWindow 找节点，检查 action 和 Bundle |
| dispatchGesture 返回 false | 另一路手势/系统拒绝：等或重新读屏 |
| takeScreenshot 返回 null/黑图 | 安全窗口/息屏/系统限制 |
| activity.startForResult 返回 foreground-required/timeout | App 不在前台/用户没处理：先切前台，别循环 |
| clipboard startForResult 返回 foreground-required/timeout/focus | 先打开 App，等焦点；后台必然失败 |
| 安装 startActivity 没反应 | App 后台/BAL：切前台；未开未知来源先跳设置 |