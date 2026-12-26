// Finding subtitles: languages, web search, files and imports.
import { parseSubtitle } from "../../shared/subtitles/subtitle-text.js";
import { verifiedSubtitleStreamReference } from "../../shared/subtitles/subtitle-identity.js";
import { mediaSourceOwnerKey } from "../../shared/subtitles/subtitle-stream.js";
import { escapeHtml } from "../ui/ui.js";
import { normalizeLearningLocale } from "../../shared/settings/language-settings.js";
import { empty, renderSubtitleWorkspace, state, uiLanguage } from "../../app.js";
import { persistPreferences } from "../app/saved-state.js";
import { $, $$, setToolStatus } from "../app/dom.js";
import { postJson } from "../app/http.js";
import { noteProblem, requestCode, durationBucket } from "../support/problem-report.js";
import { renderSettings } from "../settings/settings-page.js";
import {
  applyLanguagePreferencesToTracks, currentSourceTracks, episodeIdentity, languageName,
  normalizeCollectionTitle, normalizeTrackLanguage, preferredLanguagePair,
} from "./player-tracks.js";
import { ensureTrackRomanization, isRomanizableLanguage } from "./subtitle-display.js";
import {
  alignCurrentSubtitleSet, subtitleFingerprint, subtitleTimelineFit, syncTrackToBestReference,
} from "./subtitle-timing.js";
import { applySavedSubtitleSync, scheduleAudioSync } from "./audio-sync.js";
import { playbackLoadRequestId } from "./torrent-playback.js";
import {
  downloadExactSubtitleZipMember, showExactSubtitleZipChoices,
} from "./subtitle-zip-member-choice.js";

function subtitleSearchLanguages() {
  return preferredLanguagePair().join(",");
}

// Subtitle discovery uses its own saved language choice, including when opened
// with an automatic search. Learning preferences cannot override this field.
export function subtitleFinderLanguages() {
  return localStorage.getItem("lvl-subtitle-finder-languages") || "ES,EN";
}
export function parseSubtitleFinderLanguages(input) {
  const codes = [...new Set(String(input || "").toUpperCase().split(",").map((value) => value.trim()).filter(Boolean))];
  return codes.length > 0 && codes.length <= 4 && codes.every((code) => /^[A-Z]{2}$/.test(code)) ? codes : null;
}
export function syncSubtitleFinderLanguageChips() {
  const selected = new Set(parseSubtitleFinderLanguages($("#subtitle-language")?.value) || []);
  $$("#subtitle-web-dialog [data-subtitle-lang-toggle]").forEach((button) => {
    const active = selected.has(button.dataset.subtitleLangToggle);
    button.setAttribute("aria-pressed", String(active));
    button.classList.toggle("is-selected", active);
  });
}

export function saveSubtitlePreferences(apiKey, baseLanguage = state.baseLanguage, targetLanguage = state.targetLanguage, {
  wyzieKey = state.wyzieKey,
  subsourceKey = state.subsourceKey,
  subxKey = state.subxKey,
  baseLocale = state.baseLocale,
  targetLocale = state.targetLocale,
  interfaceLanguage = state.interfaceLanguage,
} = {}) {
  const previousTargetLanguage = state.targetLanguage;
  const previousBaseLanguage = state.baseLanguage;
  const previousLocales = `${state.targetLocale}|${state.baseLocale}`;
  state.subdlKey = String(apiKey || "").trim();
  state.wyzieKey = String(wyzieKey || "").trim();
  state.subsourceKey = String(subsourceKey || "").trim();
  state.subxKey = String(subxKey || "").trim();
  state.baseLanguage = String(baseLanguage || "EN").trim().toUpperCase() || "EN";
  state.targetLanguage = String(targetLanguage || "ES").trim().toUpperCase() || "ES";
  if (state.targetLanguage === state.baseLanguage) state.targetLanguage = state.baseLanguage === "EN" ? "ES" : "EN";
  state.baseLocale = normalizeLearningLocale(state.baseLanguage, baseLocale);
  state.targetLocale = normalizeLearningLocale(state.targetLanguage, targetLocale);
  state.interfaceLanguage = ["en", "es"].includes(interfaceLanguage) ? interfaceLanguage : "auto";
  uiLanguage.setLanguage(state.interfaceLanguage, state.baseLanguage);
  localStorage.setItem("blackline-base-locale", state.baseLocale);
  localStorage.setItem("blackline-target-locale", state.targetLocale);
  localStorage.setItem("blackline-interface-language", state.interfaceLanguage);
  localStorage.setItem("blackline-subdl-key", state.subdlKey);
  localStorage.setItem("blackline-wyzie-key", state.wyzieKey);
  localStorage.setItem("blackline-subsource-key", state.subsourceKey);
  localStorage.setItem("blackline-subx-key", state.subxKey);
  localStorage.setItem("blackline-base-language", state.baseLanguage);
  localStorage.setItem("blackline-target-language", state.targetLanguage);
  localStorage.setItem("blackline-subdl-languages", subtitleSearchLanguages());
  persistPreferences();
  applyLanguagePreferencesToTracks();
  renderSettings();
}

