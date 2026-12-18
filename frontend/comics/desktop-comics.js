// Desktop /comics: a four-tab workspace using the shared app header.
// Collection owns saved Library data; the other panels use the existing Comics
// providers through the companion panel module. Desktop Home is unchanged.
import { bindTabs, escapeHtml, setActiveTab } from "../ui/ui.js";
import { t } from "../ui/ui-i18n.js";
import { checkComicsEnabled, comicsEnabled } from "./comics-enabled.js";
import { hasMountedFeatured, showFeatured } from "./comics-browser.js";
import { installComicsEvents } from "./feature.js";
import { mountDesktopComicsCollection } from "./desktop-comics-collection.js";
import { mountDesktopComicsPanel } from "./desktop-comics-panels.js";

import { createComicsWorkspaceView } from "./comics-workspace.js";

export const desktopComicsView = createComicsWorkspaceView({
  platform: "desktop", after: "library",
  bindTabs, escapeHtml, setActiveTab, t, checkComicsEnabled, comicsEnabled, hasMountedFeatured, showFeatured,
  installComicsEvents, mountCollection: mountDesktopComicsCollection, mountPanel: mountDesktopComicsPanel,
  renderShell: buttons => '<div class="desktop-comics-page" role="region" aria-label="' + escapeHtml(t("Comics")) + '">'
      + '<div class="desktop-comics-tabs ui-tabs" role="tablist" aria-label="' + escapeHtml(t("Comics sections")) + '">'
      + buttons + "</div>"
      + '<div class="desktop-comics-panel" id="desktop-comics-panel" role="tabpanel" tabindex="0" '
      + 'aria-labelledby="desktop-comics-tab-collection"></div></div>',
});

export const desktopComicsFeature = Object.freeze({ id: "desktop-comics", views: [desktopComicsView] });
