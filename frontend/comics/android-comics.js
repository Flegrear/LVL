// Android-only /comics: a compact four-tab shell under the live app header.
// Collection owns saved Library data; the other panels use the existing Comics
// providers through the companion panel module. Desktop Home is unchanged.
import { bindTabs, escapeHtml, setActiveTab } from "../ui/ui.js";
import { t } from "../ui/ui-i18n.js";
import { checkComicsEnabled, comicsEnabled } from "./comics-enabled.js";
import { hasMountedFeatured, showFeatured } from "./comics-browser.js";
import { installComicsEvents } from "./feature.js";
import { mountAndroidComicsCollection } from "./android-comics-collection.js";
import { mountAndroidComicsPanel } from "./android-comics-panels.js";

import { createComicsWorkspaceView } from "./comics-workspace.js";

export const androidComicsView = createComicsWorkspaceView({
  platform: "android", after: "watch",
  bindTabs, escapeHtml, setActiveTab, t, checkComicsEnabled, comicsEnabled, hasMountedFeatured, showFeatured,
  installComicsEvents, mountCollection: mountAndroidComicsCollection, mountPanel: mountAndroidComicsPanel,
  renderShell: buttons => '<div class="android-comics-page">'
      + '<h1 class="ui-visually-hidden" data-i18n="Comics">' + escapeHtml(t("Comics")) + "</h1>"
      + '<div class="android-comics-tabs ui-tabs" role="tablist" aria-label="' + escapeHtml(t("Comics sections")) + '">'
      + buttons + "</div>"
      + '<div class="android-comics-panel" id="android-comics-panel" role="tabpanel" tabindex="0" '
      + 'aria-labelledby="android-comics-tab-collection"></div></div>',
});