export async function handleSubtitleFiles(files) {
  const sourceAtSelection = state.currentSource;
  const loadAtSelection = playbackLoadRequestId;
  const owner = mediaSourceOwnerKey(sourceAtSelection);
  const current = () => state.currentSource === sourceAtSelection && playbackLoadRequestId === loadAtSelection
    && mediaSourceOwnerKey(state.currentSource) === owner;
  if (!owner) throw new Error("Play a video before adding subtitles.");
  let added = 0, duplicates = 0;
  const errors = [];
  for (const file of files) {
    if (!current()) return;
    try {
      if (!/\.(srt|vtt)$/i.test(file.name)) throw new Error("Choose an .srt or .vtt file.");
      if (file.size > 8 * 1024 * 1024) throw new Error("Subtitle file exceeds 8 MB.");
      let text;
      if (typeof file.arrayBuffer === "function") {
        const bytes = new Uint8Array(await file.arrayBuffer());
        if (!current()) return;
        if (bytes.byteLength > 8 * 1024 * 1024) throw new Error("Subtitle file exceeds 8 MB.");
        if (bytes[0] === 0xff && bytes[1] === 0xfe) text = new TextDecoder("utf-16le").decode(bytes);
        else if (bytes[0] === 0xfe && bytes[1] === 0xff) text = new TextDecoder("utf-16be").decode(bytes);
        else {
          try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
          catch { text = new TextDecoder("windows-1252").decode(bytes); }
        }
      } else text = await file.text();
      if (!current()) return;
      const label = file.name.replace(/\.(srt|vtt)$/i, "");
      const result = addSubtitleText(text, label, "", { activate: true });
      if (result.added) added += 1;
      else duplicates += 1;
    } catch (error) {
      if (!current()) return;
      errors.push(`${String(file.name).slice(0, 120)}: ${error.message || "Couldn't read subtitle"}`);
    }
  }
  if (!current()) return;
  renderSubtitleWorkspace();
  const message = [added ? `${added} subtitle file${added === 1 ? "" : "s"} added${state.subtitlesVisible ? "" : " (all captions are hidden)"}` : "",
    duplicates ? `${duplicates} duplicate subtitle file${duplicates === 1 ? "" : "s"} skipped` : "", ...errors].filter(Boolean).join(" · ");
  const status = $("#subtitle-file-status");
  if (status) { status.textContent = message; status.classList.toggle("is-error", errors.length > 0); }
  const mediaStatus = $("#media-status");
  if (mediaStatus && (duplicates || errors.length)) mediaStatus.textContent = message;
}

