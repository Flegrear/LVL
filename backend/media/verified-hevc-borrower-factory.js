// Internal composition of the exact verified lease and physical disposal fence.
// No route or grant, no source refresh or new peer demand. Authority is supplied
// by the independently verified, non-resurrecting private owner.
export function createVerifiedHevcBorrowerFactory({
  acquire, isSessionCurrent, getNativeProbeGeneration, register, retire,
}) {
  if (![acquire, isSessionCurrent, getNativeProbeGeneration, register, retire]
      .every(f => typeof f === 'function')) throw new TypeError('Verified borrower dependencies');
  return function acquireVerifiedHevcBorrower({
    enabled=false, session, fileIndex, media, leaseToken, incarnation,
    sourceEntry, audioTrackOrder, audioStreamIndex, isOwnerCurrent,
    readMode='avio',
  }={}) {
    if (enabled !== true || typeof isOwnerCurrent !== 'function') return null;
    let record = null;
    let closePromise = null;
    const closeRegistered = () => {
      if (closePromise) return closePromise;
      if (!record) return Promise.resolve(false);
      // Publish idempotent receipt before any cancellation callback can reenter.
      let resolve;
      closePromise = new Promise(done => { resolve = done; });
      try {
        Promise.resolve(retire(record)).then(ok => resolve(ok === true), () => resolve(false));
      } catch { resolve(false); }
      return closePromise;
    };
    let source;
    try {
      source = acquire({
        enabled:true, session, fileIndex, media, leaseToken, incarnation,
        sourceEntry, audioTrackOrder, audioStreamIndex, isOwnerCurrent, readMode,
        isSessionCurrent, getNativeProbeGeneration,
        registerRetirement: r => {
          if (record || r.session !== session || r.store !== session.torrent?.store) return false;
          if (register(r) !== true) return false;
          record = r;
          return true;
        },
      });
      if (!source || record?.lease !== source || !source.current()) {
        if (record) void closeRegistered();
        return null;
      }
      return Object.freeze({
        identity: source.identity, length: source.length,
        current: source.current, readAt: source.readAt,
        cancel: source.cancel, status: source.status,
        close: closeRegistered,
      });
    } catch {
      if (record) void closeRegistered();
      return null;
    }
  };
}
