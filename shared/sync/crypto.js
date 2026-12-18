// Encryption of sync files, so the storage (GitHub, Google Drive, a folder) only sees file
// names and sizes. WebCrypto only, so the same code runs in Node, browsers and the phone app.
// - The key comes from the user's passphrase: PBKDF2-SHA-256, 600,000 rounds (OWASP's
//   2023 figure), a random 16-byte salt kept in lvl-sync.json. Kept with the settings, so
//   stronger settings later only need a new lvl-sync.json.
// - Each file is AES-256-GCM with a random 12-byte IV. The file's path is authenticated too,
//   so a file can't be swapped for another one.
// - lvl-sync.json holds a check value, so a wrong passphrase is told apart from damaged files.
const subtle = () => {
  if (!globalThis.crypto?.subtle) throw new Error("This device can't encrypt (WebCrypto is unavailable)");
  return globalThis.crypto.subtle;
};
export const KDF_DEFAULTS = Object.freeze({ name: "PBKDF2-SHA-256", iterations: 600_000 });
const MAX_KDF_ITERATIONS = 2_000_000;
const CHECK_TEXT = "lvl-sync passphrase check";
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function toBase64(bytes) {
  let text = "";
  for (let at = 0; at < bytes.length; at += 0x8000) text += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return btoa(text);
}
export function fromBase64(text) {
  const raw = atob(String(text || ""));
  const bytes = new Uint8Array(raw.length);
  for (let at = 0; at < raw.length; at += 1) bytes[at] = raw.charCodeAt(at);
  return bytes;
}

export function newKdfSettings({ iterations = KDF_DEFAULTS.iterations } = {}) {
  return { name: KDF_DEFAULTS.name, iterations, salt: toBase64(globalThis.crypto.getRandomValues(new Uint8Array(16))) };
}

export function validateKdf(kdf) {
  const fail = () => Object.assign(new Error("Unsupported sync encryption settings; update LVL or recover with the original compatible build"), {
    code: "sync_encryption_settings", status: 409,
  });
  if (kdf?.name !== KDF_DEFAULTS.name || !Number.isSafeInteger(kdf.iterations)
    || kdf.iterations < 100_000 || kdf.iterations > MAX_KDF_ITERATIONS
    || typeof kdf.salt !== "string" || kdf.salt.length > 88
    || !/^[A-Za-z0-9+/]+={0,2}$/.test(kdf.salt)) throw fail();
  let salt;
  try { salt = fromBase64(kdf.salt); } catch { throw fail(); }
  if (salt.length < 16 || salt.length > 64 || toBase64(salt) !== kdf.salt) throw fail();
  return salt;
}

// The key as 32 bytes: kept with this device's sync settings, so a restart doesn't ask for
// the passphrase again (the passphrase itself is never stored).
export async function deriveKeyBytes(passphrase, kdf, { existing = false } = {}) {
  if (typeof passphrase !== "string") throw new Error("The sync passphrase must have at least 8 characters");
  const normalized = passphrase.normalize("NFC");
  // Creation enforces the actual secret fed to PBKDF2. Older encrypted repos
  // must remain unlockable even if their original phrase predated this check.
  if (!existing && Array.from(normalized).length < 8)
    throw new Error("The sync passphrase must have at least 8 characters");
  const salt = validateKdf(kdf);
  const base = await subtle().importKey("raw", encoder.encode(normalized), "PBKDF2", false, ["deriveBits"]);
  return new Uint8Array(await subtle().deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: kdf.iterations }, base, 256));
}

export const importKeyBytes = (bytes) => subtle().importKey("raw", bytes, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
export const deriveKey = async (passphrase, kdf) => importKeyBytes(await deriveKeyBytes(passphrase, kdf));

// file: the path inside the sync storage, like "changes/d-4k2m9x7q1z/000001.json".
export async function encryptText(key, file, text) {
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const data = new Uint8Array(await subtle().encrypt({ name: "AES-GCM", iv, additionalData: encoder.encode(file) }, key, encoder.encode(text)));
  return JSON.stringify({ v: 1, iv: toBase64(iv), data: toBase64(data) });
}

export async function decryptText(key, file, stored) {
  const notSync = (message) => Object.assign(new Error(message), { code: "not-sync-file" });
  let box;
  try { box = JSON.parse(stored); } catch { throw notSync(`${file} isn't a sync file`); }
  if (box?.v !== 1 || typeof box.iv !== "string" || typeof box.data !== "string") throw notSync(`${file} isn't an encrypted sync file`);
  try {
    const plain = await subtle().decrypt({ name: "AES-GCM", iv: fromBase64(box.iv), additionalData: encoder.encode(file) }, key, fromBase64(box.data));
    return decoder.decode(plain);
  } catch {
    throw Object.assign(new Error(`${file} couldn't be decrypted (damaged, or moved from another file)`), { code: "decrypt-failed" });
  }
}

// The check value kept in lvl-sync.json, and its test on another device.
export const makeCheck = (key) => encryptText(key, "lvl-sync.json", CHECK_TEXT);
export async function passphraseMatches(key, check) {
  try { return (await decryptText(key, "lvl-sync.json", check)) === CHECK_TEXT; } catch { return false; }
}
