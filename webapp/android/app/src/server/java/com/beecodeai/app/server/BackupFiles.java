package com.beecodeai.app.server;

import java.io.File;
import java.io.IOException;

/**
 * 备份文件在「下载」目录里的落盘规则（不依赖 Android，可在 JVM 单测里直接跑）。
 *
 * <p>Android 8/9 直接落盘，未写完的文件带 {@code .part} 后缀、写完再改名成 {@code .enc}；
 * Android 10+ 走 MediaStore 的 pending 条目，写入期间由系统保证用户看不到。
 *
 * <p>改名绝不覆盖已有文件：{@link File#renameTo} 在目标已存在时会静默覆盖整份备份。
 */
final class BackupFiles {
    /** 未写完的输出后缀。 */
    static final String PART = ".part";
    /** 写完的输出后缀。 */
    static final String DONE = ".enc";

    private BackupFiles() {
    }

    /**
     * 给这次导出挑一个未被占用的名字：同一分钟内重复导出时按 (1)、(2) 递增。
     * 正式名与 .part 名都算占用，避免和正在写的半成品撞名。
     */
    static String uniqueName(File dir, String name) {
        return uniqueName(dir, name, null);
    }

    /** 同上；ownPart 是自己正在写的半成品，判断占用时要跳过它。 */
    private static String uniqueName(File dir, String name, File ownPart) {
        String base = stripSuffix(name, DONE);
        File candidate = new File(dir, base + DONE);
        int suffix = 1;
        while (candidate.exists() || occupiedPart(dir, candidate.getName(), ownPart)) {
            candidate = new File(dir, base + " (" + suffix + ")" + DONE);
            suffix++;
        }
        return candidate.getName();
    }

    private static boolean occupiedPart(File dir, String name, File ownPart) {
        File part = partOf(dir, name);
        if (ownPart != null && ownPart.equals(part)) return false;
        return part.exists();
    }

    /**
     * 写完把 .part 改名成正式名。目标已存在就重新取一个名字，绝不覆盖。
     *
     * @return 最终文件名（正式名）
     */
    static String commit(File dir, File part, String name) throws IOException {
        String target = uniqueName(dir, name, part);
        File done = new File(dir, target);
        if (done.exists()) throw new IOException("目标文件已存在：" + target);
        if (!part.renameTo(done)) throw new IOException("重命名失败：" + target);
        return target;
    }

    /** 删掉目录里没写完的 .part 文件；正式文件与其他文件一律不动。返回删掉的个数。 */
    static int deleteParts(File dir) {
        File[] children = dir == null ? null : dir.listFiles();
        if (children == null) return 0;
        int deleted = 0;
        for (File child : children) {
            if (child.isFile() && child.getName().endsWith(PART) && child.delete()) deleted++;
        }
        return deleted;
    }

    static File partOf(File dir, String name) {
        return new File(dir, name + PART);
    }

    private static String stripSuffix(String name, String suffix) {
        return name.endsWith(suffix) ? name.substring(0, name.length() - suffix.length()) : name;
    }
}
