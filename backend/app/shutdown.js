// Closing a socket is not evidence that its async handler released SQLite.
import { drainFeatureWork } from "../features/feature-host.js";
import { createHash, randomUUID } from "node:crypto";

// Diagnostic-only transcript of one server incarnation. Fixed-width scalar
// records: [sequence, elapsed microseconds, kind, owner, cause, a, b, c].
// No request fields, feature labels, paths or exception messages enter it.
export const DRAIN_TRACE_MAX_EVENTS = 512;
export const DRAIN_TRACE_MAX_BYTES = 96 * 1024;
const TRACE_KINDS = new Set(["admit", "settle", "refuse", "fence", "listener",
  "drain-start", "http-pending", "http-failed", "http-receipt", "feature-receipt",
  "cache-receipt", "db-check", "db-outcome", "end"]);

export function createDrainTrace({ maxEvents = DRAIN_TRACE_MAX_EVENTS } = {}) {
  const runId = randomUUID();
  const started = performance.now();
  const events = [];
  const capacity = Number.isSafeInteger(maxEvents) && maxEvents > 0
    ? Math.min(maxEvents, DRAIN_TRACE_MAX_EVENTS) : DRAIN_TRACE_MAX_EVENTS;
  let sequence = 0, dropped = 0, bytes = 0, sealed = null;
  function record(kind, owner = 0, cause = 0, a = 0, b = 0, c = 0) {
    if (sealed) return 0;
    ++sequence;
    // Keep a bounded prefix. A gap is explicit and never replay-admissible.
    if (dropped || events.length >= capacity || !TRACE_KINDS.has(kind)
        || ![owner, cause, a, b, c].every(n => Number.isSafeInteger(n) && n >= 0)) {
      ++dropped;
      return 0;
    }
    const event = [sequence, Math.floor((performance.now() - started) * 1000),
      kind, owner, cause, a, b, c];
    const size = JSON.stringify(event).length + 1; // ASCII scalars only
    if (bytes + size > DRAIN_TRACE_MAX_BYTES - 1024) { ++dropped; return 0; }
    bytes += size;
    events.push(event);
    return sequence;
  }
  return {
    record,
    lastSequence: () => sequence,
    seal() {
      if (sealed) return sealed;
      record("end", 0, sequence);
      const body = { schema: 1, runId, lastSequence: sequence, dropped, events: events.map(event => Object.freeze([...event])) };
      Object.freeze(body.events);
      sealed = Object.freeze({ ...body, sha256: createHash("sha256").update(JSON.stringify(body)).digest("hex") });
      return sealed;
    },
  };
}

export async function closeListener(server, timeoutMs = 1800) {
  if (!server.listening) return;
  await new Promise((resolve) => {
    let finished = false;
    const finish = () => { if (finished) return; finished = true; clearTimeout(deadline); resolve(); };
    const deadline = setTimeout(() => { server.closeAllConnections?.(); finish(); }, timeoutMs);
    deadline.unref?.();
    try {
      server.close(finish);
      server.closeIdleConnections?.();
    } catch { finish(); }
  });
}

// Start the independent drains together after listener retirement. Cache
// rejection or an explicit incomplete receipt is not successful settlement.
export async function drainServerOwners({
  server, requestOwner, serverFeatures, cacheTasks,
  listenerTimeoutMs = 1800, ownerTimeoutMs = 1500, cacheTimeoutMs = 1600,
  trace,
}) {
  const fence = requestOwner.closeAdmission();
  await closeListener(server, listenerTimeoutMs);
  const listener = trace?.record("listener", 0, fence);
  const start = trace?.record("drain-start", 0, listener);
  const drains = [
    serverFeatures.stop({ timeoutMs: ownerTimeoutMs }),
    drainFeatureWork(requestOwner.pendingWork(), ownerTimeoutMs),
    drainFeatureWork(cacheTasks(), cacheTimeoutMs),
  ];
  if (!trace) return Promise.all(drains);
  return Promise.all(drains.map((task, index) => Promise.resolve(task).then(receipt => {
    const kind = ["feature-receipt", "http-receipt", "cache-receipt"][index];
    if (index === 1) {
      // HTTP labels are internally allocated counters. Never serialize a
      // label itself or any feature/cache owner name.
      for (const [name, labels] of [["http-pending", receipt.pending], ["http-failed", receipt.failures]]) {
        for (const label of labels) {
          const owner = Number(/^http:request:(\d+)$/.exec(label)?.[1] || 0);
          if (!trace.record(name, owner, start)) break;
        }
      }
    }
    trace.record(kind, 0, start, Number(receipt.drained === true), receipt.pending.length, receipt.failures.length);
    return receipt;
  })));
}

export function closeDrainedDatabase(database, {
  recsDrained, cacheDrain, featureDrain, requestDrain, recsRunning,
}, trace) {
  const allowed = recsDrained === true && !recsRunning && cacheDrain?.drained === true
    && featureDrain?.drained === true && requestDrain?.drained === true;
  // The receipt bits are independent observations; the outcome is recorded
  // after close returns, not inferred from a successful predicate.
  const check = trace?.record("db-check", 0, trace.lastSequence(),
    Number(recsDrained === true) | (Number(!recsRunning) << 1)
    | (Number(cacheDrain?.drained === true) << 2)
    | (Number(featureDrain?.drained === true) << 3)
    | (Number(requestDrain?.drained === true) << 4));
  if (!allowed) { trace?.record("db-outcome", 0, check, 0); return false; }
  try {
    database?.close();
    trace?.record("db-outcome", 0, check, database == null ? 3 : 1);
    return true;
  } catch (error) {
    trace?.record("db-outcome", 0, check, 2);
    throw error;
  }
}