export function addSubtitleText(text, label, language = "", options = {}) {
  const id = `track-${crypto.randomUUID()}`;
  const cues = parseSubtitle(text, id);
  // An embedded track can have no lines in the part read so far (an opening,
  // a quiet scene); options.allowEmpty adds it anyway and later parts fill it.
  if (!cues.length && !options.allowEmpty) throw new Error("No SRT/VTT cues were found in that subtitle file.");
  const inferredLanguage = label.match(/(?:^|[._ -])(en|es|fr|de|it|pt|ja|jp|ko|zh|eng|spa|esp|jpn|spanish|español|latino|english)(?:$|[._ -])/i)?.[1] || "";
  const inferredCode = /^(?:esp|spanish|español|latino)$/i.test(inferredLanguage) ? "ES" : /^english$/i.test(inferredLanguage) ? "EN" : inferredLanguage;
  const knownLanguage = normalizeTrackLanguage(language) || normalizeTrackLanguage(inferredCode);
  const languageGuess = knownLanguage || `T${state.tracks.length + 1}`;
  const source = state.currentSource ? structuredClone(state.currentSource) : null;
  const sourceTag = source?.sourceTag || label;
  const fingerprint = subtitleFingerprint(cues);
  const embedded = options.origin === "embedded";
  const streamIndex = options.embeddedStreamIndex;
  if (embedded && (source?.kind !== "torrent" || !Number.isSafeInteger(streamIndex) || streamIndex < 0))
    throw new Error("Embedded subtitle stream identity is missing");
  // A fingerprint samples content; even identical complete windows can belong
  // to different container streams. Only external imports share this dedup
  // domain. Embedded windows are stitched by the exact file/stream owner.
  const duplicate = !embedded && cues.length && currentSourceTracks().find((track) => {
    if (track.origin === "embedded") return false;
    if (knownLanguage ? String(track.language || "").toUpperCase() !== languageGuess : !/^T\d+$/i.test(track.language) || track.label !== label) return false;
    return (track.fingerprint || subtitleFingerprint(track.cues)) === fingerprint;
  });
  if (duplicate) return { id: duplicate.id, added: false, duplicate: true, track: duplicate };
  const isPreferred = preferredLanguagePair().includes(languageGuess);
  const timelineFit = options.exactMedia ? { ratio: null, severeMismatch: false } : subtitleTimelineFit(cues);
  state.tracks.push({
    id,
    label,
    language: languageGuess,
    visible: Boolean(options.activate) || isPreferred,
    offsetMs: 0,
    syncMode: "constant",
    syncAnchors: [],
    cues,
    source,
    sourceTag,
    origin: String(options.origin || "external"),
    ...(embedded ? { embeddedStreamIndex: streamIndex,
      verifiedStreamReference: verifiedSubtitleStreamReference(source, streamIndex) } : {}),
    exactMedia: Boolean(options.exactMedia),
    provider: String(options.provider || ""),
    release: String(options.release || ""),
    matchScore: Number(options.matchScore) || 0,
    fingerprint,
    timelineRatio: timelineFit.ratio,
    timelineMismatch: timelineFit.severeMismatch,
    romanizationState: "idle",
  });
  const addedTrack = state.tracks.find((track) => track.id === id);
  if (!embedded && options.activate && state.subtitlesVisible) state.captionChoices?.record(state, { track: addedTrack, show: true }, currentSourceTracks());
  if (cues.length && !timelineFit.severeMismatch && currentSourceTracks().some((track) => track.id !== id && track.cues?.length)) {
    syncTrackToBestReference(addedTrack, { initial: true });
  }
  applySavedSubtitleSync(addedTrack);
  scheduleAudioSync(600);
  if (languageGuess === state.targetLanguage || !state.selectedTrackId) state.selectedTrackId = id;
  // More than two independently enabled caption overlays are supported.
  if (isRomanizableLanguage(languageGuess) && state.subtitleStyle.romanization !== false) void ensureTrackRomanization(addedTrack);
  if (timelineFit.severeMismatch) {
    $("#media-status").textContent = `These subtitles may be for a different cut: they cover ${Math.round((timelineFit.ratio || 0) * 100)}% of the video`;
  }

  return { id, added: true, duplicate: false, track: addedTrack };
}

function renderWebSubtitleResults(results) {
  const container = $("#subtitle-web-results");
  if (!results.length) {
    container.innerHTML = empty("No subtitles found", "");
    return;
  }
  container.innerHTML = results.map((result, index) => {
    const details = subtitleResultPresentation(result, index);
    const description = result.provider === "Subdivx" ? [String(result.release || "").replace(/\s+/g, " ").slice(0, 240), result.uploader ? `@${result.uploader}` : ""].filter(Boolean).join(" · ") : "";
    return `<div class="tool-result subtitle-result">
    <div class="tool-result-copy subtitle-result-copy">
      <strong>${escapeHtml(details.anime)}${details.season && details.episode ? ` S${details.season} E${details.episode}` : ""}</strong>
      <div class="subtitle-result-facts">
        <span><b>SOURCE</b>${escapeHtml(details.source)}</span>
        <span><b>SEASON</b>${escapeHtml(details.season || "—")}</span>
        <span><b>EPISODE</b>${escapeHtml(details.episode || "—")}</span>
        <span><b>LANGUAGE</b>${escapeHtml(details.language)}</span>
        ${Number.isSafeInteger(result.downloads) && result.downloads >= 0 ? `<span><b>DOWNLOADS</b>${escapeHtml(result.downloads.toLocaleString())}</span>` : ""}
      </div>
      ${description ? `<small>${escapeHtml(description)}</small>` : ""}
    </div>
    <button class="button subtitle-web-import" data-result-index="${index}">ADD</button>
  </div>`; }).join("");
  container.querySelectorAll(".subtitle-web-import").forEach((button) => button.addEventListener("click", () => importWebSubtitle(Number(button.dataset.resultIndex), button)));
}

