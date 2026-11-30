// Browser features registered with frontend/features/feature-host.js.
//
// Add one import line and one array entry per feature (for example the
// readerFeature object exported by frontend/reader/feature.js). Each imported
// browser module also needs a static route; declare it in the feature's server
// entry in backend/features/registry.js, not in server.js.
import { comicsFeature } from "../comics/feature.js";
import { phoneLayoutFeature } from "../phone/phone-layout.js";
import { androidSectionsEnabled, androidSectionsFeature } from "../phone/android-sections.js";
import { syncFeature } from "../sync/feature.js";

// The Android-only shell must never change desktop or ordinary browser-phone UI.
export const CLIENT_FEATURES = Object.freeze([
  comicsFeature, phoneLayoutFeature,
  ...(androidSectionsEnabled() ? [androidSectionsFeature] : []),
  syncFeature,
]);
