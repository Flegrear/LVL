// Explicit allowlist. Keep the SPA shell uncacheable and never expose a directory.
// Feature routes are registered separately after checking for collisions.
export const PUBLIC_ASSETS = new Map();

for (const route of [
  "/", "/index.html", "/home", "/watch", "/library", "/calendar", "/title",
  "/study", "/review", "/test", "/tests", "/settings",
  // The browser consumes the AniList callback fragment. Node only serves the shell.
  "/anilist/callback",
]) PUBLIC_ASSETS.set(route, { file: "index.html", cacheControl: "no-store" });

function register(file, route = "/" + file) {
  PUBLIC_ASSETS.set(route, { file, cacheControl: "no-cache" });
}

// Existing browser clients also use the short URLs. Keep both spellings
// tied to the same explicit file, including /core.js for subtitle text.
for (const [alias, file] of [
  ["/anilist-auto-client.js", "frontend/anilist/anilist-auto-client.js"],
  ["/anilist-library.js", "frontend/anilist/anilist-library.js"],
  ["/anilist-score-sync.js", "frontend/anilist/anilist-score-sync.js"],
  ["/anilist-test-sync.js", "frontend/anilist/anilist-test-sync.js"],
  ["/anilist-unwatch.js", "frontend/anilist/anilist-unwatch.js"],
  ["/anilist-watch-sync.js", "frontend/anilist/anilist-watch-sync.js"],
  ["/calendar-surface.js", "frontend/calendar/calendar-surface.js"],
  ["/calendar-view.js", "frontend/calendar/calendar-view.js"],
  ["/calendar.css", "frontend/calendar/calendar.css"],
  ["/anime-catalog-match.js", "frontend/catalog/anime-catalog-match.js"],
  ["/home-feed.js", "frontend/catalog/home-feed.js"],
  ["/title-public-ratings.js", "frontend/catalog/title-public-ratings.js"],
  ["/watch-discovery.js", "frontend/catalog/watch-discovery.js"],
  ["/browser-media.js", "frontend/player/browser-media.js"],
  ["/playback-diagnostics.js", "frontend/player/playback-diagnostics.js"],
  ["/playback-recovery.js", "frontend/player/playback-recovery.js"],
  ["/lvl-ratings.js", "frontend/recommendations/lvl-ratings.js"],
  ["/recs-ui.js", "frontend/recommendations/recs-ui.js"],
  ["/styles.css", "frontend/styles/styles.css"],
  ["/ui.css", "frontend/styles/ui.css"],
  ["/ui-i18n.js", "frontend/ui/ui-i18n.js"],
  ["/ui.js", "frontend/ui/ui.js"],
  ["/audio-policy.js", "shared/media/audio-policy.js"],
  ["/series-sources.js", "shared/media/series-sources.js"],
  ["/video-profile.js", "shared/media/video-profile.js"],
  ["/language-settings.js", "shared/settings/language-settings.js"],
  ["/subtitle-stream.js", "shared/subtitles/subtitle-stream.js"],
  ["/subtitle-sync.js", "shared/subtitles/subtitle-sync.js"],
  ["/core.js", "shared/subtitles/subtitle-text.js"],
]) {
  register(file);
  register(file, alias);
}

for (const file of [
  "app.js",
  "frontend/anilist/anilist-auth-refresh.js",
  "frontend/anilist/anilist-auto-association.js",
  "frontend/anilist/anilist-manual-season-link.js",
  "frontend/features/feature-host.js",
  "frontend/features/registry.js",
  "frontend/player/audio-file-preference.js",
  "frontend/player/caption-choice.js",
  "frontend/player/embedded-subtitle-default.js",
  "frontend/player/media-startup.js",
  "frontend/player/overlay-escape.js",
  "frontend/player/performance-trace.js",
  "frontend/player/progressive-seek.js",
  "frontend/player/remux-mse.js",
  "frontend/player/stream-status.js",
  "frontend/player/subtitle-zip-member-choice.js",
  "frontend/player/torrent-piece-wait.js",
  "frontend/recommendations/rating-work-identity.js",
  "frontend/ui/focus-lifecycle.js",
  "frontend/ui/overlay-host.js",
  "frontend/updates/update-view.js",
  "shared/html.js",
  "shared/media/source-video-evidence.js",
  "shared/support/report-hardware.js",
  "shared/support/report-description.js",
  "shared/subtitles/subtitle-identity.js",
  "shared/sync/clock.js",
  "shared/sync/video-state.js",
]) register(file);

for (const name of ["favicon.ico", "icon.svg", "apple-touch-icon.png", "site.webmanifest"])
  register("assets/platform/" + name, "/" + name);