function subtitleResultPresentation(result, index = 0) {
  const raw = [result?.label, result?.release, result?.matchedRelease, result?.matchedQuery].filter(Boolean).join(" ");
  const episodeMatch = raw.match(/\bS(\d{1,2})E(\d{1,3})\b/i) || raw.match(/\b(\d{1,2})x(\d{1,3})\b/i);
  const current = currentSubtitleSearchDefaults();
  const seasonNumber = Number(result?.season) || Number(episodeMatch?.[1]) || Number($("#subtitle-season")?.value) || Number(current.season) || 0;
  const episodeNumber = Number(result?.episode) || Number(episodeMatch?.[2]) || Number($("#subtitle-episode")?.value) || Number(current.episode) || 0;
  const anime = String(result?.title || $("#subtitle-query")?.value || current.query || state.currentSource?.title || `Subtitle ${index + 1}`).trim();
  const sourceTokens = [];
  const releaseTokenPattern = /\b(?:WEB[- .]?DL|WEBRIP|BDRIP|BLU[- .]?RAY|NF|NETFLIX|AMZN|AMAZON|CRUNCHYROLL|CR|HULU|DSNP|DISNEY\+?|HMAX|MAX|ATVP)\b/ig;
  for (const match of raw.matchAll(releaseTokenPattern)) {
    const value = String(match[0]).replace(/[ ._-]+/g, "").toUpperCase();
    if (value && !sourceTokens.includes(value)) sourceTokens.push(value);
  }
  const provider = String(result?.provider || "SUBTITLE").trim();
  const source = [provider, ...sourceTokens.slice(0, 3)].filter(Boolean).join(", ");
  return {
    anime,
    source,
    season: seasonNumber ? String(seasonNumber).padStart(2, "0") : "",
    episode: episodeNumber ? String(episodeNumber).padStart(2, "0") : "",
    language: String(result?.language || "—").toUpperCase(),
  };
}

function currentSubtitleSearchDefaults() {
  const source = state.currentSource || {};
  const episode = source.episode || episodeIdentity($("#media-title")?.textContent || "");
  const query = source.kind === "idle" ? "" : String(source.title || $("#media-title")?.textContent || "")
    .replace(/\s+\[[^\]]+\]\s*$/g, "")
    .replace(/\s+·\s+S\d{1,2}E\d{1,3}.*$/i, "")
    .trim();
  const codeMatch = episode?.code?.match(/^S(\d{2})E(\d{2,3})$/i);
  return {
    query,
    type: codeMatch ? "tv" : "movie",
    season: codeMatch ? Number(codeMatch[1]) : undefined,
    episode: codeMatch ? Number(codeMatch[2]) : undefined,
    aliases: Array.isArray(source.aliases) ? source.aliases : [],
    catalogId: source.catalogId || "",
  };
}

function subtitleFallbackQueries(primaryQuery) {
  const source = state.currentSource || {};
  const release = String(source.fileName || "")
    .replace(/\.[^.]+$/, "")
    .replace(/^\[[^\]]+\]\s*/, "")
    .replace(/\bS\d{1,2}E\d{1,3}\b.*$/i, "")
    .replace(/\s+-\s+\d{1,3}(?:v\d+)?\b.*$/i, "")
    .replace(/\[[^\]]+\]/g, " ")
    .replace(/[._]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return [...new Set([
    ...(Array.isArray(source.aliases) ? source.aliases : []),
    release,
  ].map((value) => String(value || "").trim()).filter((value) => value && value.toLowerCase() !== String(primaryQuery || "").toLowerCase()))].slice(0, 5);
}

