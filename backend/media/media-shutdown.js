// Bounded, repeatable handoff for the server owner's shutdown path. The server
// owns signal handlers and its listen socket; this module owns only the exact
// resource objects passed at creation. It never exits the process.

let admissionClosed = false;
export function mediaAdmissionsClosed() { return admissionClosed; }

// The main server owns its foreground transcode Set. Metadata FFprobe and
// subtitle FFmpeg are separate producers: register their *actual* child
// objects before returning to the event loop so shutdown can stop and drain
// them even when an HTTP request has already gone away.
const ownedMediaChildren = new Set();
export function registerMediaShutdownChild(child, onRetired = null) {
  if (!child || typeof child.once !== 'function') throw new TypeError('Expected an owned media child');
  // Register even when admission closed between the caller's preflight and
  // spawn. A rejected child still belongs to us until physical close/no-PID
  // failure; its caller must keep any process slot and source lease until then.
  let retired = false;
  const retire = () => {
    if (retired) return;
    retired = true;
    ownedMediaChildren.delete(child);
    onRetired?.();
  };
  ownedMediaChildren.add(child);
  child.once('close', () => {
    child.closeConfirmed = true;
    retire();
  });
  child.once('error', () => {
    if (Number.isSafeInteger(child.pid) && child.pid > 0) return;
    child.spawnFailure = true;
    retire();
  });
  if (admissionClosed) {
    void stopChild(child, 2500);
    return false;
  }
  return true;
}
export function mediaShutdownChildCount() { return ownedMediaChildren.size; }

// Cancellation outside the server's final shutdown uses the same exact-child
// TERM, overdue KILL, and exited-pipe drain protocol. A deadline only ends
// the wait; the registry continues owning a child whose close is unconfirmed.
export function stopRegisteredMediaChild(child, timeoutMs = 2500) {
  return stopChild(child, timeoutMs);
}

function stopChild(child, timeoutMs) {
  return new Promise(resolve => {
    if (!child || child.closeConfirmed === true || child.spawnFailure === true) {
      resolve(true);
      return;
    }
    let settled = false;
    let killTimer = null;
    let deadline = null;
    const complete = closed => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      clearTimeout(deadline);
      child.off?.('close', onClose);
      child.off?.('error', onError);
      resolve(closed);
    };
    const onClose = () => { child.closeConfirmed = true; complete(true); };
    const onError = () => {
      if (!Number.isSafeInteger(child.pid) || child.pid <= 0) complete(true);
    };
    child.once?.('close', onClose);
    child.on?.('error', onError);
    const runningWithPid = () => Number.isSafeInteger(child.pid) && child.pid > 0
      && child.exitCode == null && child.signalCode == null;
    try { if (runningWithPid()) child.kill?.('SIGTERM'); } catch {}
    // After cancellation there is no response consumer left to drain paused
    // media output. Read to EOF to allow ChildProcess 'close' to arrive.
    const pipes = [child.stdout, child.stderr, child.stdio?.[3]]
      .filter(pipe => pipe && typeof pipe.on === 'function');
    for (const pipe of pipes) {
      try { pipe.resume?.(); } catch {}
    }
    killTimer = setTimeout(() => {
      if (runningWithPid()) {
        try { child.kill?.('SIGKILL'); } catch {}
      } else if (child.exitCode != null || child.signalCode != null) {
        // A confirmed exited child can still hold a never-ending synthetic
        // pipe. Break those handles without ever signalling a recycled PID.
        for (const pipe of pipes) {
          if (!pipe.readableEnded && !pipe.destroyed) try { pipe.destroy?.(); } catch {}
        }
      }
    }, Math.min(2000, Math.max(100, timeoutMs / 2)));
    deadline = setTimeout(() => complete(false), timeoutMs);
    killTimer.unref?.();
    deadline.unref?.();
  });
}

export function createMediaResourceShutdown({
  popupWindow = null, popupProgram = null, activeTranscodes = null,
  torrentSessions = null, removeTorrentSession = null,
  drainBorrowers = [],
  timeoutMs = 6500,
} = {}) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 30_000)
    throw new RangeError('Invalid bounded media shutdown timeout');
  let operation = null;
  return function shutdownMediaResources() {
    if (operation) return operation;
    // Reserve the singleton synchronously, before any async disposal begins.
    // All participating admission paths consult this gate after their own
    // awaits; it must close before the first cancellation starts.
    admissionClosed = true;
    const tracked = [...ownedMediaChildren];
    const children = [...new Set([...(activeTranscodes || []), ...tracked])];
    const sessions = [...(torrentSessions || [])];
    const drains = [...drainBorrowers];
    operation = (async () => {
      const popupStop = Promise.resolve().then(() => popupWindow?.dispose?.() ?? popupWindow?.stop?.() ?? true);
      const programStop = Promise.resolve().then(() => popupProgram?.dispose?.() ?? true);
      const childStops = children.map(child => stopChild(child, timeoutMs));
      const sessionStops = sessions.map(([id, session]) => Promise.resolve().then(() => {
        // Recheck at the mutating boundary, after pending microtasks. An
        // Android download ID may already represent a newer incarnation.
        if (!removeTorrentSession || torrentSessions?.get(id) !== session) return true;
        return removeTorrentSession(id);
      }));
      const borrowerStops = drains.map(drain => Promise.resolve().then(() => drain()));
      const all = Promise.allSettled([popupStop, programStop, ...childStops, ...sessionStops, ...borrowerStops]);
      let timer;
      const expired = new Promise(resolve => {
        timer = setTimeout(() => resolve(null), timeoutMs);
        timer.unref?.();
      });
      const results = await Promise.race([all, expired]);
      clearTimeout(timer);
      // A process can be spawned just after the shutdown snapshot and rejected
      // by registerMediaShutdownChild(). It is still tracked and being stopped;
      // never report shutdown complete while that exact child is unretired.
      const unretiredMediaChildCount = ownedMediaChildren.size;
      return {
        complete: Array.isArray(results) && results.every(value =>
          value.status === 'fulfilled' && value.value !== false && value.value?.complete !== false)
          && unretiredMediaChildCount === 0,
        childCount: children.length,
        registeredChildCount: tracked.length,
        unretiredMediaChildCount,
        confirmedChildren: Array.isArray(results) ? childStops.filter((_, i) =>
          results[i + 2]?.status === 'fulfilled' && results[i + 2].value === true).length : 0,
        sessionCount: sessions.length,
        borrowerDrainCount: drains.length,
        timedOut: !results,
      };
    })();
    return operation;
  };
}
