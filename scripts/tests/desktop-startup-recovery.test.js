import assert from "node:assert/strict";
import test from "node:test";
import { createPlaybackRecoveryState, changePlaybackRecoverySource, cancelPlaybackRecovery,
  directStartupReadEvidence, requestPlaybackRecovery } from "../../frontend/player/playback-recovery.js";

const url = "http://127.0.0.1/synthetic", assigned = 100;
const read = (overrides = {}) => ({ name: url, initiatorType: "video", startTime: 101, responseEnd: 110,
  responseStatus: 206, transferSize: 300, encodedBodySize: 0, ...overrides });
const evidence = (...entries) => directStartupReadEvidence(entries, url, assigned, "MEDIA_ELEMENT_ERROR: Format error");
const initial = () => createPlaybackRecoveryState("A:0", 1);
const recover = (state, startupRead, more = {}) => requestPlaybackRecovery(state,
  { sourceKey: state.sourceKey, sourceGeneration: state.sourceGeneration, startupRead, reason: "error", ...more });

test("only completed current-attachment video responses can establish an empty startup read", () => {
  assert.equal(evidence(read()), "unavailable");
  assert.equal(evidence(read({ responseStatus: 503, encodedBodySize: 57 })), "unavailable"); // error body, not video
  for (const entry of [read({ name: url + "/other" }), read({ initiatorType: "fetch" }),
    read({ startTime: 90 }), read({ responseEnd: 0 }), read({ responseStatus: 0 }), read({ transferSize: 0 })])
    assert.equal(evidence(entry), "unknown");
  assert.equal(evidence(read(), read({ encodedBodySize: 512 })), "unknown");
  assert.equal(evidence(read({ encodedBodySize: 512 })), "unknown"); // a partial file reset is not proof of an unsupported codec
  assert.equal(evidence(), "unknown");
});

test("explicit unsupported demux result preserves fallback but cannot override known missing media", () => {
  const unsupported = "PipelineStatus::DEMUXER_ERROR_NO_SUPPORTED_STREAMS: no supported streams";
  assert.equal(directStartupReadEvidence([], url, assigned, unsupported), "unsupported");
  assert.equal(directStartupReadEvidence([read()], url, assigned, unsupported), "unavailable");
  const action = recover(initial(), "unsupported").action;
  assert.equal(action.type, "retry-source");
  assert.equal(action.startupRead, undefined);
});

test("two empty reads receive independent bounded restarts, then an available alternate or a terminal decision", () => {
  let state = initial();
  for (const attempt of [1, 2]) {
    const result = recover(state, "unavailable");
    assert.equal(result.action.attempt, attempt);
    assert.equal(result.action.startupRead, true);
    state = result.state;
  }
  assert.equal(state.retryCount, 0, "pre-frame reads do not spend normal decoder recovery");
  assert.equal(recover(state, "unavailable").action.type, "give-up");
  const switched = recover(state, "unavailable", { alternateSourceKeys: ["B:0"] });
  assert.equal(switched.action.type, "switch-source");
  const b = changePlaybackRecoverySource(switched.state, "B:0", { sourceGeneration: 2 });
  assert.equal(b.startupReadRetries, 0);
  assert.deepEqual(b.attemptedSourceKeys, ["A:0", "B:0"]);
  assert.equal(recover(state, undefined).action.type, "retry-source", "decoded playback retains its ordinary retry");
});

test("unknown pre-frame format error gets one direct retry, then ordinary policy; stale and cancelled owners cannot restart", () => {
  const first = recover(initial(), "unknown");
  assert.equal(first.action.startupRead, true);
  const next = recover(first.state, "unknown");
  assert.equal(next.action.type, "retry-source");
  assert.equal(next.action.startupRead, undefined);
  assert.equal(recover(next.state, "unknown").action.type, "give-up");
  assert.equal(recover(cancelPlaybackRecovery(first.state), "unavailable").action.type, "none");
  assert.equal(recover(first.state, "unavailable", { sourceGeneration: 9 }).action.type, "none");
});
