package com.beecodeai.app.server;

import android.content.Context;
import android.content.res.AssetManager;
import android.util.Log;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.stream.Stream;

/** Copies the bundled server runtime from APK assets to the app private directory. */
public final class RuntimeInstaller {
    private static final String TAG = "BeeServerRuntime";
    private static final String ASSET_ROOT = "runtime";

    private RuntimeInstaller() {}

    public static File runtimeDir(Context context) {
        return new File(context.getFilesDir(), "runtime");
    }

    public static synchronized File ensureInstalled(Context context) throws IOException {
        File root = runtimeDir(context);
        File marker = new File(root, ".installed");
        File node = new File(root, "usr/bin/node");
        if (marker.isFile() && node.isFile()) {
            String installed = new String(Files.readAllBytes(marker.toPath()), StandardCharsets.UTF_8).trim();
            if (installed.equals(com.beecodeai.app.BuildConfig.RUNTIME_BUILD_ID)) return root;
        }

        // 上一次安装中断会留下 runtime.tmp / runtime，必须先移走再装，否则删除残留失败时永远无法重试。
        File tmp = new File(context.getFilesDir(), "runtime.tmp");
        moveAside(context, tmp, "runtime.tmp");
        if (!tmp.mkdirs()) throw new IOException("cannot create " + tmp);

        AssetManager assets = context.getAssets();
        BufferedReader reader = new BufferedReader(
                new InputStreamReader(assets.open(ASSET_ROOT + "/manifest.txt"), StandardCharsets.UTF_8));
        String line;
        int count = 0;
        while ((line = reader.readLine()) != null) {
            line = line.trim();
            if (line.isEmpty() || line.startsWith("#")) continue;
            String[] parts = line.split("\t");
            String path = parts[0];
            if (path.startsWith("LINK:")) {
                File link = new File(tmp, path.substring(5));
                File linkParent = link.getParentFile();
                if (linkParent != null) linkParent.mkdirs();
                String target = parts.length > 1 ? parts[1] : "";
                try {
                    android.system.Os.symlink(target, link.getAbsolutePath());
                } catch (Exception error) {
                    Log.w(TAG, "cannot create symlink " + link + " -> " + target, error);
                }
                continue;
            }
            boolean executable = parts.length > 1 && "1".equals(parts[1]);
            File out = new File(tmp, path);
            File parent = out.getParentFile();
            if (parent != null && !parent.mkdirs() && !parent.isDirectory()) {
                throw new IOException("cannot create " + parent);
            }
            try (InputStream in = assets.open(ASSET_ROOT + "/" + path);
                 OutputStream os = new FileOutputStream(out)) {
                byte[] buffer = new byte[128 * 1024];
                int n;
                while ((n = in.read(buffer)) > 0) os.write(buffer, 0, n);
            }
            if (executable) {
                //noinspection ResultOfMethodCallIgnored
                out.setExecutable(true, false);
            }
            count++;
        }
        reader.close();

        moveAside(context, root, "runtime");
        if (!tmp.renameTo(root)) throw new IOException("cannot install runtime: " + tmp + " -> " + root);
        try (FileOutputStream os = new FileOutputStream(marker)) {
            os.write((com.beecodeai.app.BuildConfig.RUNTIME_BUILD_ID + "\n").getBytes(StandardCharsets.UTF_8));
        }
        Log.i(TAG, "runtime installed: " + count + " files");
        return root;
    }

    /** Rename a stale install aside, then delete it best-effort. Rename rarely fails where delete does. */
    private static void moveAside(Context context, File target, String label) throws IOException {
        if (!target.exists()) return;
        File stale = new File(context.getFilesDir(), label + ".stale." + System.currentTimeMillis());
        if (!target.renameTo(stale)) throw new IOException("cannot move aside " + target);
        deleteTree(stale);
    }

    private static void deleteTree(File file) {
        if (file == null || !file.exists()) return;
        try (Stream<Path> paths = Files.walk(file.toPath())) {
            paths.sorted(java.util.Comparator.reverseOrder()).forEach((path) -> {
                try {
                    Files.deleteIfExists(path);
                } catch (IOException error) {
                    Log.w(TAG, "cannot delete " + path, error);
                }
            });
        } catch (IOException error) {
            Log.w(TAG, "cannot walk " + file, error);
        }
        if (file.exists()) Log.w(TAG, "left behind " + file);
    }
}
