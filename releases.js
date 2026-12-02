(() => {
  "use strict";

  const releasePage = "https://github.com/Flegrear/LVL/releases/";
  const downloadPrefix = releasePage + "download/";
  const feedUrl = "https://api.github.com/repos/Flegrear/LVL/releases?per_page=20";
  const combinedTag = /^release-\d{4}-\d{2}-\d{2}\.[1-9]\d*$/;
  const windowsTag = /^v(\d{1,4}\.\d{1,4}\.\d{1,4})$/;
  const androidTag = /^android-v(\d{1,4}\.\d{1,4}\.\d{1,4})$/;
  const combinedTitle = /^LVL Windows (\d{1,4}\.\d{1,4}\.\d{1,4}) - Android (\d{1,4}\.\d{1,4}\.\d{1,4})$/;

  function downloadLinks(release) {
    const links = new Map();
    // Combined release notes also link retained APKs and the installer base for ZIP updates.
    const noteLinks = Array.from((release.body || "").matchAll(/\]\(([^)\s]+)\)/g), match => match[1]);
    const assetLinks = (release.assets || []).map(asset => asset.browser_download_url);
    for (const url of [...assetLinks, ...noteLinks]) {
      if (typeof url !== "string" || !url.startsWith(downloadPrefix)) continue;
      const [tag, file, extra] = url.slice(downloadPrefix.length).split("/");
      if (!file || extra !== undefined || !/^[A-Za-z0-9_.-]+$/.test(file)) continue;
      if ((combinedTag.test(tag) || windowsTag.test(tag) || androidTag.test(tag)) && !links.has(file)) {
        links.set(file, url);
      }
    }
    return links;
  }

  function isNewer(version, current) {
    if (!current) return true;
    const parts = current.split(".");
    for (const [index, part] of version.split(".").entries()) {
      const difference = Number(part) - Number(parts[index]);
      if (difference) return difference > 0;
    }
    return false;
  }

  function selectDownloads(releases) {
    let windows, installer, android;
    for (const release of releases) {
      if (release?.draft !== false || release.prerelease !== false) continue;
      const tag = release.tag_name;
      const combined = combinedTag.test(tag) ? combinedTitle.exec(release.name) : null;
      const windowsVersion = combined?.[1] || windowsTag.exec(tag)?.[1];
      const androidVersion = combined?.[2] || androidTag.exec(tag)?.[1];
      if (!windowsVersion && !androidVersion) continue;

      const links = downloadLinks(release);
      if (windowsVersion) {
        const setup = links.get("LVL-Setup.exe");
        if (setup && isNewer(windowsVersion, installer?.version)) {
          installer = { version: windowsVersion, url: setup };
        }
        if ((setup || links.has("LVL-update-v" + windowsVersion + ".zip")) &&
            isNewer(windowsVersion, windows?.version)) {
          windows = { version: windowsVersion, tag };
        }
      }
      if (androidVersion && isNewer(androidVersion, android?.version)) {
        const arm = links.get("LVL-" + androidVersion + "-arm64.apk");
        const x86 = links.get("LVL-" + androidVersion + "-x86_64.apk");
        if (arm && x86) android = { version: androidVersion, arm, x86 };
      }
    }
    return { windows, installer, android };
  }

  async function refreshDownloads() {
    const signal = AbortSignal.timeout(6500);
    const releases = [];
    let downloads;
    for (let page = 1; page <= 10; page++) {
      const response = await fetch(page === 1 ? feedUrl : feedUrl + "&page=" + page, { signal });
      if (!response.ok) break;
      const batch = await response.json();
      if (!Array.isArray(batch)) break;
      releases.push(...batch);
      downloads = selectDownloads(releases);
      if ((downloads.installer && downloads.android) || batch.length < 20) break;
    }
    if (downloads?.windows && downloads.installer) {
      const { windows, installer } = downloads;
      document.getElementById("windows-download").href = installer.url;
      document.getElementById("windows-version").textContent = "Latest version · v" + windows.version;
      document.getElementById("windows-release").href = releasePage + "tag/" + windows.tag;
    }
    if (downloads?.android) {
      const { android } = downloads;
      document.getElementById("android-download").href = android.arm;
      document.getElementById("android-x86-download").href = android.x86;
      document.getElementById("android-version").textContent = "ARM64 APK · v" + android.version;
    }
  }

  // The HTML download links also work when GitHub is unreachable.
  refreshDownloads().catch(() => {});
})();
