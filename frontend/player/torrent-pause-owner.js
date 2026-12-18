const mediaOwnerUuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const mediaOwners = new WeakMap(), leaseFiles = new WeakMap();

export function torrentLeaseBoundToOtherFile(lease, fileIndex) {
  return Boolean(lease && leaseFiles.has(lease) && leaseFiles.get(lease) !== fileIndex);
}

// The HTTP borrower is distinct from the private acquisition credentials.
// Only the foreground selection mints it; decoder reopens reuse it.
export async function adoptTorrentMediaOwner(source, generation, {
  isCurrent, request = (...args) => fetch(...args),
} = {}) {
  const lease = source?.sessionLease, id = source?.sessionId, fileIndex = source?.fileIndex;
  if (source?.kind !== "torrent" || !lease || lease.id !== id || !lease.leaseToken || !lease.incarnation
    || !Number.isSafeInteger(fileIndex) || fileIndex < 0
    || !Number.isSafeInteger(generation) || generation < 0
    || typeof isCurrent !== "function" || !isCurrent()
    || torrentLeaseBoundToOtherFile(lease, fileIndex)) return false;
  const current = () => isCurrent() && source.sessionLease === lease
    && source.sessionId === id && source.fileIndex === fileIndex;
  const previous = mediaOwners.get(source);
  if (previous) return previous.lease === lease && previous.fileIndex === fileIndex
    && previous.id === id && previous.generation === generation && current();
  // Even a lost HTTP acknowledgement can leave this lease bound on the
  // server. Do not retarget it to a different file.
  leaseFiles.set(lease, fileIndex);
  const signal = AbortSignal.timeout(5000);
  try {
    const response = await request(`/api/torrents/${encodeURIComponent(id)}/media-owner`, {
      method: "POST", headers: { "Content-Type": "application/json" }, signal,
      body: JSON.stringify({ leaseToken: lease.leaseToken, incarnation: lease.incarnation, fileIndex, generation }),
    });
    if (!response.ok || signal.aborted || !current()) return false;
    const result = await response.json();
    if (signal.aborted || !current() || result?.generation !== generation
      || Object.keys(result).length !== 2 || typeof result.mediaOwner !== "string"
      || !mediaOwnerUuid.test(result.mediaOwner)) return false;
    Object.defineProperty(source, "mediaOwner", { value: result.mediaOwner });
    mediaOwners.set(source, Object.freeze({ lease, id, fileIndex, generation, mediaOwner: result.mediaOwner }));
    return true;
  } catch { return false; }
}

// Keep a legacy queryless route for callers without an adopted borrower.
// Never attach credentials to status, probes, event streams or internal GETs.
export function torrentMediaUrl(source, url) {
  const owner = mediaOwners.get(source);
  if (!owner) return source?.mediaOwner == null ? url : null;
  if (source.sessionLease !== owner.lease || source.sessionId !== owner.id
    || source.fileIndex !== owner.fileIndex || source.mediaOwner !== owner.mediaOwner
    || typeof url !== "string" || url.includes("#")) return null;
  const prefix = `/api/torrents/${encodeURIComponent(owner.id)}/files/${owner.fileIndex}/`;
  const split = url.indexOf("?");
  const path = split < 0 ? url : url.slice(0, split);
  const query = split < 0 ? "" : url.slice(split + 1);
  if (!path.startsWith(prefix)
    || !/^(?:stream|transcode|indexed|progressive\/window\/[^/?]+|remux-cache\/window)$/.test(path.slice(prefix.length))) return null;
  const params = new URLSearchParams(query);
  if (params.has("lease") || params.has("incarnation") || params.has("mediaOwner")) return null;
  return `${url}${url.includes("?") ? "&" : "?"}mediaOwner=${owner.mediaOwner}`;
}

