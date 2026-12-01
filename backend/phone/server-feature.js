// Static files of the phone layout (frontend/phone/), registered in
// backend/features/registry.js. No API routes and nothing to start.
const asset = (file) => [`/${file}`, { file, cacheControl: "no-cache" }];

export const PHONE_ASSETS = Object.freeze([
  // /comics and shared/reading/adult-name-filter.js are served by
  // backend/comics/server-feature.js on every platform.
  ["/books", { file: "index.html", cacheControl: "no-store" }],
  ["/learning", { file: "index.html", cacheControl: "no-store" }],
  asset("frontend/phone/phone-layout.js"),
  asset("frontend/phone/android-bridge.js"),
  asset("frontend/phone/phone.css"),
  asset("frontend/ui/catalog-filter-sheet.js"),
  asset("frontend/ui/catalog-filter-sheet.css"),
  asset("frontend/phone/android-sections.js"),
  asset("frontend/phone/android-sections.css"),
  asset("frontend/comics/android-comics.js"),
  asset("frontend/comics/android-comics-collection.js"),
  asset("frontend/comics/android-comics-panels.js"),
  asset("frontend/comics/android-comics-updates.js"),
  asset("frontend/comics/android-comics-sources.js"),
  asset("frontend/comics/android-comics-discover.js"),
  asset("frontend/comics/android-comics.css"),
  asset("frontend/comics/android-comics-collection.css"),
  asset("frontend/comics/android-comics-updates.css"),
  asset("frontend/comics/android-comics-sources.css"),
  asset("frontend/comics/android-comics-discover.css"),
  asset("frontend/comics/android-comics-card.js"),
  asset("frontend/comics/android-comics-card.css"),
]);

export const phoneServerFeature = Object.freeze({
  id: "phone",
  assets: PHONE_ASSETS,
});