function populateSubtitleSourceFilter() {
  const select = $("#subtitle-source-filter");
  if (!select) return;
  const options = [["all", "All sources"], ["opensubtitles", "OpenSubtitles"]];
  for (const [id, label, key] of [["subdl", "SubDL", state.subdlKey], ["wyzie", "Wyzie", state.wyzieKey], ["subsource", "SubSource", state.subsourceKey], ["subdivx", "Subdivx (ES)", state.subxKey]]) {
    if (String(key || "").trim()) options.push([id, label]);
  }
  select.innerHTML = options.map(([id, label]) => `<option value="${id}">${label}</option>`).join("");
  select.value = "all";
}

function populateSubtitleSearchFromCurrentSource() {
  const defaults = currentSubtitleSearchDefaults();
  populateSubtitleSourceFilter();
  $("#subtitle-language").value = subtitleFinderLanguages();
  syncSubtitleFinderLanguageChips();
  $("#subtitle-query").value = defaults.query;
  $("#subtitle-type").value = defaults.type;
  $("#subtitle-season").value = defaults.season || "";
  $("#subtitle-episode").value = defaults.episode || "";
  return defaults;
}

// Search results belong to the episode that requested them, even when a
// slower provider response arrives after a source change or another search.
let webSubtitleSearchRevision = 0;
let webSubtitleResultsSource = null;
const activeWebSubtitleImports = new Set();
const activeWebSubtitleButtons = new WeakMap();
let activeWebSubtitleMemberPicker = null;
let webSubtitleZipChoiceCancelledRevision = -1;

// Called by the actual playback intent owner before it publishes another
// source/load. This aborts outstanding HTTP requests and resolves any member
// choice without applying A's late subtitle to B or retaining a dead dialog.
export function retireWebSubtitleImports({ closeDialog = false } = {}) {
  for (const job of [...activeWebSubtitleImports]) job.cancel();
  activeWebSubtitleMemberPicker?.cancel();
  activeWebSubtitleMemberPicker = null;
  if (closeDialog) {
    const dialog = $("#subtitle-web-dialog");
    if (dialog?.open) dialog.close();
  }
}
function subtitleReleaseScore(result, sourceName) {
  const normalizedSource = normalizeCollectionTitle(sourceName || "").toLowerCase();
  const sourceTokens = new Set(normalizedSource
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length > 2));
  const candidate = `${result.release || ""} ${result.matchedRelease || ""} ${result.label || ""}`.toLowerCase();
  const candidateTokens = candidate.split(/[^a-z0-9]+/).filter((token) => token.length > 2);
  let score = candidateTokens.filter((token) => sourceTokens.has(token)).length;
  const compactSource = normalizedSource.replace(/[^a-z0-9]+/g, "");
  const compactCandidate = candidate.replace(/[^a-z0-9]+/g, "");
  if (compactSource.length >= 12 && (compactCandidate.includes(compactSource) || compactSource.includes(compactCandidate))) score += 14;
  if (result.matchedRelease || /filename|release/i.test(String(result.matchMode || ""))) score += 8;
  if (/bdrip/i.test(sourceName || "") && /bdrip/i.test(candidate)) score += 4;
  if (/bluray|blu-ray/i.test(sourceName || "") && /bluray|blu-ray/i.test(candidate)) score += 4;
  if (/web[- .]?dl|webrip/i.test(sourceName || "") && /web[- .]?dl|webrip/i.test(candidate)) score += 4;
  if (/1080p/i.test(sourceName || "") && /1080p/i.test(candidate)) score += 2;
  if (/720p/i.test(sourceName || "") && /720p/i.test(candidate)) score += 2;
  if (/\b(?:nf|netflix)\b/i.test(sourceName || "") && /\b(?:nf|netflix)\b/i.test(candidate)) score += 3;
  if (/\b(?:amzn|amazon)\b/i.test(sourceName || "") && /\b(?:amzn|amazon)\b/i.test(candidate)) score += 3;
  if (result.hearingImpaired) score -= 0.5;
  score += Math.min(2, Math.log10(Math.max(1, Number(result.downloads) || 1)) / 2);
  return score;
}

function bestSubtitleIndexesByLanguage(results, languageList) {
  const requested = languageList.split(",").map((value) => value.trim().toUpperCase()).filter(Boolean).slice(0, 4);
  const sourceName = state.currentSource?.fileName || state.currentSource?.title || "";
  return requested.map((languageCode) => {
    const candidates = results
      .map((result, index) => ({ result, index }))
      .filter(({ result }) => String(result.language || "").toUpperCase() === languageCode)
      .sort((a, b) => subtitleReleaseScore(b.result, sourceName) - subtitleReleaseScore(a.result, sourceName));
    return candidates[0]?.index;
  }).filter((index) => Number.isInteger(index));
}

