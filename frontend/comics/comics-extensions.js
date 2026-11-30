// Sections added to title pages, the Home "Comics" tab and Settings › Comics:
// C3 (links with anime), C4 (sources), C5 (ratings, AniList tracking, new
// chapters). Each entry is async and must not throw into the page.
import { mangaTitleSection } from "./comics-links.js";
import { videoComicsSection } from "./comics-video.js";
import { sourcesSettingsSection } from "./comics-sources.js";
import { anilistSettingsSection, newChaptersShelf, pushProgress, pushStatus } from "./comics-tracking.js";
import { escapeHtml } from "../ui/ui.js";

// Android's full directory lives in Comics › Sources, not a second Settings
// copy. Desktop retains the original Settings controller and repository tools.
const sourcesLocationSection = (holder, ctx) => {
  const android = Boolean(globalThis.LvlAndroid) || /\bLVL-Android\//.test(globalThis.navigator?.userAgent || "");
  if (!android) return sourcesSettingsSection(holder);
  const section = holder.ownerDocument.createElement("section");
  section.className = "settings-card comics-card comics-settings__sources-location";
  section.innerHTML = '<div class="settings-card__head"><h2>Comics sources</h2></div>'
    + '<p class="settings-hint">Find sources, favorites and repositories under Comics › Sources.</p>'
    + '<button class="ui-btn ui-btn--secondary ui-btn--sm" type="button" data-comics-sources-location>'
    + escapeHtml("Open Comics Sources") + "</button>";
  section.addEventListener("click", (event) => {
    if (!event.target.closest("[data-comics-sources-location]")) return;
    ctx?.switchView?.("comics", { query: "?tab=sources", historyMode: "push" });
  });
  holder.append(section);
};

export const COMIC_HOME_SECTIONS = [newChaptersShelf];  // (ctx) => Promise<string> (shelf markup or "")
export const COMIC_SETTINGS_SECTIONS = [sourcesLocationSection, anilistSettingsSection]; // (holder, ctx) => void
// The "Manga" chip on title pages: after an anime's seasons, and on a manga's own page (core titleSections hook).
// "Comics": on series and movie pages that have no Manga chip.
export const TITLE_SECTIONS = [mangaTitleSection, videoComicsSection];
export const COMIC_HOOKS = {
  statusChanged: (workId, status, ctx) => pushStatus(workId, status, ctx),
  readerClosed: (workId, ctx, comic) => pushProgress(workId, ctx, { chaptersTotal: comic?.chapters ?? null }),
};
