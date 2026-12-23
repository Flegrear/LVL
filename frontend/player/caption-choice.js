// Caption visibility is an explicit multi-selection, not the learning-language
// pair or the track used to make cards. Store identities, never subtitle text.
import { mediaSourceOwnerKey } from "../../shared/subtitles/subtitle-stream.js";
import { verifiedSubtitleStreamReference } from "../../shared/subtitles/subtitle-identity.js";

const KEY = "lvl-caption-choices-v1";
const MAX_FILES = 80, MAX_TRACKS = 32;
const clean = value => String(value || "").trim().toLowerCase().slice(0, 120);
const aliases = { eng: "en", spa: "es", fra: "fr", fre: "fr", deu: "de", ger: "de", ita: "it", por: "pt", jpn: "ja", kor: "ko", zho: "zh", chi: "zh", rus: "ru", nld: "nl", dut: "nl", pol: "pl", tur: "tr" };
const language = value => { const v = clean(value); return aliases[v] || v; };
const owner = source => { const key = mediaSourceOwnerKey(source); return /^torrent:[0-9a-f]{40}:\d+$/.test(key) ? key : ""; };
const stream = value => (typeof value === "number" || typeof value === "string" && /^\d+$/.test(value)) && Number.isSafeInteger(+value) && +value >= 0 ? +value : null;
function describe(meta) {
  const index = stream(meta?.streamIndex);
  if (index === null || meta?.textBased !== true) return null;
  const title = clean(meta.title), lang = language(meta.language);
  const role = meta.forced === true || meta.isForced === true || Number(meta.disposition?.forced) === 1 ? "forced"
    : /\bcommentary\b/.test(title) ? "commentary"
    : /\b(?:sdh|cc|hearing.impaired)\b/.test(title) || Number(meta.disposition?.hearing_impaired) === 1 ? "sdh"
    : /\b(?:signs|songs|lyrics|karaoke)\b/.test(title) && !/\b(?:full|complete|dialogue|main|sign language)\b/.test(title) ? "signs" : "dialogue";
  return { index, lang, role, title };
}
const validStream = d => d && (d.index === null || Number.isSafeInteger(d.index) && d.index >= 0)
  && [d.lang, d.role, d.title].every(v => typeof v === "string" && v.length <= 120);
const valid = p => p && typeof p.off === "boolean" && Array.isArray(p.streams) && p.streams.length <= MAX_TRACKS
  && p.streams.every(validStream) && Array.isArray(p.external) && p.external.length <= MAX_TRACKS
  && p.external.every(id => typeof id === "string" && id.length <= 120);

// Exact files use their verified container stream index; catalogue reordering
// cannot change it. An automatic, already-validated same-episode replacement
// is a different file. Only match language/role, never reuse the other index.
function resolve(descriptor, metas) {
  if (descriptor.index !== null) {
    const same = metas.filter(m => stream(m.streamIndex) === descriptor.index);
    const d = same.length === 1 && describe(same[0]);
    return d && d.lang === descriptor.lang && d.role === descriptor.role ? same[0] : null;
  }
  if (!descriptor.lang || descriptor.lang === "und") return null;
  const candidates = metas.filter(meta => { const d = describe(meta); return d && d.lang === descriptor.lang && d.role === descriptor.role; });
  const titles = descriptor.title ? candidates.filter(meta => clean(meta.title) === descriptor.title) : [];
  const result = titles.length === 1 ? titles[0] : candidates.length === 1 ? candidates[0] : null;
  return result && metas.filter(m => stream(m.streamIndex) === stream(result.streamIndex)).length === 1 ? result : null;
}

