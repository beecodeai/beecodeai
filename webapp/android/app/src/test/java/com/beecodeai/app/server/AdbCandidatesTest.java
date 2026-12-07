package com.beecodeai.app.server;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

import java.util.List;

public class AdbCandidatesTest {
    @Test
    public void newestResolveComesFirst() {
        AdbCandidates candidates = new AdbCandidates(8);
        candidates.add(38617, 1_000);
        candidates.add(42569, 2_000);
        List<AdbCandidates.Candidate> ordered = candidates.ordered(2_000);
        assertEquals(2, ordered.size());
        assertEquals(42569, ordered.get(0).port);
        assertEquals(38617, ordered.get(1).port);
    }

    @Test
    public void samePortRefreshesSeenAtAndDedupes() {
        AdbCandidates candidates = new AdbCandidates(8);
        candidates.add(42569, 1_000);
        candidates.add(38617, 2_000);
        candidates.add(42569, 3_000);
        List<AdbCandidates.Candidate> ordered = candidates.ordered(3_000);
        assertEquals(2, ordered.size());
        assertEquals(42569, ordered.get(0).port);
        assertEquals(3_000, ordered.get(0).seenAt);
    }

    @Test
    public void expiredEntriesArePruned() {
        AdbCandidates candidates = new AdbCandidates(8, 1_000);
        candidates.add(42569, 1_000);
        assertTrue(candidates.ordered(1_500).size() == 1);
        assertTrue(candidates.ordered(2_001).isEmpty());
        assertTrue(candidates.isEmpty());
    }

    @Test
    public void extraEntriesDropOldest() {
        AdbCandidates candidates = new AdbCandidates(2);
        candidates.add(1, 1_000);
        candidates.add(2, 2_000);
        candidates.add(3, 3_000);
        List<AdbCandidates.Candidate> ordered = candidates.ordered(3_000);
        assertEquals(2, ordered.size());
        assertEquals(3, ordered.get(0).port);
        assertEquals(2, ordered.get(1).port);
        assertFalse(ordered.stream().anyMatch(value -> value.port == 1));
    }

    @Test
    public void failedMarksOnlyExistingCandidate() {
        AdbCandidates candidates = new AdbCandidates(8);
        candidates.add(42569, 1_000);
        candidates.failed(42569, 2_000);
        candidates.failed(99999, 2_000);
        assertEquals(1, candidates.size());
        assertEquals(2_000, candidates.ordered(2_000).get(0).failedAt);
    }

    @Test
    public void retainOnlyKeepsTarget() {
        AdbCandidates candidates = new AdbCandidates(8);
        candidates.add(42569, 1_000);
        candidates.add(38617, 2_000);
        candidates.retainOnly(38617);
        assertEquals(1, candidates.size());
        assertEquals(38617, candidates.ordered(2_000).get(0).port);
        candidates.clear();
        assertTrue(candidates.isEmpty());
    }
}