function subtitleReport(problem = null) {
  const button = $("#subtitle-report-issue");
  if (button) button.hidden = !problem;
  if (problem) noteProblem({surface:"subtitles", ...problem});
}

async function performWebSubtitleSearch({ auto = false, forceBroad = false } = {}) {
  subtitleReport();
  const started = performance.now();
  const sourceAtSearch = state.currentSource;
  const searchRevision = ++webSubtitleSearchRevision;
  retireWebSubtitleImports();
  webSubtitleZipChoiceCancelledRevision = -1;
  const dialogAtSearch = $("#subtitle-web-dialog");
  const currentSearch = () => state.currentSource === sourceAtSearch
    && searchRevision === webSubtitleSearchRevision
    && (!dialogAtSearch || dialogAtSearch.open);
  const discardStaleSearch = () => {
    // Only clear this request's own outstanding progress message. A newer
    // request or unrelated UI update owns its message independently.
    if (searchRevision === webSubtitleSearchRevision
      && $("#subtitle-web-status")?.textContent === "Searching for subtitles…")
      setToolStatus("#subtitle-web-status", "");
  };
  const apiKey = state.subdlKey;
  const provider = $("#subtitle-source-filter")?.value || "all";
  const query = $("#subtitle-query").value.trim();
  const selected = parseSubtitleFinderLanguages($("#subtitle-language").value);
  if (!selected) {
    setToolStatus("#subtitle-web-status", "Select 1–4 languages using two-letter codes (for example ES,EN).", true);
    $("#subtitle-language").focus();
    return;
  }
  const language = selected.join(",");
  if (provider === "subdivx" && !selected.includes("ES")) {
    state.webSubtitleResults = [];
    $("#subtitle-web-results").innerHTML = "";
    setToolStatus("#subtitle-web-provider-status", "");
    setToolStatus("#subtitle-web-status", "Select ES to search.", true);
    return;
  }
  if (!auto) {
    localStorage.setItem("lvl-subtitle-finder-languages", language);
    $("#subtitle-language").value = language;
    syncSubtitleFinderLanguageChips();
  }
  const type = $("#subtitle-type").value;
  const season = Number($("#subtitle-season").value) || undefined;
  const episode = Number($("#subtitle-episode").value) || undefined;
  const catalogId = state.currentSource?.catalogId || "";
  setToolStatus("#subtitle-web-status", "Searching for subtitles…");
  setToolStatus("#subtitle-web-provider-status", "");
  $("#subtitle-web-results").innerHTML = "";
  try {
    const aliases = subtitleFallbackQueries(query);
    const data = await postJson("/api/subtitles/search", {
      provider,
      apiKey: ["all", "subdl"].includes(provider) ? apiKey : undefined,
      wyzieKey: ["all", "wyzie"].includes(provider) ? state.wyzieKey : undefined,
      subsourceKey: ["all", "subsource"].includes(provider) ? state.subsourceKey : undefined,
      subxKey: ["all", "subdivx"].includes(provider) && selected.includes("ES") ? state.subxKey : undefined,
      query,
      aliases,
      releaseQuery: state.currentSource?.fileName || "",
      language,
      type,
      season,
      episode,
      catalogId,
      animeFallback: type === "tv" && Boolean(aliases.length),
      forceBroad,
    });
    if (!currentSearch()) { discardStaleSearch(); return; }
    const subxFailure = data.providerFailures?.find?.(failure => failure.provider === "Subdivx");
    if (subxFailure) setToolStatus("#subtitle-web-provider-status", [401, 403].includes(subxFailure.status) ? "Subdivx: check the API key in Settings." : "Subdivx temporarily unavailable.", true);
    else if (provider === "subdivx" && Array.isArray(data.providers) && !data.providers.includes("Subdivx")) {
      setToolStatus("#subtitle-web-provider-status", "Subdivx: check the API key in Settings.", true);
    }
    const sourceName = state.currentSource?.fileName || state.currentSource?.title || "";
    state.webSubtitleResults = (data.results || []).slice().sort((a, b) => subtitleReleaseScore(b, sourceName) - subtitleReleaseScore(a, sourceName));
    webSubtitleResultsSource = sourceAtSearch;
    const count = state.webSubtitleResults.length;
    const failed = subxFailure || data.providerFailures?.[0];
    const notConfigured = provider === "subdivx" && Array.isArray(data.providers) && !data.providers.includes("Subdivx");
    if (failed || notConfigured || !count) {
      const status = failed?.status;
      subtitleReport({stage:"search",code:failed ? requestCode(null,status) : notConfigured ? "provider-not-configured" : "no-matches",
        provider: typeof failed?.provider === "string" ? failed.provider.toLowerCase() : provider,
        providerStatus:status, hasCatalogId:Boolean(catalogId), elapsed:durationBucket(performance.now()-started)});
    }
    setToolStatus("#subtitle-web-status", count ? "" : "No subtitles found");
    renderWebSubtitleResults(state.webSubtitleResults);
    if (auto && !state.webSubtitleResults.length) setToolStatus("#subtitle-web-status", `No ${languageName(language)} subtitles found for this video`, true);
    if (auto && state.webSubtitleResults.length) {
      const indexes = bestSubtitleIndexesByLanguage(state.webSubtitleResults, language);
      const added = [];
      for (const index of indexes) {
        if (!currentSearch()) { discardStaleSearch(); return; }
        const result = state.webSubtitleResults[index];
        if (currentSourceTracks().some((track) => track.language === String(result.language || "").toUpperCase())) continue;
        const imported = await importWebSubtitle(index, null, { quiet: true });
        if (webSubtitleZipChoiceCancelledRevision === searchRevision) return;
        if (!currentSearch()) { discardStaleSearch(); return; }
        if (imported) added.push(String(result.language || "").toUpperCase());
      }
      if (added.length && currentSourceTracks().filter((track) => track.cues?.length).length > 1) {
        const alignment = await alignCurrentSubtitleSet();
        if (!currentSearch() || alignment?.stale) { discardStaleSearch(); return; }
      }
      if (added.length && currentSearch()) setToolStatus("#subtitle-web-status", `Added ${added.map(languageName).join(" and ")} subtitles`);
    }
  } catch (error) {
    if (currentSearch()) {
      setToolStatus("#subtitle-web-status", error.message, true);
      const subxFailure = error.data?.providerFailures?.find?.(failure => failure.provider === "Subdivx");
      const failed = subxFailure || error.data?.providerFailures?.[0];
      subtitleReport({stage:"search",code:requestCode(error,failed?.status),provider:typeof failed?.provider === "string" ? failed.provider.toLowerCase() : provider,
        providerStatus:failed?.status,routeStatus:error?.status,hasCatalogId:Boolean(catalogId),elapsed:durationBucket(performance.now()-started)});
      if (subxFailure) setToolStatus("#subtitle-web-provider-status", [401, 403].includes(subxFailure.status) ? "Subdivx: check the API key in Settings." : "Subdivx temporarily unavailable.", true);
    }
    else discardStaleSearch();
  }
}

