// Backend-only adapter. Intentionally not imported by any request handler.
import { torrentSessions } from '../../server.js';
import { nativeCopyProbeGeneration } from './torrent-probe.js';
import { registerTorrentSourceRetirement, retireTorrentSourceBorrower } from '../torrents/torrent-sessions.js';
import { acquireVerifiedCompleteSourceReadLease } from './verified-complete-source-read-lease.js';
import { createVerifiedHevcBorrowerFactory } from './verified-hevc-borrower-factory.js';

export const acquireVerifiedHevcBorrower = createVerifiedHevcBorrowerFactory({
  acquire: acquireVerifiedCompleteSourceReadLease,
  isSessionCurrent: session => torrentSessions.get(session.id) === session,
  getNativeProbeGeneration: nativeCopyProbeGeneration,
  register: registerTorrentSourceRetirement,
  retire: retireTorrentSourceBorrower,
});