export function createCaptionChoices(storage) {
  const saved = new Map(), transient = new WeakMap();
  let writable = true;
  try {
    const raw = storage?.getItem(KEY);
    if (raw) {
      const doc = JSON.parse(raw);
      if (doc.v !== 1 || !Array.isArray(doc.files)) writable = false;
      else for (const entry of doc.files.slice(-MAX_FILES)) {
        if (Array.isArray(entry) && /^torrent:[0-9a-f]{40}:\d+$/.test(entry[0]) && valid(entry[1])) saved.set(entry[0], entry[1]);
      }
    }
  } catch { writable = false; }
  const get = source => source && (saved.get(owner(source)) || transient.get(source));
  function put(source, value) {
    const k = owner(source);
    if (!k) { transient.set(source, value); return; }
    saved.delete(k); saved.set(k, value);
    if (saved.size > MAX_FILES) saved.delete(saved.keys().next().value);
    if (writable) { try { storage?.setItem(KEY, JSON.stringify({ v: 1, files: [...saved] })); } catch { /* keep session intent */ } }
  }
  const targets = (choice, media) => {
    const metas = (media?.subtitleTracks || []).filter(m => m?.textBased === true);
    return choice?.off ? [] : [...new Set((choice?.streams || []).map(d => resolve(d, metas)).filter(Boolean))];
  };
  const metaFor = (t, probe) => {
    const i = stream(t?.embeddedStreamIndex), matches = (probe?.subtitleTracks || []).filter(m => m?.textBased === true && stream(m.streamIndex) === i);
    return i !== null && matches.length === 1 ? matches[0] : null;
  };
  function record(state, action, tracks) {
    const source = state.currentSource;
    if (!source) return;
    const prior = get(source), probe = state.currentMediaProbe;
    const meta = action.meta || metaFor(action.track, probe), desc = describe(meta);
    const show = action.show === true;
    const reset = show && (!state.subtitlesVisible || prior?.off);
    // Snapshot existing *user* overlays. A provisional startup default must
    // yield to the first explicit embedded Show, but two explicit Shows stack.
    let streams = reset ? [] : [...(prior?.streams || [])];
    let external = reset ? [] : [...(prior?.external || [])];
    if (!prior && !reset) for (const t of tracks) {
      if (!t.visible) continue;
      if (desc && show && t.implicitCaptionDefault && t.embeddedStreamIndex !== desc.index) { t.visible = false; continue; }
      if (t.origin !== "embedded") { if (t.id) external.push(t.id); continue; }
      const existing = describe(metaFor(t, probe)); if (existing) streams.push(existing);
    }
    if (desc) {
      streams = streams.filter(d => d.index !== desc.index && resolve(d, probe?.subtitleTracks || []) !== meta);
      if (show) streams.push(desc);
    } else if (action.track?.origin !== "embedded" && action.track?.id) {
      external = external.filter(id => id !== action.track.id);
      if (show) external.push(action.track.id);
    }
    const choice = { off: action.off === true || !show && (prior?.off || !state.subtitlesVisible) || false,
      streams: streams.slice(-MAX_TRACKS), external: [...new Set(external)].slice(-MAX_TRACKS) };
    put(source, choice);
  }
  return {
    get, targets, record,
    // Only the recovery caller passes this through the exact saved Library
    // selection; normal navigation never inherits another file's languages.
    captureRecovery(source) {
      const p = get(source); return p && { off: p.off, streams: p.streams.map(d => ({ ...d, index: null })), external: [] };
    },
    adoptRecovery(source, p) { if (source && !get(source) && valid(p)) put(source, p); },
    restore(state, tracks) {
      const p = get(state.currentSource); if (!p) return false;
      // A different file can have its own explicit Off selection. Reopening
      // this file restores its on/off intent as well as which rows are shown.
      state.subtitlesVisible = !p.off;
      // Probe is not installed at adoption. Exact owner + index + track
      // language suffices for already attached rows; new imports use targets.
      const counts = new Map();
      for (const t of tracks) if (t.origin === "embedded") counts.set(t.embeddedStreamIndex, 1 + (counts.get(t.embeddedStreamIndex) || 0));
      for (const t of tracks) t.visible = !p.off && (t.origin === "embedded"
        ? counts.get(t.embeddedStreamIndex) === 1 && this.rowMatches(state.currentSource, t, t.embeddedStreamIndex) && p.streams.some(d => d.index !== null && d.index === stream(t.embeddedStreamIndex) && (!d.lang || d.lang === language(t.language)))
        : p.external.includes(t.id));
      return true;
    },
    rowMatches(source, row, index) {
      const expected = verifiedSubtitleStreamReference(source, index), r = row.verifiedStreamReference;
      return stream(index) !== null && (!r || !!expected && r.schema === expected.schema && r.mediaOwner === expected.mediaOwner && r.streamIndex === expected.streamIndex);
    },
    allowed(source, probe, meta) {
      const p = get(source); if (!p) return undefined;
      return targets(p, probe).some(t => stream(t.streamIndex) === stream(meta?.streamIndex));
    },
  };
}
