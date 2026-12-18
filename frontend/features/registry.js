// Browser features registered with frontend/features/feature-host.js.
//
// Add one import line and one array entry per feature (for example the
// readerFeature object exported by frontend/reader/feature.js). Each imported
// browser module also needs a static route; declare it in the feature's server
// entry in backend/features/registry.js, not in server.js.
import { comicsFeature } from "../comics/feature.js";
import { desktopComicsFeature } from "../comics/desktop-comics.js";
import { phoneLayoutFeature } from "../phone/phone-layout.js";
import { androidSectionsEnabled, androidSectionsFeature } from "../phone/android-sections.js";
import { syncFeature } from "../sync/feature.js";
import { tvWatchOnly } from "../tv/tv-watch-only.js";

// The Android-only shell must never change desktop or ordinary browser-phone UI.
// Both Comics sections register the /comics view: the Android app gets its own
// (inside the Android shell), every other window gets the desktop one.
const androidApp = androidSectionsEnabled();
const videoOnly = tvWatchOnly();
export const CLIENT_FEATURES = Object.freeze([
  ...(!videoOnly ? [comicsFeature] : []),
  ...(!androidApp && !videoOnly ? [desktopComicsFeature] : []),
  phoneLayoutFeature,
  ...(androidApp ? [videoOnly ? { ...androidSectionsFeature, views: [] } : androidSectionsFeature] : []),
  syncFeature,
]);
