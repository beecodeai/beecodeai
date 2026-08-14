import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { DaemonClientError } from "./daemon-client.js";
import type { HandlerCtx } from "./rpc.js";
import { RpcError } from "./rpc.js";
import { appendEvent } from "./task-events.js";
import { openRelay } from "./ws-relay.js";

export const SYSTEM_TEST_REPO_ID = "__beecodeai_system_test__";
const DEADLINE_MS = 120_000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
function isTurnCompleted(event: unknown, sessionId: string): boolean {
  if (!event || typeof event !== "object") return false;
  const e = event as Record<string, unknown>,
    fact = e.data;
  return (
    e.sessionId === sessionId &&
    Number.isSafeInteger(e.seq) &&
    Number(e.seq) > 0 &&
    e.type === "turn-ended" &&
    typeof fact === "object" &&
    fact !== null &&
    (fact as Record<string, unknown>).type === "turn-ended" &&
    (fact as Record<string, unknown>).outcome === "completed"
  );
}
function isClosedTerminal(event: unknown, sessionId: string): boolean {
  if (!event || typeof event !== "object") return false;
  const e = event as Record<string, unknown>,
    fact = e.data;
  return (
    e.sessionId === sessionId &&
    Number.isSafeInteger(e.seq) &&
    Number(e.seq) > 0 &&
    e.type === "session-terminal" &&
    typeof fact === "object" &&
    fact !== null &&
    (fact as Record<string, unknown>).type === "session-terminal" &&
    (fact as Record<string, unknown>).reason === "closed"
  );
}
function hasNonceComment(
  db: Database.Database,
  taskId: string,
  agentId: string,
  nonce: string,
) {
  const rows = db
    .prepare(
      "SELECT payload,authorId,authorType,authorTaskId FROM taskEvents WHERE taskId=? AND type='comment' AND authorType='agent' AND authorId=?",
    )
    .all(taskId, agentId) as Record<string, unknown>[];
  return rows.some((row) => {
    if (
      row.authorId !== agentId ||
      row.authorType !== "agent" ||
      row.authorTaskId !== taskId
    )
      return false;
    try {
      return (
        (JSON.parse(String(row.payload)) as Record<string, unknown>).content ===
        nonce
      );
    } catch {
      return false;
    }
  });
}

