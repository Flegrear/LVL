// Preserve WebTorrent's normal disk store and verification path. Only admit
// an actual chunk put once storage has reserved room for it.
export function createStorageGuardedStore(BaseStore, { reserve }) {
  return class StorageGuardedStore extends BaseStore {
    put(index, buffer, callback = () => {}) {
      const refused = () => Object.assign(new Error("Device out of storage. Clear cached videos and retry."), {
        code: "ENOSPC",
      });
      Promise.resolve().then(() => reserve(buffer?.byteLength)).then(release => {
        if (typeof release !== "function") { callback(refused()); return; }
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
    }
  };
}
