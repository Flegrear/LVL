// Shared source-file boundary for the new LVL 0.1.0 setup builder.
// This module selects program inputs only; it never copies files or builds a setup.
// The installer must enumerate files through this rule rather than recursively
// packaging the repository or relying on Git's index.

const applicationRoots = Object.freeze([
  "assets/", "backend/", "frontend/", "shared/",
]);
const applicationEntries = new Set([
  "app.js", "index.html", "server.js", "package.json", "CHANGELOG.md",
]);
// Feature development sources are kept outside the installed application.
const excludedRoots = ["frontend/learning/", "backend/learning/"];
export const androidTvLauncherBanner = 'android/app/src/main/res/drawable-xhdpi/lvl_tv_banner.png';

// Individually reviewed Android build and preload inputs. These are checked
// against the reviewed commit before an APK may be assembled. Unlike the
// installed web app, arbitrary new paths under android/ are not admitted.
export const reviewedAndroidReleaseFiles = Object.freeze([
  'android/app-version.json',
  'android/app/build.gradle.kts',
  'android/app/src/main/AndroidManifest.xml',
  'android/app/src/main/kotlin/eu/kanade/tachiyomi/AppInfo.kt',
  'android/app/src/main/kotlin/eu/kanade/tachiyomi/AppModule.kt',
  'android/app/src/main/kotlin/eu/kanade/tachiyomi/network/NetworkHelper.kt',
  'android/app/src/main/kotlin/eu/kanade/tachiyomi/network/interceptor/CloudflareInterceptor.kt',
  'android/app/src/main/kotlin/io/github/flegrear/lvl/AndroidTvMode.kt',
  'android/app/src/main/kotlin/io/github/flegrear/lvl/AppFiles.kt',
  'android/app/src/main/kotlin/io/github/flegrear/lvl/AppFilesTransaction.kt',
  'android/app/src/main/kotlin/io/github/flegrear/lvl/Downloads.kt',
  'android/app/src/main/kotlin/io/github/flegrear/lvl/LvlApp.kt',
  'android/app/src/main/kotlin/io/github/flegrear/lvl/MainActivity.kt',
  'android/app/src/main/kotlin/io/github/flegrear/lvl/NodeStartupOwnership.kt',
  'android/app/src/main/kotlin/io/github/flegrear/lvl/PhoneVolumeKeys.kt',
  'android/app/src/main/kotlin/io/github/flegrear/lvl/PhoneVolumeSteps.kt',
  'android/app/src/main/kotlin/io/github/flegrear/lvl/PlaybackControls.kt',
  'android/app/src/main/kotlin/io/github/flegrear/lvl/ServerService.kt',
  'android/app/src/main/kotlin/io/github/flegrear/lvl/SignInActivity.kt',
  'android/app/src/main/kotlin/io/github/flegrear/lvl/Streams.kt',
  'android/app/src/main/kotlin/io/github/flegrear/lvl/WebBridge.kt',
  'android/app/src/main/kotlin/io/github/flegrear/lvl/comics/ChildFirstPathClassLoader.kt',
  'android/app/src/main/kotlin/io/github/flegrear/lvl/comics/CloudflareSolver.kt',
  'android/app/src/main/kotlin/io/github/flegrear/lvl/comics/ExtensionHost.kt',
  'android/app/src/main/kotlin/io/github/flegrear/lvl/comics/ExtensionLoader.kt',
  'android/app/src/main/kotlin/io/github/flegrear/lvl/comics/HostResponseDrain.kt',
  'android/app/src/main/kotlin/io/github/flegrear/lvl/comics/PublicOnlyDns.kt',
  'android/app/src/main/kotlin/io/github/flegrear/lvl/comics/VerifyActivity.kt',
  'android/app/src/main/kotlin/io/github/flegrear/lvl/comics/VerifySessionState.kt',
  'android/app/src/main/kotlin/io/github/flegrear/lvl/comics/WebViewCookieJar.kt',
  'android/app/src/main/kotlin/io/github/flegrear/lvl/updates/ApkInstall.kt',
  'android/app/src/main/kotlin/io/github/flegrear/lvl/updates/AppUpdater.kt',
  'android/app/src/main/kotlin/io/github/flegrear/lvl/updates/InstallConfirmationActivity.kt',
  'android/app/src/main/kotlin/io/github/flegrear/lvl/updates/InstallSessionReconciliation.kt',
  'android/app/src/main/kotlin/io/github/flegrear/lvl/updates/InstallVersionAttestation.kt',
  'android/app/src/main/kotlin/io/github/flegrear/lvl/updates/ReleaseFeed.kt',
  'android/app/src/main/kotlin/io/github/flegrear/lvl/updates/UpdateBridge.kt',
  androidTvLauncherBanner,
  'android/app/src/main/res/drawable/ic_lvl_mark.xml',
  'android/app/src/main/res/drawable/ic_stat_lvl.xml',
  'android/app/src/main/res/mipmap-anydpi/ic_launcher.xml',
  'android/app/src/main/res/values/strings.xml',
  'android/app/src/main/res/values/themes.xml',
  'android/app/src/main/res/xml/network_security_config.xml',
  'android/build.gradle.kts',
  'android/gradle.properties',
  'android/native/Dockerfile',
  'android/native/build-ffmpeg.sh',
  'android/native/build-node.sh',
  'android/native/docker-build.ps1',
  'android/server-preload.cjs',
  'android/settings.gradle.kts',
  'android/stage-app.mjs',
  'android/tools/build-release.ps1',
  'android/tools/native-artifact.mjs',
  'android/tools/release-assets.mjs',
  'android/tools/release-check.mjs',
  'android/tools/final-release-check.mjs',
  'android/update-apply.mjs',
  'android/app/src/main/kotlin/io/github/flegrear/lvl/comics/SourceOwnership.kt',
  'android/app/src/main/kotlin/io/github/flegrear/lvl/ServerIdentity.kt',
  'android/app/src/main/kotlin/io/github/flegrear/lvl/StartupReadiness.kt',
  'android/app/src/main/kotlin/io/github/flegrear/lvl/TrustedWebBridge.kt',
  'android/app/src/main/kotlin/io/github/flegrear/lvl/LatestHealthUiWork.kt',
  'android/app/src/main/kotlin/io/github/flegrear/lvl/StorageRecovery.kt',
  'android/app/src/main/kotlin/io/github/flegrear/lvl/WatchRecoveryPayload.kt',
  'android/app/src/main/kotlin/io/github/flegrear/lvl/WatchRecoveryState.kt',
]);

