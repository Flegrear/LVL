// One desktop Comics panel router; dedicated owners implement the individual tabs.
// The route owns role=tabpanel, current-generation fencing and synchronous teardown.
import { installComicsEvents } from "./feature.js";
import { mountDesktopComicsUpdates } from "./desktop-comics-updates.js";
import { mountDesktopComicsSources } from "./desktop-comics-sources.js";
import { mountDesktopComicsDiscover } from "./desktop-comics-discover.js";

const PANELS = Object.freeze({
  updates: mountDesktopComicsUpdates,
  sources: mountDesktopComicsSources,
  discover: mountDesktopComicsDiscover,
});

export function mountDesktopComicsPanel(holder, tab, ctx, { isCurrent = () => true } = {}) {
  if (!holder || !Object.hasOwn(PANELS, tab)) return () => {};
  installComicsEvents(ctx);
  const cleanup = PANELS[tab](holder, ctx, { isCurrent });
  if (typeof cleanup !== "function") throw new TypeError("Desktop Comics panel must return synchronous teardown");
  return cleanup;
}

