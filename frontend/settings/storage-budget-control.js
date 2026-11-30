const GiB = 1024 ** 3;
// Round inward, never advertise a budget that the byte-level API rejects.
export function playerBudgetControl(report) {
  const range = report?.ranges?.playerBytes;
  const cap = report?.disk?.playerBudgetMaxBytes;
  if (!Number.isSafeInteger(cap) || cap < 0 || !Number.isFinite(range?.min))
    return { min: 0, max: 0, value: 0, disabled: true };
  const max = Math.floor(cap / GiB * 100) / 100;
  const min = Math.min(max, Math.ceil(Math.max(0, range.min) / GiB * 100) / 100);
  const value = Math.max(Math.min(min, max), Math.min(max,
    Math.floor((Number(report?.limits?.playerBytes) || 0) / GiB * 100) / 100));
  return { min, max, value, disabled: max <= 0 || range.min > cap };
}

export function validPlayerBudgetGB(value, control) {
  return !control.disabled && Number.isFinite(value) && value >= control.min && value <= control.max;
}