export async function searchWebSubtitles(event) {
  event.preventDefault();
  await performWebSubtitleSearch();
}

export async function changeSubtitleSourceFilter() {
  subtitleReport();
  // Retire results and imports before a different provider is selected, even
  // if the form is temporarily invalid. Changing source never auto-imports.
  webSubtitleSearchRevision += 1;
  retireWebSubtitleImports();
  state.webSubtitleResults = [];
  webSubtitleResultsSource = null;
  $("#subtitle-web-results").innerHTML = "";
  setToolStatus("#subtitle-web-status", "");
  setToolStatus("#subtitle-web-provider-status", "");
  if ($("#subtitle-query").value.trim()) await performWebSubtitleSearch();
}

export async function openSubtitleSearch({ auto = false } = {}) {
  subtitleReport();
  // Reopening the same dialog/source after a previous close is a new search
  // ownership epoch. A late old search must never populate this new session.
  webSubtitleSearchRevision += 1;
  retireWebSubtitleImports();
  const defaults = populateSubtitleSearchFromCurrentSource();
  const dialog = $("#subtitle-web-dialog");
  if (!dialog.open) dialog.showModal();
  if (!auto) {
    setToolStatus("#subtitle-web-status", "");
    setToolStatus("#subtitle-web-provider-status", "");
    return;
  }
  if (!state.subdlKey && !defaults.query) return;
  await performWebSubtitleSearch({ auto: true });
}

