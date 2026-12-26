# LVL Changelog

## 0.5.2 - 2026-12-26

- Retry interrupted first-frame reads before changing playback modes.
- Report startup failures and distinguish sources attempted from retries.
- Label Subdivx as Spanish-only and simplify subtitle finder notices.
- Review, copy, save, or explicitly send an issue report with selected diagnostic details. Save a report from the Windows tray if the app cannot respond.

## Android 0.4.2 - 2026-12-26

- Retry interrupted first-frame reads before changing playback modes.
- Clarify Spanish subtitle searches and make failure messages easier to read.
- Review and send an issue report with selected diagnostic details.

## Android TV 0.1.2 - 2026-12-26

- This TV distribution uses the shared Android 0.4.2 package with the playback startup improvements.

## 0.5.1 - 2026-12-23

- Restore the desktop window when launching LVL.
- Keep selected subtitles available when restarting or reopening the same video.

## Android 0.4.1 - 2026-12-23

- Keep the video image at its playing size when playback buffers.
- Retain the selected subtitle tracks when reopening the same video or recovering playback.
- Group rewind, play/pause, and forward together on the phone player.

## Android TV 0.1.1 - 2026-12-23

- Retain the selected subtitle tracks when the same video resumes.
- This TV distribution uses the shared Android 0.4.1 package.

## 0.5.0 - 2026-12-18

- Keep player controls on one row as the window narrows. Use More to reach overflow controls by keyboard or mouse.
- Improve catalog, subtitle, and Comics chapter processing by reusing work instead of repeating it.
- Improve recovery when playback starts, changes source, or resumes.

## 0.4.0 - 2026-12-18

- Keep the timeline separate from a single row of playback controls on Android.
- Keep rewind and fullscreen at the edges, and keep source, audio, subtitles, and mute close at hand.
- Keep in-player volume indicators in sync with supported Android hardware controls during playback.
- Fix startup navigation, Library title selection, and the spacing in the Anime catalog.

## Android TV 0.1.0 - 2026-12-18

- Browse movies, series, and anime with a remote. Books and Comics stay available on other platforms.
- Keep directional focus in the closest catalog, Library, Settings, or episode row instead of jumping to the header.
- Start playback fullscreen and wake the controls without accidentally changing playback.
- Stream with a temporary torrent buffer instead of saving a persistent video cache on TV. Device codec support varies.
- Android TV 12 or newer and an ARM64 device are required. The TV label is separate from the shared Android app version.

## 0.4.21 — 2026-12-06

- Find Spanish subtitles through the optional Subdivx (SubX) API key in Settings, alongside existing sources.
- Filter subtitle searches by provider and see download counts when available.
- Improve Add file imports, including older Spanish text encodings, duplicate handling and visible errors for invalid files.
- Restrict subtitle download redirects and support bounded ZIP and RAR subtitle extraction.

## 0.4.2 — 2026-12-06

- Keep embedded and downloaded subtitles aligned as you seek, pause, or resume, including when two subtitle tracks are visible.
- Start checking subtitle timing sooner and show when automatic sync is still in progress.
- Boost volume up to 200% on supported videos. The volume slider now marks its normal-volume midpoint.

## 0.4.1 — 2026-12-02

- Fix Windows installation and reinstallation when Setup runs from a temporary executable.
- Offer the newest full Windows installer so older versions can skip intervening releases. Keep incremental updates in order when no newer full installer is available.

## 0.4.0 — 2026-12-01

### Playback, audio and subtitles

- Keep the chosen Original or H.264 compatibility mode when switching sources and reopening the player.
- Identify incompatible source codecs sooner and hide sources whose names explicitly advertise an unsupported video codec. Sources with no clear codec label can still be checked during playback.
- Improve startup, seek and resume recovery by keeping the last usable frame visible until the new source or seek is ready.
- Keep late audio, subtitle and video responses tied to the source that requested them, so an abandoned source cannot overwrite the current player.
- Reuse subtitle timing and layout work during playback, and stop requests for embedded tracks that the current source no longer needs.
- Improve H.264 conversion seeking with shorter keyframe intervals on supported Windows hardware encoders.
- Distinguish input decoding failures from encoder failures so a bad source does not disable a working hardware encoder.
- Retire abandoned torrent sessions and free resources before they interfere with newer playback.
- Keep source switching within a single episode responsive when several sources have been tried in a row.

### Comics and reading

- Add a dedicated desktop Comics workspace with Discover, Collection, Updates and Sources.
- Put favorite sources at the top of Sources and list the rest alphabetically. Source names include the language where available.
- Offer an in-place update when LVL can identify a replacement for an outdated source ID.
- Open a dedicated Windows verification window for compatible source sites that require a browser check.
- Bring chapter and fullscreen controls next to Back in the reader. Fit width remains in reader settings, and Ctrl+wheel zooms in or out.
- Show **See more…** alongside truncated descriptions so long descriptions can expand in place.
- Keep the source and chapter owner consistent when importing reading data or applying synced progress.
- Preserve ratings when an entire local comic is matched unambiguously to an AniList title.
- Guard against reusing a saved video-linked comic as a blank draft while its source links are still loading.

