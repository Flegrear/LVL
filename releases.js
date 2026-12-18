(() => {
  "use strict";

  const releasePage = "https://github.com/Flegrear/LVL/releases/";
  const downloadPrefix = releasePage + "download/";
  const pageSize = 50;
  const maxPages = 10;
  const feedUrl = "https://api.github.com/repos/Flegrear/LVL/releases?per_page=" + pageSize;
  const versionPattern = "(?:0|[1-9]\\d{0,3})(?:\\.(?:0|[1-9]\\d{0,3})){2}";
  const combinedTag = /^release-\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])\.[1-9]\d*$/;
  const windowsTag = new RegExp("^v(" + versionPattern + ")$");
  const androidTag = new RegExp("^android-v(" + versionPattern + ")$");
  const tvTag = new RegExp("^tv-v(" + versionPattern + ")$");
  const combinedTitle = new RegExp("^LVL Windows (" + versionPattern + ") - Android (" + versionPattern + ")(?: - Android TV " + versionPattern + ")?$");

  function compareVersions(version, current) {
    if (!current) return 1;
    const parts = version.split(".");
    const previous = current.split(".");
    for (let i = 0; i < parts.length; i++) {
      const difference = Number(parts[i]) - Number(previous[i]);
      if (difference) return difference;
    }
    return 0;
  }

  function uploadedAsset(release, filename) {
    if (!Array.isArray(release.assets)) return null;
    const expected = downloadPrefix + release.tag_name + "/" + filename;
    // Release notes aren't asset metadata. Require the exact uploaded file of
    // this release, not an arbitrary URL, redirect, or similarly named build.
    return release.assets.some(asset => asset && asset.name === filename &&
      asset.state === "uploaded" && Number.isSafeInteger(asset.size) && asset.size > 0 &&
      asset.browser_download_url === expected) ? expected : null;
  }

  function collectDownloads(batch, best) {
    for (const release of batch) {
      if (!release || release.draft !== false || release.prerelease !== false ||
          typeof release.tag_name !== "string") continue;
      const tag = release.tag_name;
      const combined = combinedTag.test(tag) && typeof release.name === "string" ? combinedTitle.exec(release.name) : null;
      const windows = windowsTag.exec(tag);
      const android = androidTag.exec(tag);
      const tv = tvTag.exec(tag);
      const windowsVersion = combined ? combined[1] : windows && windows[1];
      const androidVersion = combined ? combined[2] : android && android[1];

      if (windowsVersion) {
        const setup = uploadedAsset(release, "LVL-Setup.exe");
        if (setup && compareVersions(windowsVersion, best.installer && best.installer.version) > 0) {
          best.installer = { version: windowsVersion, url: setup };
        }
        if ((setup || uploadedAsset(release, "LVL-update-v" + windowsVersion + ".zip")) &&
            compareVersions(windowsVersion, best.windows && best.windows.version) > 0) {
          best.windows = { version: windowsVersion, tag };
        }
      }
      if (androidVersion && compareVersions(androidVersion, best.android && best.android.version) > 0) {
        const arm = uploadedAsset(release, "LVL-" + androidVersion + "-arm64.apk");
        const x86 = uploadedAsset(release, "LVL-" + androidVersion + "-x86_64.apk");
        if (arm && x86) best.android = { version: androidVersion, arm, x86 };
      }
      if (tv && compareVersions(tv[1], "0.1.0") >= 0 &&
          compareVersions(tv[1], best.tv && best.tv.version) > 0) {
        const version = tv[1];
        const arm = uploadedAsset(release, "LVL-TV-" + version + "-arm64.apk");
        const x86 = uploadedAsset(release, "LVL-TV-" + version + "-x86_64.apk");
        if (arm) best.tv = { version, tag, arm, x86 };
      }
    }
  }

  function applyDownloads(best) {
    const byId = id => document.getElementById(id);
    const setup = byId("windows-download");
    const windowsRelease = byId("windows-release");
    if (best.installer && compareVersions(best.installer.version, setup.dataset.version) > 0) {
      setup.href = best.installer.url;
      setup.dataset.version = best.installer.version;
    }
    if (best.windows && compareVersions(best.windows.version, windowsRelease.dataset.version) > 0) {
      windowsRelease.href = releasePage + "tag/" + best.windows.tag;
      windowsRelease.dataset.version = best.windows.version;
    }
    const setupVersion = setup.dataset.version;
    const updateVersion = windowsRelease.dataset.version;
    byId("windows-version").textContent = "Installer v" + setupVersion
      + (updateVersion === setupVersion ? "" : " · Latest update v" + updateVersion);

    const phone = byId("android-download");
    if (best.android && compareVersions(best.android.version, phone.dataset.version) > 0) {
      phone.href = best.android.arm;
      phone.dataset.version = best.android.version;
      byId("android-x86-download").href = best.android.x86;
      byId("android-version").textContent = "ARM64 APK · v" + best.android.version;
    }
    const tvButton = byId("tv-download");
    if (tvButton && best.tv && compareVersions(best.tv.version, tvButton.dataset.version) > 0) {
      const { tv } = best;
      tvButton.href = tv.arm;
      tvButton.dataset.version = tv.version;
      tvButton.hidden = false;
      byId("tv-unavailable").hidden = true;
      byId("tv-version").textContent = "ARM64 APK · v" + tv.version;
      const details = byId("tv-release");
      details.href = releasePage + "tag/" + tv.tag;
      details.hidden = false;
      const emulator = byId("tv-x86-download");
      if (tv.x86) emulator.href = tv.x86;
      else emulator.removeAttribute("href");
      emulator.hidden = !tv.x86;
    }
  }

  async function refreshDownloads() {
    // AbortSignal.timeout is not available in some older WebViews. Use a
    // shared deadline, optionally aborting when the browser supports it.
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const options = { credentials: "omit", redirect: "error" };
    if (controller) options.signal = controller.signal;
    let expired = false;
    const deadline = setTimeout(() => {
      expired = true;
      if (controller) controller.abort();
    }, 6500);
    const best = {};
    try {
      for (let page = 1; page <= maxPages; page++) {
        const response = await fetch(feedUrl + "&page=" + page, options);
        if (expired || !response.ok) break;
        const batch = await response.json();
        if (expired || !Array.isArray(batch)) break;
        collectDownloads(batch, best);
        // Publish any valid result before a later page can fail. The first
        // Windows or phone results do not indicate TV is absent or older.
        applyDownloads(best);
        if (batch.length < pageSize) break;
      }
    } finally {
      clearTimeout(deadline);
    }
  }

  // The HTML retains independently pinned Windows and phone links when the
  // API or JavaScript is unavailable; TV stays unlinked until published.
  if (typeof fetch === "function") return refreshDownloads().catch(() => {});
})();
