// Desktop Comics > Updates: one chronological, read-only release feed.
// The parent /comics tab owner mounts this module on entry and calls teardown
// synchronously on tab/route changes. No timers or background subscriptions.
import { escapeHtml, refreshImages } from "../ui/ui.js";
import { t } from "../ui/ui-i18n.js";
import { sourceLanguages } from "./comics-sources.js";

const CSS = "/frontend/comics/desktop-comics-updates.css";
const PAGE_SIZE = 24;
const escaped = (value) => escapeHtml(String(value ?? ""));

function ensureCss(doc) {
  if (doc.querySelector(`link[rel="stylesheet"][href="${CSS}"]`)) return;
  const link = doc.createElement("link");
  link.rel = "stylesheet";
  link.href = CSS;
  link.dataset.desktopComicsUpdates = "true";
  doc.head?.append(link);
}

function dateKey(date) {
  const year = date.getFullYear();
  return `${year}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function groupFor(value, now, lang) {
  const date = Number(value);
  if (!Number.isFinite(date) || date <= 0) return { key: "unknown", label: t("Date unknown") };
  const when = new Date(date);
  if (!Number.isFinite(when.getTime())) return { key: "unknown", label: t("Date unknown") };
  const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const yesterday = new Date(midnight);
  yesterday.setDate(yesterday.getDate() - 1);
  const key = dateKey(when);
  if (key === dateKey(midnight)) return { key, label: t("Today") };
  if (key === dateKey(yesterday)) return { key, label: t("Yesterday") };
  const label = new Intl.DateTimeFormat(lang || undefined, {
    weekday: "short", month: "short", day: "numeric", year: "numeric",
  }).format(when);
  return { key, label };
}

function renderRows(items, state, doc) {
  const today = new Date();
  const lang = doc.documentElement.lang;
  let out = "";
  for (const item of items) {
    const entry = item?.entry;
    const work = entry?.work;
    const id = String(entry?.id || "");
    if (!/^((?:anilist-[1-9]\d{0,9})|(?:local-[0-9a-f]{12}))$/.test(id) || !work?.title) continue;
    const group = groupFor(item?.chapter?.publishedAt, today, lang);
    if (group.key !== state.previousGroup) {
      state.previousGroup = group.key;
      out += '<h3 class="desktop-comics-timeline-day">' + escaped(group.label) + "</h3>";
    }
    const chapter = item.chapter || {};
    const number = chapter.chapter === null || chapter.chapter === undefined || chapter.chapter === ""
      ? t("New chapter") : t("Chapter {number}", { number: chapter.chapter });
    const context = [number, chapter.title && chapter.title !== number ? chapter.title : "",
      chapter.source || ""].filter(Boolean).join(" · ");
    const cover = String(work.cover || entry.cover || "");
    out += '<button type="button" class="desktop-comics-timeline-row" data-comics-open="'
      + escaped(id) + '" aria-label="' + escaped(work.title + " · " + context) + '">'
      + '<span class="desktop-comics-timeline-cover">'
      + (cover ? '<img src="' + escaped(cover) + '" alt="" width="36" height="48" decoding="async" loading="lazy">' : "")
      + '</span><span class="desktop-comics-timeline-copy"><strong class="desktop-comics-timeline-title">'
      + escaped(work.title) + '</strong><span class="desktop-comics-timeline-chapter">'
      + escaped(context || number) + "</span></span></button>";
  }
  return out;
}

export function mountDesktopComicsUpdates(holder, ctx, { isCurrent = () => true } = {}) {
  if (!holder) return () => {};
  const doc = holder.ownerDocument;
  const win = doc.defaultView;
  ensureCss(doc);
  const lifecycle = new AbortController();
  let disposed = false;
  let observer = null;
  let inFlight = null;
  let generation = 0;
  const state = { previousGroup: "", page: 1, hasMore: true, loading: false,
    count: 0, snapshotAt: null, refreshNext: false };
  const active = () => !disposed && holder.isConnected && isCurrent();

  holder.innerHTML = '<section class="desktop-comics-timeline" aria-label="' + escaped(t("Updates")) + '">'
    + '<header class="desktop-comics-timeline-tools"><h2>' + escaped(t("Chapter updates")) + '</h2>'
    + '<button type="button" class="ui-btn ui-btn--secondary ui-btn--sm" data-timeline-refresh>' + escaped(t("Refresh")) + '</button></header>'
    + '<p class="desktop-comics-timeline-status" role="status" aria-live="polite"></p>'
    + '<div class="desktop-comics-timeline-list"></div>'
    + '<button type="button" class="desktop-comics-timeline-retry" data-timeline-retry hidden>'
    + escaped(t("Try again")) + '</button>'
    + '<button type="button" class="desktop-comics-timeline-more" data-timeline-more hidden>'
    + escaped(t("Load more")) + '</button>'
    + '<span class="desktop-comics-timeline-sentinel" aria-hidden="true"></span></section>';
  const list = holder.querySelector(".desktop-comics-timeline-list");
  const status = holder.querySelector(".desktop-comics-timeline-status");
  const retry = holder.querySelector("[data-timeline-retry]");
  const more = holder.querySelector("[data-timeline-more]");
  const sentinel = holder.querySelector(".desktop-comics-timeline-sentinel");

  function note(text, error = false) {
    status.textContent = text || "";
    status.classList.toggle("is-error", error);
    status.hidden = !text;
  }
  function reset({ refresh = false } = {}) {
    generation++;
    inFlight?.abort();
    inFlight = null;
    state.previousGroup = "";
    state.page = 1;
    state.hasMore = true;
    state.loading = false;
    state.count = 0;
    state.snapshotAt = null;
    state.refreshNext = refresh;
    list.replaceChildren();
    retry.hidden = true;
    more.hidden = true;
    note(t("Loading…"));
  }
  async function loadNext() {
    if (!active() || state.loading || !state.hasMore) return;
    state.loading = true;
    const token = generation;
    const request = new AbortController();
    inFlight = request;
    more.hidden = true;
    retry.hidden = true;
    if (!state.count) note(t("Loading…"));
    try {
      const langs = sourceLanguages(ctx.preferences?.() || {}, {});
      const params = new URLSearchParams({ feed: "timeline", page: String(state.page),
        limit: String(PAGE_SIZE), langs: langs.join(",") });
      if (state.refreshNext) params.set("refresh", "1");
      const response = await fetch("/api/comics/updates?" + params, {
        signal: typeof AbortSignal.any === "function" && typeof AbortSignal.timeout === "function"
          ? AbortSignal.any([request.signal, AbortSignal.timeout(55_000)]) : request.signal,
        headers: { Accept: "application/json" },
      });
      const payload = await response.json().catch(() => null);
      if (!response.ok) throw Error(payload?.error || t("Couldn't load chapter updates."));
      if (!payload || payload.feed !== "timeline" || !Array.isArray(payload.items))
        throw Error(t("Couldn't read chapter updates."));
      if (!active() || token !== generation) return;
      if (state.snapshotAt !== null && state.snapshotAt !== payload.snapshotAt)
        throw Error(t("Chapter releases changed. Refresh the list to continue."));
      state.snapshotAt = payload.snapshotAt ?? null;
      state.refreshNext = false;
      const html = renderRows(payload.items, state, doc);
      if (html) {
        list.insertAdjacentHTML("beforeend", html);
        refreshImages(list);
      }
      state.count += payload.items.length;
      state.page++;
      state.hasMore = payload.hasMore === true;
      if (!state.count) {
        if (!payload.eligible) note(t("Save comics to see their latest chapter releases."));
        else if (payload.incomplete) {
          note(t("Only part of your saved comics could be checked. Try again for newer releases."), true);
          retry.hidden = false;
        }
        else if (payload.failures) {
          note(t("Chapter releases couldn't be checked from some sources."), true);
          retry.hidden = false;
        } else if (payload.unsupported >= payload.eligible)
          note(t("No supported chapter sources are available for these saved comics."));
        else note(t("No chapter releases available for your saved comics."));
      } else if (payload.failures || payload.incomplete || payload.stale) {
        const suffix = payload.incomplete
          ? t("Showing a limited selection of saved titles.")
          : payload.failures
            ? t("Some sources couldn't be checked.")
            : t("Some chapter information may be out of date.");
        note(suffix);
        retry.hidden = !payload.failures;
      } else note("");
      more.hidden = !state.hasMore;
    } catch (error) {
      if (!active() || token !== generation || request.signal.aborted) return;
      note(error?.message || t("Couldn't load chapter updates."), true);
      retry.hidden = false;
      more.hidden = true;
    } finally {
      if (token === generation) {
        state.loading = false;
        if (inFlight === request) inFlight = null;
      }
    }
  }

  holder.addEventListener("click", (event) => {
    if (!active()) return;
    if (event.target.closest("[data-timeline-retry], [data-timeline-refresh]")) {
      // After partial source errors, restart from page 1 instead of appending
      // an unrelated cursor from a new upstream snapshot.
      reset({ refresh: true });
      void loadNext();
      return;
    }
    if (event.target.closest("[data-timeline-more]")) void loadNext();
    // Whole row is a normal data-comics-open action from the existing feature.
    // Do not intercept it or mark any chapter read on preview.
  }, { signal: lifecycle.signal });

  win?.addEventListener("lvl:pull-refresh", () => {
    if (active()) { reset({ refresh: true }); void loadNext(); }
  }, { signal: lifecycle.signal });

  if (typeof win?.IntersectionObserver === "function") {
    observer = new win.IntersectionObserver((events) => {
      if (active() && events.some((event) => event.isIntersecting) && state.count)
        void loadNext();
    }, { rootMargin: "240px 0px" });
    observer.observe(sentinel);
  }
  void loadNext(); // Only when the parent tab owner mounts Updates.
  return () => {
    disposed = true;
    generation++;
    inFlight?.abort();
    lifecycle.abort();
    observer?.disconnect();
    holder.replaceChildren();
  };
}