### Browse, Library and appearance

- Switch the Anime catalog between AniList, Kitsu and MyAnimeList. MyAnimeList requires a client ID.
- Show saved Home lists quickly while refreshing the catalog in the background. Cached Anime discovery results can be reused when an upstream catalog is unavailable.
- Render long rows in batches, defer off-screen card work and prefetch title details on hover.
- Use full-black surfaces, bundled Inter and centered names under posters across Home and Library.
- Simplify Home cards, Top 10 shelves, selected menu options and the header when scrolling.
- Use true black for the dark LVL mark and web favicon.

### Sync and ratings

- Apply compatible older read, source and rating IDs to their canonical records instead of leaving them stuck in the sync queue.
- Preserve newer local edits when a remote device sends a change using a legacy ID.
- Keep replayed chapter deletions tied to the work they originally referred to.
- Preserve an existing rating when a verified catalog ID becomes available after the rating was saved.
- Refuse ambiguous imports that could attach a chapter or reading history to the wrong local comic.

### Updating

- Windows and Android still advance independently. Windows users can install the current Windows package or check **Settings → Updates** in LVL.
- The full Windows installer includes the updated source-verification helpers, extension runner and their notices.

## 0.3.4 — 2026-11-18

- Simplify the Android update status to Updating during active installs, while preserving confirmation, progress and recovery controls.
- Keep Resume buttons directly tappable on phone title pages without activating nearby content.
- Remove the dark background behind the Comics page count while retaining readable text.
- Use outer quarters for Comics page navigation and the middle for reader controls, including RTL and vertical reading.
- Keep reading progress tied to the correct chapter and source during sync and reconnect.
- Cancel pending embedded subtitle requests when playback leaves Watch without a floating player.
- Preserve update handoff state and logs while the verified Windows installer starts.
- License LVL’s first-party code under 0BSD.

## 0.3.3 — 2026-11-14

- Recover Library sync conflicts, refresh remote changes and preserve newer watch and reading progress.
- Retain unchanged Comics cards and show sharper verified MangaDex covers with credit and AniList fallback.
- Preserve keyboard focus, Settings drafts and Windows panel layout; keep secondary phone fullscreen actions in More.
- Search Comics from Home or Library with canceled-request safety, and sort Comics by activity, date, title or reading progress while restoring video sorting.
- Display reader page counts, clearer chapter controls and verified final chapters for the selected source.
- Correct Calendar episode labels when season metadata is missing or providers revise repeated releases.
- Coalesce Android torrent peer request sweeps with bounded scheduling to yield to other event-loop work.

## 0.3.2 — 2026-11-12

- Fix watched and partially watched episodes syncing across devices without losing newer changes.
- Refresh Library progress when changes arrive from another device.
- Improve Android update installation handoff, startup status and completed-update notices.
- Align episode details and improve Library responsiveness on phones.
- Resume Comics from the saved chapter, source and reading position.
- Improve continuous chapter reading and place favorite Comic sources within Comics filters.

## 0.3.1 — 2026-11-11

- Fix loading timelines showing a buffered fragment as the full episode.
- Keep captions aligned with the displayed frame during buffering and resume.
- Load comic pages in order and reduce scrolling work in long chapters.
- Keep watched titles and episodes consistent across Library, sources and synced devices.
- Include all known episodes when marking a season watched and keep Android actions in long-press menus.
- Prevent an Android video startup check from blocking the local server connection.
- Improve Android update recovery when installation finishes before its status notification.

## 0.3.0 — 2026-11-10

- Improve seeking, buffering recovery and source switching while keeping your chosen audio language across episodes.
- Keep source searches and subtitle alignment tied to the current selection, even when earlier requests finish later.
- Protect Library, watched and reading progress during source refreshes, sync and simultaneous edits on different devices.
- Make canceled downloads, imports and Comics tasks stop outdated work instead of changing newer selections.
- Keep Calendar, recommendations and navigation consistent after refreshing titles or quickly switching views.
- Improve Windows and Android update safety by avoiding overlapping attempts and handling interrupted updates more carefully.
- Expand Android Comics with Popular and Latest browsing, bulk chapter read/unread, next-unread continuation and improved phone menus.

## 0.2.6 — 2026-11-07

- Fix watched changes on different episodes conflicting between devices.
- Add recovery for a Library blocked by pending local edits.
- Make saved GitHub sync records and history easier to read.
- Keep update completion notifications available until you read them.

## 0.2.5 — 2026-11-07

- Fix watched episodes and titles added without a playback source syncing between devices.
- Preserve pending local watched and unwatched changes when receiving updates from another device.
- Fix synced playback history choosing the wrong current episode.
- Refresh your Library automatically after receiving synced changes and send progress more promptly.
- Make saved video tracking records easier to identify while preserving encrypted sync.
- Preserve imported AniList status and scores across devices without treating them as another account's edits.

## 0.2.4 — 2026-11-06

