package com.beecodeai.app.server;

import android.content.Context;

import java.io.File;
import android.os.Environment;

/**
 * 备份容量估算：数据目录大小、剩余空间检查。
 */
final class BackupSizing {

    private BackupSizing() {}

    static long estimateSize(File dataRoot) {
        // 备份产物是 pg_dump 的纯 SQL，体积与库内数据相关，不由 PGlite 目录大小决定；
        // 保留数据目录作为量级基准（与原实现一致）。
        long size = dirSize(new File(dataRoot, "home/pglite"))
                + dirSize(new File(dataRoot, "attachments"))
                + dirSize(new File(dataRoot, "daemon/session-stores"))
                + dirSize(new File(dataRoot, "home/.ssh"));
        for (String name : BackupJob.SERVER_FILES) {
            size += new File(dataRoot, name).length();
        }
        return size;
    }

    static long dirSize(File file) {
        if (file == null || !file.exists()) return 0;
        if (file.isFile()) return file.length();
        File[] children = file.listFiles();
        if (children == null) return 0;
        long sum = 0;
        for (File child : children) sum += dirSize(child);
        return sum;
    }

    static void checkDownloadSpace(long plainSize) throws BackupJob.Failure {
        File downloads = new File(Environment.getExternalStorageDirectory(), Environment.DIRECTORY_DOWNLOADS);
        long free = downloads.getUsableSpace();
        long needed = plainSize + BackupJob.MIN_FREE_MARGIN;
        if (free > 0 && free < needed) {
            throw new BackupJob.Failure("BACKUP_NO_SPACE", "手机存储空间不足，无法保存备份");
        }
    }
}