const runnerBuildEntries = new Set([
  'ext-runner/build.gradle.kts', 'ext-runner/settings.gradle.kts',
  'ext-runner/build.mjs', 'ext-runner/fetch.mjs', 'ext-runner/jdk.mjs',
  'ext-runner/jdk.json', 'ext-runner/suwayomi.json',
]);
export function isRunnerReleaseSourceFile(relativePath) {
  if (typeof relativePath !== 'string' || relativePath.includes('\\') ||
      relativePath.split('/').some(part => !part || part === '.' || part === '..' || part.startsWith('.'))) return false;
  return runnerBuildEntries.has(relativePath) ||
    /^ext-runner\/src\/main\/(?:kotlin|java|resources)\/[\w./-]+$/.test(relativePath);
}
// Gradle's test source sets are not part of the shipped runner JAR.
export function isRunnerTestSourceFile(relativePath) {
  return typeof relativePath === 'string' &&
    /^ext-runner\/src\/test\/(?:java\/(?:[\w-]+\/)*[\w-]+\.java|kotlin\/(?:[\w-]+\/)*[\w-]+\.kt)$/.test(relativePath);
}
export const requiredRunnerBuildEntries = Object.freeze([...runnerBuildEntries]);

// Both full staging and source patches use these portable runtime boundaries.
export const isDeveloperSourceFile = name => /(?:^|\/)(?:__tests__|tests?|specs?|fixtures?|devtools|docs|examples|benchmarks|coverage)(?:\/|$)|(?:^|\/)[^/]+\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(name);
export const isPrivateReleaseFile = name => /(?:\.env(?:\.[^/]*)?|\.log|\.db(?:-(?:wal|shm))?|\.sqlite3?(?:-(?:wal|shm))?|\.pem|\.key|\.p12|\.pfx|\.jks|\.keystore|\.bak|\.tmp)$/i.test(name) || /(?:^|\/)local\.properties$/i.test(name);
export const isBinaryReleaseSource = name => /\.(?:exe|dll|sys|node|msi|msp|msix|appx|bat|cmd|ps1|vbs|wsf|com|scr|so|dylib|jar|zip|7z|rar|tar|tgz|gz)$/i.test(name);
export function isPortableReleasePath(name) {
  return typeof name === "string" && name.length > 0 && name.length <= 240 &&
    !/[\\:\x00-\x1f\x7f<>"|?*]/.test(name) &&
    name.split("/").every(part => part && !part.startsWith(".") && !/[. ]$/.test(part) &&
      !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part) &&
      new TextEncoder().encode(part).length <= 255);
}
export function isApplicationSourcePath(name) {
  return typeof name === "string" && (applicationEntries.has(name) ||
    applicationRoots.some(prefix => name.startsWith(prefix)));
}

