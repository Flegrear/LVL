// Only structured storage failures authorize the destructive recovery option.
export function isDeviceOutOfStorage(value) {
  return value?.errorCode === "device_out_of_storage" || value?.code === "device_out_of_storage"
    || value?.data?.code === "device_out_of_storage" || value?.data?.error === "device_out_of_storage";
}

export function storageRecoveryCanRetry(result, requiredFileBytes = null) {
  const free = result?.report?.disk?.playerFreeBytes;
  // The backend reserves the last 256 MiB for non-cache writes.
  if (!Number.isFinite(free) || free <= 256 * 1024 ** 2) return false;
  if (Number.isFinite(requiredFileBytes) && requiredFileBytes > 0) {
    // A fresh server report clamps the configured budget to actual capacity.
    // Do not automatically reacquire a known video that cannot fit that limit.
    const budget = result?.report?.limits?.playerBytes;
    const used = result?.report?.player?.usedBytes;
    // A failed clear may leave other protected downloads. A fresh full-source
    // retry must fit alongside them and preserve the physical disk reserve.
    if (!Number.isSafeInteger(used) || used < 0 || !Number.isFinite(budget)
      || budget - used < requiredFileBytes || free - 256 * 1024 ** 2 < requiredFileBytes) return false;
  }
  return true;
}
