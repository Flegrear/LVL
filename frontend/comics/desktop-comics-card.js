// Android /comics Discover reuses the canonical AniList card identity and art
// lifecycle. Its caller owns pagination, staleness, saved badges and mounting.
import { comicBrowserCardMarkup } from "./comics-browser.js";

// Exact drop-in signature for the Discover worker:
// desktopComicDiscoverCardMarkup(comic, { inLibrary: Boolean(...) })
export function desktopComicDiscoverCardMarkup(comic, options = {}) {
  return comicBrowserCardMarkup(comic, { ...options, desktopPosterOverlay: true });
}