// app.js's area modules (it and they import each other by these paths).
export function addBuiltInAssets() {
  for (const file of [
    "frontend/support/problem-report.js",
    "frontend/support/report-ui.js",
    "frontend/support/report-media.js",
    "frontend/support/report-send.js",
    "frontend/app/legacy-preferences.js",
    "frontend/anilist/anilist-sync.js",
    "frontend/app/dom.js",
    "frontend/app/http.js",
    "frontend/app/navigation.js",
    "frontend/app/saved-state.js",
    "frontend/catalog/catalog-search.js",
    "frontend/catalog/home-title-index.js",
    "frontend/home/anime-browser.js",
    "frontend/home/home-page.js",
    "frontend/home/random-pick.js",
    "frontend/library/library-backup.js",
    "frontend/library/library-data.js",
    "frontend/library/library-page.js",
    "frontend/player/audio-sync.js",
    "frontend/player/embedded-subtitles.js",
    "frontend/player/episode-skips.js",
    "frontend/player/floating-player.js",
    "frontend/player/player-core.js",
    "frontend/player/copied-mse-preroll-jump.js",
    "frontend/player/pause-provenance.js",
    "frontend/player/progressive-window-proof.js",
    "frontend/player/player-menus.js",
    "frontend/player/responsive-toolbar.js",
    "frontend/player/player-tracks.js",
    "frontend/player/phone-seek-input.js",
    "frontend/player/phone-seek-lifecycle.js",
    "frontend/player/playback-intent.js",
    "frontend/player/video-quality-intent.js",
    "frontend/player/remux-preference-intent.js",
    "frontend/player/video-conversion-capability.js",
    "frontend/player/fast-seek-state.js",
    "frontend/player/storage-recovery.js",
    "frontend/player/subtitle-display.js",
    "frontend/player/subtitle-pairing.js",
    "frontend/player/subtitle-search.js",
    "frontend/player/subtitle-style.js",
    "frontend/player/subtitle-timing.js",
    "frontend/player/torrent-pause-owner.js",
    "frontend/player/torrent-playback.js",
    "frontend/settings/settings-page.js",
    "frontend/settings/storage-settings.js",
    "frontend/settings/storage-budget-control.js",
    "frontend/phone/shell-ui.js",
    "frontend/phone/shell.css",
    "frontend/phone/player-controls.js",
    "frontend/phone/player-controls.css",
    "frontend/phone/catalog-ui.js",
    "frontend/phone/catalog-ui.css",
    "frontend/tv/tv-remote.js",
    "frontend/tv/tv.css",
    "frontend/tv/tv-watch-only.js",
    "frontend/tv/tv-seek-advisory.js",
    "frontend/title/title-chapters.js",
    "frontend/title/title-page.js",
    "frontend/ui/pending-selection.js",
    "frontend/ui/popup-menu.js",
    "frontend/ui/see-more.js",
    "frontend/updates/app-updates.js",
    "frontend/watch/episode-navigation.js",
    "frontend/watch/watch-page.js",
    "frontend/watch/watched-status.js",
  ]) register(file);

  // The only public /brand/* files are the fixed, vetted icon/wordmark exports.
  // No arbitrary filesystem paths are made available by this directory.
  for (const theme of ["dark", "light"]) {
    const brandNames = [
      ...[180, 192, 256, 512].map((size) => `app_icon_${theme}_${size}.png`),
      `favicon_${theme}.ico`,
      ...[16, 32, 48, 64, 128, 256].map((size) => `favicon_${theme}_${size}.png`),
      ...["app_icon", "favicon", "favicon_circle"].flatMap((name) => ["svg", "png"].map((ext) => `lvl_${name}_${theme}.${ext}`)),
      ...["wordmark", "wordmark_with_name"].flatMap((name) => ["svg", "png"].map((ext) => `lvl_${name}_${theme}_bg.${ext}`)),
    ];
    for (const name of brandNames) register(`assets/brand/${theme}/${name}`, `/brand/${name}`);
  }
  for (const ink of ["black", "white"]) {
    for (const ext of ["svg", "png"]) {
      const name = `lvl_v_mark_${ink}_transparent.${ext}`;
      register(`assets/brand/marks/${name}`, `/brand/${name}`);
    }
  }
  // Inter 4.1, the app's font (SIL Open Font License, frontend/fonts/inter/LICENSE.txt).
  for (const name of ["InterVariable.woff2", "InterVariable-Italic.woff2"])
    register(`frontend/fonts/inter/${name}`);
}
