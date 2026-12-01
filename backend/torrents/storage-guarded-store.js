// Preserve WebTorrent's normal disk store and verification path. Only admit
// an actual chunk put once storage has reserved room for it.
//
// A refused put first asks `reclaim(bytes)` to make room (it runs outside the
// write admission queue, so a store being disposed for space cannot wait on
// this put), then tries again. Only a put still refused after RECLAIM_ATTEMPTS
// fails with ENOSPC, which ends the torrent: the player's fallback.
export const RECLAIM_ATTEMPTS = 5;

export function createStorageGuardedStore(BaseStore, { reserve, reclaim = null }) {
  return class StorageGuardedStore extends BaseStore {
    put(index, buffer, callback = () => {}) {
      const refused = () => Object.assign(new Error("Device out of storage. Clear cached videos and retry."), {
        code: "ENOSPC",
      });
      const attempt = (reclaims) => Promise.resolve().then(() => reserve(buffer?.byteLength)).then(release => {
        if (typeof release !== "function") {
          if (typeof reclaim !== "function" || reclaims >= RECLAIM_ATTEMPTS) { callback(refused()); return; }
          Promise.resolve().then(() => reclaim(buffer?.byteLength))
            .then(() => attempt(reclaims + 1), () => callback(refused()));
          return;
        }
        let finished = false;
        const finish = error => {
          if (finished) return;
          finished = true;
          release();
          if (error) callback(error);
          else callback(null);
        };
        try { super.put(index, buffer, finish); }
        catch (error) { finish(error); }
      }, () => callback(refused()));
      attempt(0);
    }
  };
}
