// One Android Comics panel router; dedicated owners implement the individual tabs.
// The route owns role=tabpanel, current-generation fencing and synchronous teardown.
import { installComicsEvents } from "./feature.js";
import { mountAndroidComicsUpdates } from "./android-comics-updates.js";
import { mountAndroidComicsSources } from "./android-comics-sources.js";
import { mountAndroidComicsDiscover } from "./android-comics-discover.js";

const PANELS = Object.freeze({
  updates: mountAndroidComicsUpdates,
  sources: mountAndroidComicsSources,
  discover: mountAndroidComicsDiscover,
});

export function mountAndroidComicsPanel(holder, tab, ctx, { isCurrent = () => true } = {}) {
  if (!holder || !Object.hasOwn(PANELS, tab)) return () => {};
  installComicsEvents(ctx);
  const cleanup = PANELS[tab](holder, ctx, { isCurrent });
  if (typeof cleanup !== "function") throw new TypeError("Android Comics panel must return synchronous teardown");
  return cleanup;
}
