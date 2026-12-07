package com.beecodeai.app.server;

import java.util.ArrayList;
import java.util.Comparator;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * 无线调试的候选端口集合。
 *
 * <p>mDNS 可能同时给出本机旧端口、新端口（同名不同端口）；重开无线调试后旧记录还会
 * 被投递。这里不假设「最后解析到的就是当前端口」，只保存候选，由连接循环逐个试。
 * 纯 Java，方便单测。
 */
final class AdbCandidates {
    static final long DEFAULT_TTL_MS = 10 * 60_000L;

    static final class Candidate {
        final int port;
        long seenAt;
        long failedAt;

        Candidate(int port, long seenAt) {
            this.port = port;
            this.seenAt = seenAt;
        }
    }

    private final int max;
    private final long ttlMs;
    private final Map<Integer, Candidate> byPort = new LinkedHashMap<>();

    AdbCandidates(int max) {
        this(max, DEFAULT_TTL_MS);
    }

    AdbCandidates(int max, long ttlMs) {
        this.max = Math.max(1, max);
        this.ttlMs = Math.max(1, ttlMs);
    }

    synchronized void add(int port, long now) {
        prune(now);
        Candidate existing = byPort.remove(port);
        byPort.put(port, new Candidate(port, existing == null ? now : Math.max(existing.seenAt, now)));
        while (byPort.size() > max) {
            Iterator<Integer> iterator = byPort.keySet().iterator();
            iterator.next();
            iterator.remove();
        }
    }

    synchronized void failed(int port, long now) {
        Candidate candidate = byPort.get(port);
        if (candidate != null) candidate.failedAt = now;
    }

    /** 配对成功后清掉旧的认证失败时间，立刻重试当前端口，不要等下一轮 30/60 秒。 */
    synchronized void resetFailures() {
        for (Candidate candidate : byPort.values()) candidate.failedAt = 0;
    }

    /** 新解析到的排前面；同一端口按最近一次解析时间。 */
    synchronized List<Candidate> ordered(long now) {
        prune(now);
        List<Candidate> list = new ArrayList<>(byPort.values());
        list.sort(Comparator.comparingLong((Candidate value) -> value.seenAt).reversed());
        return list;
    }

    synchronized boolean isEmpty() {
        return byPort.isEmpty();
    }

    synchronized int size() {
        return byPort.size();
    }

    synchronized void clear() {
        byPort.clear();
    }

    synchronized void retainOnly(int port) {
        Candidate keep = byPort.get(port);
        byPort.clear();
        if (keep != null) byPort.put(port, keep);
    }

    private void prune(long now) {
        byPort.entrySet().removeIf(entry -> now - entry.getValue().seenAt > ttlMs);
    }
}
