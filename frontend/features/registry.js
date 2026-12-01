// Browser features registered with frontend/features/feature-host.js.
//
// Add one import line and one array entry per feature (for example the
// readerFeature object exported by frontend/reader/feature.js). Each imported
// browser module also needs a static route; declare it in the feature's server
// entry in backend/features/registry.js, not in server.js.
import { comicsFeature } from "../comics/feature.js";
import { desktopComicsFeature } from "../comics/desktop-comics.js";
import { phoneLayoutFeature } from "../phone/phone-layout.js";
import { syncFeature } from "../sync/feature.js";

export const CLIENT_FEATURES = Object.freeze([comicsFeature, desktopComicsFeature, phoneLayoutFeature, syncFeature]);
