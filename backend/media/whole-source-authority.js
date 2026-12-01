// Staged product-relative adapter. Materializer copies into backend/media.
// The actual354 borrower and current probe supply authority; no new pool.
import { torrentSessions } from '../../server.js';
import { nativeCopyProbeGeneration } from './torrent-probe.js';
import { mediaAdmissionsClosed } from './media-shutdown.js';
import { acquireVerifiedHevcBorrower } from './verified-hevc-borrower.js';
import { captureWholeSourceBacking } from './whole-source-backing.js';
import { createWholeSourceReceiptAuthority } from './whole-source-receipt.js';

const authority=createWholeSourceReceiptAuthority({
  acquire:acquireVerifiedHevcBorrower,
  isSessionCurrent:session=>torrentSessions.get(session.id)===session,
  getNativeProbeGeneration:nativeCopyProbeGeneration,
  captureBacking:captureWholeSourceBacking,
  admissionsClosed:mediaAdmissionsClosed,
});
export const prepareVerifiedWholeSource=authority.prepare;
export const openVerifiedWholeSource=authority.open;
export const lookupVerifiedWholeSourceReceipt=authority.lookup;