// A finite reservation follows the adopted decoder, not the transfer-status
// polling lifecycle. The server alone decides deadline, expiry and rearm.
export function installTorrentPauseOwner(video, {
  owner, eligible, pauseEligible = eligible, resumeEligible = eligible, onAdopted, notify,
  request = (...args) => fetch(...args),
  schedule = setTimeout, cancel = clearTimeout, host = window,
} = {}) {
  if (video.__lvlRetireTorrentPause) return;
  let sequence = 0, observed = null, hold = null, tagged = null, awaitingAdoption = null, grace = null, pageHidden = false;
  let reattachment = null;
  const sameWork = (a, b) => Boolean(a && b && a.source === b.source && a.lease === b.lease
    && a.token === b.token && a.loadId === b.loadId && a.fileIndex === b.fileIndex
    && a.sourceOwner === b.sourceOwner);
  const same = (a, b) => Boolean(sameWork(a, b) && a.generation === b.generation
    && a.src === b.src && a.attachment === b.attachment && a.fileIndex === b.fileIndex);
  const current = ticket => {
    const live = owner();
    return live?.phase === "adopted" && same(ticket, live);
  };
  const retainedCurrent = ticket => {
    if (current(ticket)) return true;
    const assigned = ticket.reattached && owner(true);
    return assigned?.phase === "adopted" && same(ticket, assigned);
  };
  const clearGrace = () => { if (grace !== null) cancel(grace); grace = null; };
  const stopped = new WeakSet();
  function send(ticket, paused, { retiring = false } = {}) {
    const body = Object.freeze({
      leaseToken: ticket.lease.leaseToken, incarnation: ticket.lease.incarnation,
      fileIndex: ticket.fileIndex, sequence: ++sequence, paused,
    });
    const transition = { ticket, body };
    ticket.transition?.controller?.abort();
    ticket.transition = transition;
    const relevant = () => !pageHidden && hold === ticket && ticket.transition === transition && retainedCurrent(ticket);
    const deliver = async () => {
      for (let attempt = 0; attempt < (retiring ? 1 : 2); attempt++) {
        if (!retiring && !relevant()) return;
        const controller = new AbortController();
        transition.controller = controller;
        const timer = schedule(() => controller.abort(), 5000);
        let ambiguous = false;
        try {
          const response = await request(`/api/torrents/${encodeURIComponent(ticket.lease.id)}/pause`, {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body), signal: controller.signal, keepalive: retiring,
          });
          if (retiring || !relevant()) return;
          if (!response.ok) {
            // 4xx is a definite refusal, not an invitation to reacquire.
            if (response.status === 410) {
              stopped.add(ticket.lease);
              hold = null;
            }
            if (response.status >= 500) ambiguous = true;
            else {
              notify(paused ? "Pause protection was refused; downloaded video may expire. Resume or choose the source again."
                : "Pause protection could not be released. The server's bounded deadline still applies.");
              return;
            }
          } else {
            const result = await response.json();
            if (!relevant()) return;
            if (result?.sequence === body.sequence && result.paused === paused
                && Number.isFinite(result.expiresAt) && result.expiresAt > 0) {
              if (!paused) hold = null;
              return;
            }
            ambiguous = true;
          }
        } catch { ambiguous = true; }
        finally { cancel(timer); }
        if (!ambiguous || retiring || !relevant()) return;
      }
      if (relevant()) notify(paused ? "Could not confirm pause protection; downloaded video may expire."
        : "Could not confirm release of pause protection; the server's bounded deadline still applies.");
    };
    void deliver();
  }
  function retire() {
    clearGrace();
    tagged = null;
    observed = null;
    awaitingAdoption = null;
    reattachment = null;
    const ticket = hold;
    hold = null;
    if (ticket && !stopped.has(ticket.lease)) send(ticket, false, { retiring: true });
  }
  function retireStale() {
    if (!hold) return;
    if (current(hold)) hold.reattached = false;
    else {
      // currentSrc can temporarily still identify the outgoing decoder.
      // Only a synchronously transferred exact assignment may bridge that gap.
      if (!retainedCurrent(hold)) retire();
    }
  }
  function prepareReattachment(keepPaused) {
    retireStale();
    if (!keepPaused || !hold?.paused || pageHidden) { retire(); return; }
    clearGrace();
    tagged = null;
    observed = null;
    awaitingAdoption = null;
    reattachment = hold;
  }
  function finishReattachment() {
    if (!reattachment) return;
    const ticket = reattachment;
    reattachment = null;
    const next = owner(true);
    if (hold !== ticket || !ticket.paused || next?.phase !== "adopted"
      || !sameWork(ticket, next) || next.generation !== ticket.generation + 1
      || !next.attachment || next.attachment === ticket.attachment) {
      retire();
      return;
    }
    // Preserve the original sequence and pending acknowledgement. No new
    // pause request or deadline is created by a decoder replacement.
    Object.assign(ticket, next, { reattached: true });
  }
  function pause(ticket) {
    const live = owner();
    if (pageHidden || !same(ticket, live) || !pauseEligible() || !video.paused || stopped.has(ticket.lease)) return;
    if (live.phase === "pending") {
      // A real Pause on the already-installed decoder may precede its
      // enclosing selection's acceptance. Never POST before adoption.
      awaitingAdoption = ticket;
      return;
    }
    if (live.phase !== "adopted") return;
    awaitingAdoption = null;
    retireStale();
    if (hold?.paused) return;
    hold ||= { ...ticket };
    hold.paused = true;
    send(hold, true);
  }
  function resume() {
    clearGrace();
    awaitingAdoption = null;
    retireStale();
    const ticket = hold;
    if (ticket?.paused && !stopped.has(ticket.lease)) {
      if (!current(ticket)) { retire(); return; }
      ticket.paused = false;
      send(ticket, false);
    }
  }
  function observe() {
    retireStale();
    if (!pageHidden && !video.paused && eligible()) {
      // A paused seek can finish its muted preroll with newly requested
      // playing intent. A stable actual playing event revokes the hold.
      if (hold?.paused && resumeEligible()) resume();
      observed = owner();
    }
  }
  // Mark programmatic pause before the native event; only the actual ordinary
  // toggle is a user reservation. Other reasons (seek/error/suspend) are not.
  video.__lvlTorrentPauseReason = reason => {
    if (video.paused) return;
    clearGrace();
    const ticket = owner();
    tagged = { ticket, reason };
  };
  video.__lvlResumeTorrentPause = resume;
  video.__lvlRetireTorrentPause = retire;
  video.__lvlPrepareTorrentPauseAttachment = prepareReattachment;
  video.__lvlFinishTorrentPauseAttachment = finishReattachment;
  onAdopted?.(token => {
    const ticket = awaitingAdoption;
    awaitingAdoption = null;
    if (ticket?.token === token) pause(ticket);
  });
  video.addEventListener("playing", observe);
  video.addEventListener("timeupdate", observe); // identity only, never renewal traffic
  video.addEventListener("play", () => {
    if (video.paused || !resumeEligible()) return;
    tagged = null;
    resume();
    observe();
  });
  video.addEventListener("pause", () => {
    const tag = tagged;
    tagged = null;
    clearGrace();
    retireStale();
    const ticket = owner();
    if (!video.paused || !ticket || !pauseEligible()) return;
    if (tag) {
      if (tag.reason === "toggle-pause" && same(tag.ticket, ticket)) pause(ticket);
      return;
    }
    // Native/browser pause can precede MediaError. Require actual prior
    // playing ownership and the same stable decoder after the grace period.
    if (!same(observed, ticket)) return;
    grace = schedule(() => { grace = null; pause(ticket); }, 1000);
  });
  video.addEventListener("error", clearGrace);
  video.addEventListener("seeking", clearGrace);
  video.addEventListener("loadstart", retireStale);
  video.addEventListener("ended", retire);
  host.addEventListener("pagehide", () => { pageHidden = true; retire(); });
  host.addEventListener("pageshow", () => { pageHidden = false; });
}
