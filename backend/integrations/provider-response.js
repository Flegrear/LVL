import { readBoundedResponse, discardResponseBody } from "../comics/response-body.js";

const RESPONSE_BYTES = 8 * 1024 * 1024;
const ERROR_BYTES = 16 * 1024;
const MAX_PENDING = 32;

// Count running and waiting operations, including rate-limit retries. A
// refusal never joins the queue, and an owner retires only after settlement.
export function createProviderQueue(provider) {
  let tail = Promise.resolve();
  let pending = 0;
  return (work) => {
    if (pending >= MAX_PENDING) return Promise.reject(Object.assign(
      new Error(provider + " is busy. Retry shortly."), { statusCode: 503 }));
    pending++;
    const run = tail.then(work).finally(() => { pending--; });
    tail = run.catch(() => {});
    return run;
  };
}

export async function readProviderJson(response, provider) {
  const tooLarge = provider + " returned an oversized response";
  const invalid = provider + " returned invalid JSON";
  try {
    const bytes = await readBoundedResponse(response, response.ok ? RESPONSE_BYTES : ERROR_BYTES, tooLarge);
    const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(invalid);
    return value;
  } catch (error) {
    // Preserve existing HTTP-status handling on errors, but never treat an
    // invalid successful response as an authoritative empty result.
    if (!response.ok) return null;
    throw Object.assign(new Error(error.message === tooLarge ? tooLarge : invalid), { statusCode: 502 });
  }
}

export { discardResponseBody };
