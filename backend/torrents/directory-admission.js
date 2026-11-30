// A shared, synchronous ownership reservation around each asynchronous
// torrent directory operation. POST allocation and Storage orphan retirement
// must both call the same instance through torrent-sessions.js.
export function createTorrentDirectoryAdmission() {
  const operations = new Map();
  async function withFence(key, action) {
    while (operations.has(key)) await operations.get(key);
    let release;
    const held = new Promise(resolve => { release = resolve; });
    operations.set(key, held);
    try { return await action(); }
    finally {
      if (operations.get(key) === held) operations.delete(key);
      release();
    }
  }
  return { withFence, hasFence: key => operations.has(key) };
}

// Run the final borrower check inside the SAME synchronous turn as the
// retirement fence. The caller handles actual filesystem deletion under it.
export function canRetireTorrentBorrower(session, {
  expectedIncarnation = null, now = Date.now(), streamGapMs = 5 * 60_000,
} = {}) {
  if (!session || session.closing ||
      (expectedIncarnation && session.incarnation !== expectedIncarnation)) return false;
  if ((Number(session.openStreams) || 0) > 0) return false;
  if (session.leases instanceof Map) {
    for (const [token, expiry] of session.leases) {
      if (!Number.isFinite(expiry) || expiry <= now) session.leases.delete(token);
    }
    if (session.leases.size) return false;
  }
  const last = Number(session.lastStreamAt);
  return !(last > 0 && now - last >= 0 && now - last < streamGapMs);
}

// Select only genuinely inactive sessions, deterministically oldest first.
// The caller holds the allocation fence and must recheck exact ownership
// synchronously before removing the selected object.
export function canRetireTorrentForCapacity(session, { now, streamGapMs, observedReaderCount }) {
  if (!session || session.closing || Number(session.lastStreamAt) > now
      || (session.activeStreamFiles?.size || 0) > 0) return false;
  // Only a valid explicit final-lease release proves no logical decoder
  // consumer remains. An expired/abandoned lease retains the ordinary gap.
  const gap = session.finalLeaseReleased === true ? 0 : streamGapMs;
  if (!canRetireTorrentBorrower(session, { now, streamGapMs: gap })) return false;
  try { return observedReaderCount(session) === 0; } catch { return false; }
}
export function oldestIdleTorrentSession(sessions, now, streamGapMs, observedReaderCount) {
  return [...sessions.values()].filter(session =>
    canRetireTorrentForCapacity(session, { now, streamGapMs, observedReaderCount }))
    .sort((a, b) => (Number(a.lastUsedAt) || 0) - (Number(b.lastUsedAt) || 0)
      || String(a.id).localeCompare(String(b.id)))[0] || null;
}

// Count directory/physical owners even when disposal has removed the public
// Map entry. An untracked WebTorrent object still consumes a slot. An exact
// requested orphan may be excluded only for preliminary admission; actual
// add rechecks the full count after acknowledged orphan disposal.
export function occupiedTorrentSessionSlots(sessions, disposingIds, disposingTorrents, clientTorrents, requestedOrphan = null) {
  if (!Array.isArray(clientTorrents)) return Infinity;
  const ids = new Set([...sessions.keys(), ...disposingIds]);
  const represented = new Set([...sessions.values()].map(session => session.torrent).filter(Boolean));
  for (const torrent of disposingTorrents.values()) if (torrent) represented.add(torrent);
  let count = ids.size;
  for (const torrent of new Set(clientTorrents))
    if (torrent && !represented.has(torrent) && torrent !== requestedOrphan) count++;
  return count;
}

// HTTP close is not physical child or recorder completion. A failed receipt
// remains in the owning session until its disposal is quarantined.
export function trackTorrentProducerRetirement(session) {
  const pending = session.foregroundRetirements ||= new Set();
  let resolve, child = false, recorder = null;
  const receipt = new Promise(done => { resolve = done; });
  pending.add(receipt);
  function settle() {
    if (!child || recorder === null) return;
    if (recorder) pending.delete(receipt);
    resolve(recorder);
  }
  return {
    childDone() { child = true; settle(); },
    recorderDone(ok) { if (recorder === null) recorder = ok === true; settle(); },
  };
}

export async function awaitTorrentProducerRetirements(session, timeoutMs = 8000) {
  const pending = [...(session.foregroundRetirements || [])];
  if (!pending.length) return true;
  let timer;
  try {
    const result = await Promise.race([
      Promise.all(pending).then(values => values.every(value => value === true)),
      new Promise(resolve => { timer = setTimeout(() => resolve(false), timeoutMs); }),
    ]);
    return result === true && !session.foregroundRetirements?.size;
  } finally { clearTimeout(timer); }
}

// An explicit user clear may bypass idle grace, but not another acquisition
// or a live reader. Only the exact supplied lease may be relinquished.
export function canClearDownloadedTorrent(session, {
  expectedIncarnation, ownerLease = null, now = Date.now(),
} = {}) {
  if (!session || session.closing || !expectedIncarnation ||
      session.incarnation !== expectedIncarnation || (Number(session.openStreams) || 0) > 0) return false;
  const own = ownerLease?.id === session.id && ownerLease.incarnation === session.incarnation
    ? ownerLease.leaseToken : null;
  for (const [token, expiry] of session.leases || []) {
    if (Number.isFinite(expiry) && expiry > now && token !== own) return false;
  }
  return true;
}
