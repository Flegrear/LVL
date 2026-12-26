LVL problem reports v1 | desktop

What ships
----------
“Report issue” previews a local JSON document. Nothing is sent automatically or
on Copy / Save JSON. Detailed report is checked by default; uncheck to return
to the original v1 preview without any additional hardware/media fields.
Send report is primary. The receiver is deployed and isolated Windows/Edge
click verification passed. Clicking sends only the exact immutable preview to the fixed
LVL Cloudflare collector. A successful receipt contains a random report ID.
Failures retain Copy/Save and explicit retry; no automatic retry. Optional
Add details accepts a short voluntary reproduction note (v3; detailLevel keeps
minimal/detailed distinct). Obvious sensitive strings are blocked; free text
can still contain private information, so review it before sharing.
The reporter
does not read raw logs, the library, browser
history, URLs, exact timestamps, account/device identifiers or free-form text.
It keeps only the last sanitized incident per surface in this window's memory;
restarting clears it. Save JSON puts a copy on disk only at the user's request.
Sending requires the user to review the destination and explicitly select Send.

Where to test
-------------
Settings > General: Report issue opens the previous incident, or a general
report if none has been observed. Check version, OS family and runtime major,
then copy or save. The JSON on disk and clipboard must match the preview.

Movie > Find sources: a failed lookup or no matches offers Report issue; an
normal list stays uncluttered. On desktop, right-click a suspicious result
and select Report this result. Its list rank and recognized provider may appear;
no title, magnet or identity is included, and it does not start playback.

Player > Playback unavailable: Report issue is available even if recovery
Details have no entries. Test with an unavailable source in personal test data.
Depending on evidence, this records startup/seek/playback, retry and source
counts, and recognized codec/plan/media error. A preflight does not use the
previous source's decoder state. It does not promise to explain every failure.

Player > Find subtitles: look for Report issue after a complete or partial
provider failure, missing catalog ID, failed import, or empty results. A later
successful search clears the action. Back / Escape restores the same finder.
A denied provider (e.g. 401), the application's HTTP status (e.g. 502), and no
HTTP response are different cases. Known provider names are fixed enum values.

Native Windows tray > Save problem report…: the desktop launcher can save a
minimal report even without a loaded page. It presents the exact content and
asks for a save location. Its own backend process state is not a health test.
This menu requires an updated launcher build, not just a refreshed browser tab.

The preview makes a single local health request, after the user opens it, limited
to 1.5 seconds. The detailed query requests safe host buckets only: Node runtime
architecture, available logical threads bucket, RAM GiB bucket and Windows kernel-era
(Windows 10/11 era; not exact edition or build). If offline, browser-reported
logical thread and approximate memory buckets are used where available. Actual
browser hardware/software decoder is not exposed; no capability guess. Verified
MSE producer headers indicate selected FFmpeg encoder implementation/class
(hardware API choice is not proof of decoding hardware); native video headers
are unavailable. No GPU probes or model names. “responded” describes the server NOW, not at the earlier failure.
“no-response” does not prove a server crash. Unknown optional fields are omitted,
not guessed. No absolute time, proxy/peer IP, signal trace, subtitle text, title,
filename, catalog/torrent hash, URLs, machine path, device ID or account goes into
this document. For library privacy, hasCatalogId is only a boolean. Unrelated
existing network operations of the app are not report ingestion.

Future receiver contract
------------------------
problem-report-v1.schema.json (minimal), problem-report-v2.schema.json
(detailed), and problem-report-v3.schema.json (optional note) are the contracts
for the independent receiver. The fixed endpoint has been verified; source activation is ready for release review. Require the supported schema,
surface and code; reject unknown keys, free text, out-of-range numbers and
unsupported versions. Limit body size (e.g. 2 KiB suffices for this flat v1).
Do not store request headers, source IPs, bodies that fail validation, or raw
request logs. Make any abuse protection / infrastructure logging and short data
retention explicit; local validation alone cannot prevent a host from seeing
network metadata. Do not put authentication secrets in the app.

Functional checks (repo root, Windows with Edge and the normal project deps):
  node --test scripts/tests/problem-report.test.js tests/playback-recovery.test.js tests/subdivx-provider.test.js
  node scripts/tests/problem-report-edge.mjs
The Edge check uses a temporary library/profile, the actual local app and mock
provider conditions. It does not stream a third-party movie or fetch subtitles.
