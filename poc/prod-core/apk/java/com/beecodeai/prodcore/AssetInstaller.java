package com.beecodeai.prodcore;

import android.content.Context;
import android.util.Log;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;

/**
 * Unpacks assets/app.zip into files/app once per build.
 *
 * The zip holds bin/, node_modules/, drizzle/ and seed/pgdata; runtime data (pgdata, logs,
 * runtime, backups, artifacts, attachments) is never removed by a new build. On first run
 * the migrated seed is copied to pgdata, so the device never runs initdb.
 */
final class AssetInstaller {
    private static final String TAG = "ProdCore";
    private static final String VERSION_ENTRY = "app.version";
    private static final String ZIP_ENTRY = "app.zip";

    static File appRoot(Context c) {
        return new File(c.getFilesDir(), "app");
    }

    static synchronized void ensure(Context c) throws IOException {
        File root = appRoot(c);
        String version = readAssetText(c, VERSION_ENTRY).trim();
        File marker = new File(root, ".version");
        if (marker.isFile() && version.equals(readText(marker).trim())) return;

        root.mkdirs();
        Log.i(TAG, "unpacking app assets version=" + version);
        byte[] buf = new byte[65536];
        try (ZipInputStream zis = new ZipInputStream(c.getAssets().open(ZIP_ENTRY))) {
            ZipEntry entry;
            while ((entry = zis.getNextEntry()) != null) {
                String name = entry.getName().replace('\\', '/');
                if (name.startsWith("app/")) name = name.substring(4);
                if (name.isEmpty()) continue;
                if (name.startsWith("/") || name.contains("../")) throw new IOException("bad zip entry: " + entry.getName());
                File out = new File(root, name);
                if (entry.isDirectory()) {
                    out.mkdirs();
                    continue;
                }
                File parent = out.getParentFile();
                if (parent != null) parent.mkdirs();
                try (FileOutputStream fos = new FileOutputStream(out)) {
                    int n;
                    while ((n = zis.read(buf)) > 0) fos.write(buf, 0, n);
                }
            }
        }
        writeText(marker, version);

        File pgdata = new File(root, "pgdata");
        File seed = new File(root, "seed/pgdata");
        if (!pgdata.exists() && seed.isDirectory()) {
            Log.i(TAG, "first run: copying seed to pgdata");
            copyTree(seed, pgdata);
        }
    }

    private static void copyTree(File from, File to) throws IOException {
        if (from.isDirectory()) {
            to.mkdirs();
            File[] children = from.listFiles();
            if (children != null) for (File child : children) copyTree(child, new File(to, child.getName()));
        } else {
            try (FileInputStream in = new FileInputStream(from); FileOutputStream out = new FileOutputStream(to)) {
                byte[] buf = new byte[65536];
                int n;
                while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
            }
        }
    }

    static String readText(File f) throws IOException {
        try (FileInputStream in = new FileInputStream(f)) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[4096];
            int n;
            while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
            return new String(out.toByteArray(), StandardCharsets.UTF_8);
        }
    }

    static void writeText(File f, String text) throws IOException {
        File parent = f.getParentFile();
        if (parent != null) parent.mkdirs();
        try (FileOutputStream out = new FileOutputStream(f)) {
            out.write(text.getBytes(StandardCharsets.UTF_8));
        }
    }

    private static String readAssetText(Context c, String name) throws IOException {
        try (InputStream in = c.getAssets().open(name)) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[4096];
            int n;
            while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
            return new String(out.toByteArray(), StandardCharsets.UTF_8);
        }
    }
}