export function isSetupSourceFile(relativePath) {
  if (typeof relativePath !== "string" || !relativePath) return false;
  const name = relativePath.replaceAll("\\", "/");
  if (!isPortableReleasePath(name)) return false;
  if (excludedRoots.some(prefix => name.startsWith(prefix))) return false;
  if (isPrivateReleaseFile(name) || isDeveloperSourceFile(name) || isBinaryReleaseSource(name)) return false;
  return isApplicationSourcePath(name);
}

// Explicitly not allowed: docs/, tests/, devtools/, scripts/, old installer
// directories, local user data, Git metadata and generated build artifacts.
// Runtime dependencies/Node/FFmpeg are handled separately by the future setup.

// Previously installed sources can be removed by an update, but never added back
// through the current application allowlist. User data is outside this list.
const retiredSources = new Set([
  "backend/learning/browser-coach.js",
  "backend/learning/learning-store.js",
  "backend/learning/voice-coach.js",
  "frontend/learning/clips.js",
  "frontend/learning/index.js",
  "frontend/learning/learning-state.js",
  "frontend/learning/learning-views.js",
  "frontend/learning/review-quiz.js",
  "frontend/learning/scored-tests.js",
  "frontend/learning/study-decks.js",
  "frontend/learning/study-page.js",
  "frontend/learning/study-vocabulary.js",
  "frontend/learning/vocabulary-cards.js",
  "frontend/learning/voice-coach.js",
  "learning/anki/anki-render.js",
  "learning/anki/anki-store.js",
  "learning/anki/anki.js",
  "learning/anki/ankiweb.js",
  "learning/browser/core.js",
  "learning/browser/learn.js",
  "learning/browser/review-scheduler.js",
  "learning/browser/vocabulary-meanings.js",
  "learning/clips.js",
  "learning/coach-core.js",
  "learning/data/NOTICE.md",
  "learning/data/de.glosses.tsv",
  "learning/data/de.phrases.tsv",
  "learning/data/de.words.tsv",
  "learning/data/en.glosses.tsv",
  "learning/data/en.phrases.tsv",
  "learning/data/en.words.tsv",
  "learning/data/es.glosses.tsv",
  "learning/data/es.phrases.tsv",
  "learning/data/es.words.tsv",
  "learning/data/fr.glosses.tsv",
  "learning/data/fr.phrases.tsv",
  "learning/data/fr.words.tsv",
  "learning/data/it.glosses.tsv",
  "learning/data/it.phrases.tsv",
  "learning/data/it.words.tsv",
  "learning/data/ja.glosses.tsv",
  "learning/data/ja.phrases.tsv",
  "learning/data/ja.words.tsv",
  "learning/data/ko.glosses.tsv",
  "learning/data/ko.phrases.tsv",
  "learning/data/ko.words.tsv",
  "learning/data/manifest.json",
  "learning/data/nl.glosses.tsv",
  "learning/data/nl.phrases.tsv",
  "learning/data/nl.words.tsv",
  "learning/data/pl.glosses.tsv",
  "learning/data/pl.phrases.tsv",
  "learning/data/pl.words.tsv",
  "learning/data/pt.glosses.tsv",
  "learning/data/pt.phrases.tsv",
  "learning/data/pt.words.tsv",
  "learning/data/ru.glosses.tsv",
  "learning/data/ru.phrases.tsv",
  "learning/data/ru.words.tsv",
  "learning/data/tr.glosses.tsv",
  "learning/data/tr.phrases.tsv",
  "learning/data/tr.words.tsv",
  "learning/data/zh.glosses.tsv",
  "learning/data/zh.phrases.tsv",
  "learning/data/zh.words.tsv",
  "learning/preset-decks.js",
  "learning/presets.js",
  "learning/subtitle-processing.js"
]);

export function isRetiredSetupSourceFile(name) {
  return typeof name === "string" && retiredSources.has(name);
}
