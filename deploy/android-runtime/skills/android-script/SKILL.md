---
name: android-script
description: 在 Android 14+ 的 App 内运行 BeanShell 脚本，直接使用 context 和公开 Android API；需要组合、循环、等待、BLE 回调，或固定 CLI 表达不了时使用。Android 10-13 不支持。
---

# 智能体能力（beanshell，Android 14+）

App 里有一个独立的 :script 进程跑 BeanShell 3.0。你写 Java 代码，可以直接用 App 的 context、import android.*、调公开 Android API。脚本使用 App 已授予的权限；Android 14+ 才有这个引擎。

## 什么时候用

- 固定 CLI 表达不了的组合：循环、条件、批量文件、按结果分支。
- 需要直接调 Android API：PackageManager、Intent、SensorManager、文件、网络、BLE 等。
- 需要在一个脚本里完成「取数 → 判断 → 下一步」。

## 什么时候不用

- 一条 vision / screen / browser 命令就能完成的动作。
- 只是读写普通文件、跑 shell 命令：用 shell。
- 需要常驻后台的服务：不要用 beanshell 跑常驻进程。
- 需要 App 内 UI / Activity：脚本没有 Activity，不能弹界面。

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
| callbacks | 方案 B 回调桥：callbacks.create(Class, tag)、callbacks.poll(ms)、callbacks.close() |

- import android.*、java.*、org.json.* 等公开类。
- 不能定义新类、不能用 lambda；匿名接口实现可以。
- 抽象类回调（ScanCallback/BluetoothGattCallback 等）不能直接 new；用 callbacks.create 生成。
- 不要调隐藏 API。
- 脚本线程不是主线程；需要 Looper 的 API 自己 Looper.prepare()。
- 文件用 new File(cwd, ...) 或绝对路径；new File("x") 不跟 cwd 走。
- 脚本创建的线程不会自动清理；结束前自己 join。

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
- 权限：蓝牙 legacy + 位置（target 28）。先用 context.checkSelfPermission(ACCESS_FINE_LOCATION) 检查；denied 时 startScan 在 Android 15/target 28 可能不抛异常，只是无结果/超时，startDiscovery 返回 false；不要假定 SecurityException。权限需要用户去系统设置授予；App 不做权限 UI。

## 权限

- 蓝牙：BLUETOOTH/BLUETOOTH_ADMIN + ACCESS_FINE_LOCATION（Android 14+ target 28 legacy）。
- 附近 Wi-Fi：ACCESS_WIFI_STATE/CHANGE_WIFI_STATE；NEARBY_WIFI_DEVICES 在 target 28 不生效，实际用位置权限。
- 安装 APK：REQUEST_INSTALL_PACKAGES，用户去系统设置开「安装未知应用」。
- 悬浮窗：SYSTEM_ALERT_WINDOW，用户去系统设置开「显示在其他应用上层」。
- 无障碍/通知读取/屏幕录制不在本任务。
- 拿不到权限时先 checkSelfPermission；denied 就提示用户去系统设置；如果 API 抛 SecurityException 再 catch。不要假定一定会抛异常，也不要把空结果当成成功。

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
| 退出 4 | Android 14 以下，或脚本引擎未就绪；等 1-2 秒重试；持续不可用请用户重启本机服务 |
| 退出 5 | 脚本超时；缩小范围或拆成多次运行；需要更长时间用 --timeout（最大 1h） |
| 退出 6 | 连不上控制面/鉴权；请用户确认本机服务在跑 |
| 脚本报错 | 看 stderr 的 message 和堆栈；常见是 lambda/新类定义/隐藏 API |
| BLE 没回调 | 检查 callbacks.create 的 Class、权限、poll 循环；回调只入队，不自动执行 |
| 权限不足 | 先 checkSelfPermission；denied 去系统设置授予；startScan 可能空结果/超时而不是异常 |