async function importWebSubtitle(index, button = null, { quiet = false } = {}) {
  const sourceAtSelection = state.currentSource;
  if (webSubtitleResultsSource !== sourceAtSelection) return false;
  const result = state.webSubtitleResults[index];
  if (!result) return false;
  const dialog = $("#subtitle-web-dialog");
  if (!dialog?.open) return false;
  // Two clicks on one result are competing owners. The later click retires
  // the first request/picker; its late HTTP response may not import twice.
  for (const active of [...activeWebSubtitleImports]) {
    if (active.result === result && active.source === sourceAtSelection)
      active.cancel();
  }
  const originalRequest = Object.freeze({
    apiKey: state.subdlKey, url: result.url, label: result.label,
  });
  const searchRevision = webSubtitleSearchRevision;
  const loadId = playbackLoadRequestId;
  const controller = new AbortController();
  const job = {
    controller, picker: null, result, source: sourceAtSelection,
    cancel() {
      job.picker?.cancel();
      controller.abort("Subtitle import owner retired");
    },
  };
  const current = () => !controller.signal.aborted && dialog.open
    && state.currentSource === sourceAtSelection
    && playbackLoadRequestId === loadId
    && webSubtitleSearchRevision === searchRevision
    && webSubtitleResultsSource === sourceAtSelection
    && state.webSubtitleResults[index] === result;
  activeWebSubtitleImports.add(job);
  if (button) activeWebSubtitleButtons.set(button, job);
  dialog.addEventListener("close", job.cancel, { signal: controller.signal });
  dialog.addEventListener("cancel", job.cancel, { signal: controller.signal });
  const previous = button?.textContent || "Add";
  if (button) {
    button.disabled = true;
    button.textContent = "Loading…";
  }
  try {
    const data = await downloadExactSubtitleZipMember({
      originalRequest,
      postDownload: (payload) => postJson("/api/subtitles/download", payload,
        { signal: controller.signal }),
      isCurrent: current,
      chooseMember: async (members, { changedArchive }) => {
        if (!current()) return null;
        activeWebSubtitleMemberPicker?.cancel();
        const picker = showExactSubtitleZipChoices({
          members, dialog, isCurrent: current, changedArchive,
          returnFocus: button,
        });
        job.picker = picker;
        activeWebSubtitleMemberPicker = picker;
        try {
          const selected = await picker.promise;
          if (selected === null && current())
            webSubtitleZipChoiceCancelledRevision = searchRevision;
          return selected;
        } finally {
          if (job.picker === picker) job.picker = null;
          if (activeWebSubtitleMemberPicker === picker)
            activeWebSubtitleMemberPicker = null;
        }
      },
    });
    if (!data || !current()) return false;
    const label = (data.filename || result.label || "Web subtitle").replace(/\.(srt|vtt)$/i, "");
    const added = addSubtitleText(data.text, label, data.language || result.language, {
      origin: "web",
      activate: !quiet,
      provider: result.provider || data.provider || "Web",
      release: result.release || result.matchedRelease || result.label || "",
      matchScore: subtitleReleaseScore(result, state.currentSource?.fileName || state.currentSource?.title || ""),
    });
    renderSubtitleWorkspace();
    if (!added.added) {
      if (button) button.textContent = "Already added";
      if (!quiet) setToolStatus("#subtitle-web-status", "Subtitle already added");
      return false;
    }
    if (button) button.textContent = "Added";
    if (!quiet) setToolStatus("#subtitle-web-status", "Subtitle added");
    return true;
  } catch (error) {
    // Auto-search also needs to disclose a broken/changed ZIP contract; it
    // must not silently discard ZIP results while treating the provider as
    // though it returned no selectable subtitle.
    if (current() && (!quiet || /ZIP|archive|member/i.test(String(error?.message || "")))) {
      setToolStatus("#subtitle-web-status", error.message, true);
      subtitleReport({stage:"import",code:requestCode(error),routeStatus:error?.status,provider:typeof result.provider === "string" ? result.provider.toLowerCase() : undefined});
    }
    return false;
  } finally {
    activeWebSubtitleImports.delete(job);
    job.cancel();
    // Keep the already-Added marker for the exact chosen result, but undo a
    // retired/cancelled Loading state without changing another source's UI.
    if (button && activeWebSubtitleButtons.get(button) === job) {
      activeWebSubtitleButtons.delete(button);
      if (button.textContent === "Loading…") {
        button.disabled = false;
        button.textContent = previous;
      }
    }
  }
}