export async function runAgentSelfTest(
  ctx: HandlerCtx,
  agentId: string,
  timeoutMs = DEADLINE_MS,
  relay = openRelay,
) {
  const db = ctx.deps.db.sqlite;
  const agent = db.prepare("SELECT * FROM agents WHERE id=?").get(agentId) as
    Record<string, unknown> | undefined;
  if (!agent) throw new RpcError("ObjectNotFound", "Agent not found");
  const active = db
    .prepare("SELECT 1 FROM agentSelfTestLocks WHERE agentId=?")
    .get(agentId);
  if (active)
    throw new RpcError("InvalidParams", "Agent self-test is already running");
  const computer = db
    .prepare(
      "SELECT daemonEndpoint FROM computers WHERE id=? AND deletedAt IS NULL",
    )
    .get(agent.computerId) as { daemonEndpoint: string | null } | undefined;
  if (!computer?.daemonEndpoint)
    throw new RpcError("ComputerOffline", "Computer is offline");
  const nonce = randomUUID(),
    taskId = `selftest-task-${randomUUID()}`,
    sessionId = randomUUID(),
    at = Date.now();
  try {
    db.prepare(
      "INSERT INTO agentSelfTestLocks(agentId,taskId,createdAt) VALUES(?,?,?)",
    ).run(agentId, taskId, at);
  } catch {
    throw new RpcError("InvalidParams", "Agent self-test is already running");
  }
  db.transaction(() => {
    db.prepare(
      `INSERT OR IGNORE INTO repos(id,repoType,computerId,gitUrl,branch,localPath,description,subdirectory,allowInitScript,initSh,workdirCacheJson,credentialIds,createdAt,updatedAt) VALUES(?, 'systemTest',NULL,NULL,NULL,NULL,'System self-test',NULL,0,NULL,NULL,'[]',?,?)`,
    ).run(SYSTEM_TEST_REPO_ID, at, at);
    db.prepare(
      `INSERT INTO tasks(id,num,repoId,title,description,status,agentIds,executorAgentId,createdAt,updatedAt,workflowStage) VALUES(?,(SELECT COALESCE(MAX(num),0)+1 FROM tasks WHERE repoId=?),?,'Managed Agent self-test',?,'open',?,?,?,?,'developing')`,
    ).run(
      taskId,
      SYSTEM_TEST_REPO_ID,
      SYSTEM_TEST_REPO_ID,
      `Self-test: execute exactly this command now, then end the turn. Do not only describe it or reply in plain text: beecodeai comment create --task-id ${taskId} --content ${nonce}`,
      JSON.stringify([agentId]),
      agentId,
      at,
      at,
    );
    db.prepare(
      "INSERT INTO sessions(id,taskId,agentId,computerId,desiredState,createdAt,updatedAt) VALUES(?,?,?,?,'active',?,?)",
    ).run(sessionId, taskId, agentId, agent.computerId, at, at);
    appendEvent(db, {
      taskId,
      type: "task_created",
      payload: {
        title: "Managed Agent self-test",
        repoId: SYSTEM_TEST_REPO_ID,
      },
      author: { type: "system", id: null, taskId: null },
      at,
    });
  })();
  const started = Date.now(),
    deadline = started + timeoutMs;
  let stopCount = 0,
    turnCompleted = false,
    terminalClosed = false,
    comment = false;
  const relayController = new AbortController();
  let relayDone: Promise<void> | undefined, relayError: unknown;
  let relaySubscribed = false,
    relayEnded = false;
  let cleanupAttempted = false;
  try {
    await ctx.deps.daemonClient.ensure(
      computer.daemonEndpoint,
      { sessionId, taskId, agentId },
      ctx.requestId,
    );
    while (Date.now() < deadline) {
      const status = await ctx.deps.daemonClient.status(
        computer.daemonEndpoint,
        [sessionId],
        ctx.requestId,
      );
      const observed = status.sessions[0];
      if (
        observed?.sessionId === sessionId &&
        observed.lastStatus !== "preparing"
      )
        break;
      await sleep(100);
    }
    const prepared = await ctx.deps.daemonClient.status(
      computer.daemonEndpoint,
      [sessionId],
      ctx.requestId,
    );
    if (
      prepared.sessions[0]?.sessionId !== sessionId ||
      !["idle", "turn_running"].includes(prepared.sessions[0].lastStatus)
    )
      throw new RpcError(
        "OutcomeUnknown",
        "Agent self-test Runtime preparation outcome is unknown",
      );
    relayDone = relay(
      ctx.deps,
      sessionId,
      0,
      ctx.requestId,
      relayController,
      async (frame) => {
        if (!frame || typeof frame !== "object")
          throw new RpcError(
            "OutcomeUnknown",
            "Agent self-test relay outcome is unknown",
          );
        const value = frame as Record<string, unknown>;
        if (value.type === "subscribe-response") {
          if (value.requestId !== ctx.requestId || value.ok !== true)
            throw new RpcError(
              "OutcomeUnknown",
              "Agent self-test relay subscription is unknown",
            );
          relaySubscribed = true;
          return;
        }
        if (value.type !== "session-event" || !relaySubscribed)
          throw new RpcError(
            "OutcomeUnknown",
            "Agent self-test relay outcome is unknown",
          );
        if (isTurnCompleted(value.event, sessionId)) turnCompleted = true;
        if (isClosedTerminal(value.event, sessionId)) terminalClosed = true;
      },
    )
      .catch((error) => {
        relayError = error;
      })
      .finally(() => {
        relayEnded = true;
      });
    while (Date.now() < deadline && !relaySubscribed) {
      if (relayError || relayEnded)
        throw (
          relayError ??
          new RpcError("OutcomeUnknown", "Agent self-test relay ended early")
        );
      await sleep(10);
    }
    if (!relaySubscribed)
      throw new RpcError(
        "OutcomeUnknown",
        "Agent self-test relay subscription is unknown",
      );
    await ctx.deps.daemonClient.eventsAvailable(
      computer.daemonEndpoint,
      sessionId,
      ctx.requestId,
    );
    while (Date.now() < deadline && !(comment && turnCompleted)) {
      if (relayError || relayEnded)
        throw (
          relayError ??
          new RpcError("OutcomeUnknown", "Agent self-test relay ended early")
        );
      comment = hasNonceComment(db, taskId, agentId, nonce);
      if (!(comment && turnCompleted)) await sleep(100);
    }
    if (!(comment && turnCompleted))
      throw new RpcError(
        "OutcomeUnknown",
        comment
          ? "Agent self-test turn completion is missing"
          : turnCompleted
            ? "Agent self-test nonce comment is missing"
            : "Agent self-test comment and turn completion are missing",
      );
    db.prepare(
      "UPDATE sessions SET desiredState='ended',desiredReason='close',desiredEndedAt=?,updatedAt=? WHERE id=?",
    ).run(Date.now(), Date.now(), sessionId);
    stopCount++;
    await ctx.deps.daemonClient.stop(
      computer.daemonEndpoint,
      { sessionId, reason: "close" },
      ctx.requestId,
    );
    while (Date.now() < deadline && !terminalClosed) {
      if (relayError || relayEnded)
        throw (
          relayError ??
          new RpcError("OutcomeUnknown", "Agent self-test relay ended early")
        );
      await sleep(100);
    }
    if (!terminalClosed || stopCount !== 1)
      throw new RpcError(
        "OutcomeUnknown",
        "Agent self-test terminal outcome is unknown",
      );
    while (
      Date.now() < deadline &&
      ctx.deps.statusProjector.acknowledgedStatus(sessionId) !== "ended"
    )
      await sleep(100);
    const statusAcked =
      ctx.deps.statusProjector.acknowledgedStatus(sessionId) === "ended";
    if (!statusAcked)
      throw new RpcError(
        "OutcomeUnknown",
        "Agent self-test status ACK outcome is unknown",
      );
    relayController.abort();
    await relayDone.catch((error) => {
      if (!relayController.signal.aborted) throw error;
    });
    const relayDrained = relayEnded;
    if (!relayDrained)
      throw new RpcError(
        "OutcomeUnknown",
        "Agent self-test relay drain outcome is unknown",
      );
    cleanupAttempted = true;
    await ctx.deps.daemonClient.cleanup(
      computer.daemonEndpoint,
      sessionId,
      ctx.requestId,
    );
    db.transaction(() => {
      db.prepare("DELETE FROM taskEvents WHERE taskId=?").run(taskId);
      db.prepare("DELETE FROM sessions WHERE id=?").run(sessionId);
      db.prepare("DELETE FROM tasks WHERE id=?").run(taskId);
      db.prepare(
        "DELETE FROM agentSelfTestLocks WHERE agentId=? AND taskId=?",
      ).run(agentId, taskId);
    })();
    const daemonCleaned = true;
    const hiddenRecords = db
      .prepare(
        `SELECT
          (SELECT count(*) FROM taskEvents WHERE taskId=?) +
          (SELECT count(*) FROM sessions WHERE id=?) +
          (SELECT count(*) FROM tasks WHERE id=?) +
          (SELECT count(*) FROM agentSelfTestLocks WHERE agentId=? AND taskId=?) AS count`,
      )
      .get(taskId, sessionId, taskId, agentId, taskId) as { count: number };
    const hiddenRecordsDeleted = hiddenRecords.count === 0;
    if (!hiddenRecordsDeleted)
      throw new RpcError(
        "OutcomeUnknown",
        "Agent self-test hidden record cleanup is unknown",
      );
    return {
      ok: true,
      agentComment: nonce,
      durationMs: Date.now() - started,
      taskId,
      sessionId,
      commentObserved: comment,
      turnCompleted,
      terminalClosed,
      statusAcked,
      relayDrained,
      daemonCleaned,
      hiddenRecordsDeleted,
    };
  } catch (error) {
    relayController.abort();
    await relayDone?.catch(() => undefined);
    let cleanupConfirmed = false;
    try {
      if (!cleanupAttempted) {
        cleanupAttempted = true;
        await ctx.deps.daemonClient.cleanup(
          computer.daemonEndpoint,
          sessionId,
          ctx.requestId,
        );
        cleanupConfirmed = true;
      }
    } catch {
      // Preserve the hidden records and lock: a dropped cleanup response is OutcomeUnknown.
    }
    if (cleanupConfirmed)
      db.transaction(() => {
        db.prepare("DELETE FROM taskEvents WHERE taskId=?").run(taskId);
        db.prepare("DELETE FROM sessions WHERE id=?").run(sessionId);
        db.prepare("DELETE FROM tasks WHERE id=?").run(taskId);
        db.prepare(
          "DELETE FROM agentSelfTestLocks WHERE agentId=? AND taskId=?",
        ).run(agentId, taskId);
      })();
    if (error instanceof RpcError) throw error;
    if (error instanceof DaemonClientError)
      throw new RpcError(
        "OutcomeUnknown",
        "Agent self-test outcome is unknown",
      );
    throw new RpcError("OutcomeUnknown", "Agent self-test outcome is unknown");
  }
}