- Improve update checks so Windows and Android can update independently from shared releases.
- Improve Watch playback when seeking, pausing and returning to a video.
- Make phone browsing more comfortable with smaller posters and easier filters.
- Refine the comic reader and chapter navigation on smaller screens.
- Fix importing a public AniList list while a different account is connected.

## 0.2.3 — 2026-11-02

- Make Library rename prompts match the rest of LVL.
- Make confirmations for storage, imports and AniList changes open inside LVL.
- Keep the pop-up player available across updates without downloading it again for each version.

## 0.2.2 — 2026-11-01

- Add sync between your devices in Settings › Library: your Library, where you are in each video and chapter, your ratings and your comics, kept in a private GitHub repository.
- Add importing your library, sources and reading progress from a Mihon or Tachiyomi backup in Settings › Comics.
- Make the arrow keys skip back and forward in the player, and hide the pointer with the player controls until the mouse moves.
- Make the comic reader's arrows, side clicks and mouse wheel follow the reading direction.
- Refine Settings: fewer status labels, confirmations in LVL's own window, a simpler Comics switch and check marks for added sources.
- Fix the source details window staying open after adding a source.

## 0.2.1 — 2026-11-01

- Make the pop-up player a borderless window that stays above other apps, with no browser bar.
- Move the pop-up by dragging the video and resize it from its edges; it keeps the video's shape and remembers where you left it.
- Close the pop-up with Escape, ✕ or Return; playback continues in LVL from where the pop-up was.
- Remove the floating player choice from Settings: the pop-up is now the only floating player.

## 0.2.0 — 2026-10-31

- Add Comics: browse, search and read manga, manhwa and manhua, with their own tab on Home and in the Library.
- Read from your own files (CBZ or image folders) or from comic sources you add in Settings › Comics.
- Show a manga's chapters on its anime's page, and comics on series and movie pages.
- Rate comics by volume and keep your manga progress, status and score in sync with AniList.
- Add a switch in Settings › Comics to turn Comics off.
- Move ratings and AniList settings into Settings › Library.
- Move an anime's films into a Movies tab next to its seasons, and fix pages showing another title's films.

## 0.1.18 — 2026-10-31

- Fix two-way rating sync with AniList: your AniList scores now become your LVL ratings, and when both have a different score, AniList's is kept.
- Send LVL ratings to AniList on their own for anime that have no AniList score yet.
- Add Migrate scores from AniList to Settings, to copy your AniList scores into LVL at any time.

## 0.1.17 — 2026-10-31

- Make the whole episode seekable about a minute after it finishes downloading, instead of several minutes later.
- Fix short pauses with the loader during playback when LVL switched to a better copy of the video.
- Keep subtitle size and romanized text the same when switching or adding subtitle tracks during a video.
- Add a subtitle track from the video even when the current part of the episode has no lines; they appear as it plays.
- Remove the line count from subtitle tracks; it belongs to the Learning section.
- Block peers that send damaged data, so downloads don't keep fetching the same parts again.
- Check for updates every hour when automatic updates are on, so new versions arrive the same day.

## 0.1.16 — 2026-10-31

- Show a progress bar while an update downloads and installs.
- Show a notice when an update is ready, with Install now and Later, and confirm it after LVL restarts.
- Open Settings › Updates from the update notification in the bell menu.
- Make automatic updates wait until no video is open.
- Fix the error message and stuck "Installing…" button shown while LVL restarts after an update.
- Fix later parts of a paused video not becoming ready to seek until playback resumed.

## 0.1.15 — 2026-10-31

- Install every update in the background, without the Setup wizard; LVL restarts and reloads its window on its own.
- Remove downloaded update files and files left over from older versions after updating.

## 0.1.14 — 2026-10-31

- Seek instantly in compatible videos, including the parts of an episode that have already downloaded. The timeline shows which parts are ready. Turn it off in Settings › Storage.
- Fix seeking into parts of a video that aren't ready yet, and resuming after a long pause.
- Make seeking, pausing, resuming and switching sources faster and more reliable, with clearer error messages.
- Improve audio track choice, embedded subtitles, subtitle sync and text, and chapter detection.
- Fix newer seasons of some series linking to the original series in the Library; add fallback covers and safer Library and calendar updates.
- Refine Watch and Settings, and make the Windows updater more reliable.

## 0.1.13 — 2026-10-26

- Make subtitles more stable, and remember your audio choice across episodes.
- Simplify Settings and improve the daily update check.

## 0.1.12 — 2026-10-26

- Fix subtitles disappearing when you switch audio tracks; each dub keeps its own subtitle timing.
- Keep subtitles in sync when an audio track fails to switch.
- Fix built-in subtitles stopping when you pick them while they're still loading.

## 0.1.11 — 2026-10-26

- Separate checking for updates from installing them.
- Show in Settings whether an update installs inside the app or needs the full installer.
- Update from 0.1.1 inside the app, without downloading the installer again.

## 0.1.1 — 2026-10-26

- Test the updater: LVL 0.1.0 finds this release and installs it over the current version.
- Show release notes inside LVL.

## 0.1.0 — 2026-10-26

- First public alpha: video playback, customizable subtitles, the Library and discovery.
- Add update settings, and support for small updates installed inside the app.
