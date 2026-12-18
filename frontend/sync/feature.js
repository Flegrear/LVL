// Settings › Library › Sync: keep the Library the same on every device. The card shows the
// three places a synced copy can live; picking one shows its steps. The server does the work
// (backend/sync); this card shows the current step and refreshes while it is on screen.
import { buttonMarkup, confirmDialog, escapeHtml as esc, icon, toast } from "../ui/ui.js";
import { captureFocus } from "../ui/focus-lifecycle.js";

const CHOICE_KEY = "lvl-sync-option-v1";
const TAB_PENDING_LIBRARY_KEY = "blackline-db-library-pending-tab-v1";
// Each open window acknowledges only revisions actually applied to its own
// Library. The server's reloadNeeded count is global and cannot certify a
// specific view after another tab has refreshed.
const syncViewFeedback = { kind: "", revision: 0, since: 0 };
const OPTIONS = [
  { id: "github", label: "GitHub", ready: true },
  { id: "google", label: "Google Drive", ready: false, text: "Sign in with Google, and LVL keeps the copy in a hidden folder only LVL can see." },
  { id: "folder", label: "A folder", ready: false, text: "Pick a folder that Syncthing, Google Drive or OneDrive already syncs, and LVL keeps the copy there." },
];
// GitHub fills in the token's name and permission; the repository is chosen on the page.
const syncRepoName = (status) => status.repoName || "lvl-sync";
const newTokenUrl = (repo) => {
  const description = encodeURIComponent(`LVL sync, only the ${repo} repository`);
  return `https://github.com/settings/personal-access-tokens/new?name=LVL%20sync&description=${description}&contents=write`;
};

const ago = (ms) => {
  if (!ms) return "Not yet";
  const seconds = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (seconds < 60) return "Just now";
  if (seconds < 3600) return `${Math.round(seconds / 60)} min ago`;
  return new Date(ms).toLocaleString(document.documentElement.lang || undefined, { dateStyle: "medium", timeStyle: "short" });
};
const action = (label, name, variant = "secondary", extra = {}) => buttonMarkup({ label, variant, size: "sm", attrs: { "data-sync": name, "data-focus-key": `sync-action:${name}`, ...extra } });
const external = (href, label, variant = "secondary") => `<a class="ui-btn ui-btn--${variant} ui-btn--sm sync-link" data-focus-key="sync-link:${esc(href)}" href="${esc(href)}" target="_blank" rel="noopener noreferrer"><span>${esc(label)}</span>${icon("arrow-right")}</a>`;
const line = (text, { error = false, busy = false } = {}) => (text
  ? `<p class="ui-status${error ? " ui-status--error" : ""}"${error ? ' role="alert"' : ""}>${busy ? '<span class="sync-spinner" aria-hidden="true"></span>' : ""}<span>${esc(text)}</span></p>` : "");
const errorLine = (status) => line(status.lastError, { error: true });
const field = (label, input) => `<label class="settings-field"><span>${esc(label)}</span>${input}</label>`;
const repoLink = (status) => (status.repo ? `<a class="sync-repo" href="https://github.com/${esc(status.repo)}" target="_blank" rel="noopener noreferrer">${esc(status.repo)}</a>` : esc(syncRepoName(status)));

function syncStatusText(status) {
  if (document.getElementById("library-persistence-conflict"))
    return "Local Library edits need your choice before they can be synced. Your unsaved copy is preserved.";
  try {
    if (sessionStorage.getItem(TAB_PENDING_LIBRARY_KEY))
      return "Local Library write pending. Your changes are kept here until they are saved and synced.";
  } catch { /* Session storage may be disabled; in-memory CAS still protects writes. */ }
  if (Number(status.retryAt) > Date.now())
    return `GitHub rate limit. The next sync attempt is scheduled for ${new Date(status.retryAt).toLocaleTimeString(document.documentElement.lang || undefined, { hour: "numeric", minute: "2-digit" })}.`;
  if (status.lastError)
    return "The shared copy could not be checked. Local Library changes are preserved; review the error below.";
  if (status.syncing) return "Saved on this device. Syncing with GitHub now.";
  if (syncViewFeedback.kind === "applied" && Date.now() - syncViewFeedback.since < 30_000)
    return "Changes received and applied to this window's Library.";
  if (syncViewFeedback.kind === "waiting")
    return "Incoming changes are waiting for a safe Library refresh. Local edits are preserved.";
  if (syncViewFeedback.kind === "checked" || Number(status.lastCheckedAt) > 0)
    return "Shared copy checked. This window's Library is up to date.";
  return "Saved on this device. The shared copy is checked automatically while LVL is open.";
}

// Numbered steps: each with what to do and, when there's one, the button that does it.
const steps = (list) => `<ol class="sync-steps">${list.map((item, n) => `<li class="sync-step${item.done ? " is-done" : ""}">`
  + `<span class="sync-step__mark" aria-hidden="true">${item.done ? icon("check") : n + 1}</span>`
  + `<span class="sync-step__text"><strong>${esc(item.title)}</strong>${item.text ? `<small>${esc(item.text)}</small>` : ""}</span>`
  + (item.action || "") + "</li>").join("")}</ol>`;
const createRepoStep = (status) => ({ title: `Create the repository ${syncRepoName(status)}`, text: "Private, in your GitHub account. The page opens filled in.", action: external(status.newRepoUrl, "Create") });

function tokenSetup(status) {
  const repo = syncRepoName(status);
  return steps([
    createRepoStep(status),
    { title: "Create a token for it", text: `Under Repository access choose Only select repositories › ${repo}. Contents: Read and write.`, action: external(newTokenUrl(repo), "Create") },
    { title: "Paste the token", text: "It stays on this device and is only sent to GitHub." },
  ]) + `<form class="sync-form" data-sync-form="token" autocomplete="off">`
    + field("Token", '<input name="token" type="password" data-focus-key="sync-token" autocomplete="off" spellcheck="false" placeholder="github_pat_…" required />')
    + buttonMarkup({ label: "Connect", variant: "primary", type: "submit", attrs: { "data-focus-key": "sync-submit-token" } }) + "</form>";
}

// Signed in: who and where, with Disconnect.
const account = (status) => `<div class="sync-account"><span class="sync-account__text"><strong>${esc(status.login || "GitHub")}</strong>`
  + `<small>${status.mode === "token" ? "Connected with a token" : status.renew ? "Signed in · renews itself" : "Signed in until you disconnect"}</small></span>`
  + `${action("Disconnect", "disconnect", "ghost")}</div>`;

const recoveryActions = (status) => {
  const pending = status.recovery?.pending
    ? `<p class="settings-hint">Your previous sync has pending local edits or an unfinished journal. Reconnect its original GitHub account to continue, or archive the pending sync locally before disconnecting.</p>`
      + action("Archive pending sync and disconnect", "archive-disconnect", "secondary") : "";
  const archives = status.canResumeArchived ? (status.archivedRecoveries || []) : [];
  return pending + (archives.length ? `<div class="sync-recoveries"><p class="settings-hint">Local recovery archives are stored on this device. Restore one and reconnect its original account before syncing.</p>`
    + archives.map((item) => `<div class="settings-actions"><span>${esc(item.repo || "Previous GitHub sync")}</span>${action("Restore pending sync", "resume-archive", "secondary", { "data-recovery-id": item.id })}</div>`).join("") + `</div>` : "");
};

const stat = (label, value, note = "") => `<div class="ui-stat"><span class="ui-stat__label">${esc(label)}</span><span class="ui-stat__value">${esc(value)}</span>`
  + (note ? `<span class="ui-stat__note">${esc(note)}</span>` : "") + "</div>";

export function syncSizeRecoveryMarkup(detail) {
  if (!detail || !["preapply", "prepared"].includes(detail.phase)
    || (detail.phase === "preapply") !== (detail.reason === "local_limit")
    || !Number.isSafeInteger(detail.chunk) || detail.chunk < 1
    || !Number.isSafeInteger(detail.chunks) || detail.chunks < detail.chunk || detail.chunks > 999999
    || !Number.isSafeInteger(detail.records) || detail.records < 1 || detail.records > 2000
    || !Number.isSafeInteger(detail.limitBytes) || detail.limitBytes < 1 || detail.limitBytes > 64 * 1024 * 1024)
    return "";
  const reasons = {
    local_limit: "This operation has not uploaded any change files. The local size check refused it.",
    missing: "No matching remote file was found. LVL cannot establish whether an earlier upload succeeded.",
    different: "The original remote file contains different records. LVL cannot acknowledge or replace it.",
    unreadable: "The original remote file could not be verified within the safety limits.",
    changed: "The remote file changed during verification. LVL cannot acknowledge that version.",
    provider_limit: "GitHub refused the file size and no matching committed file could be verified.",
  };
  if (!Object.hasOwn(reasons, detail.reason)) return "";
  const heading = detail.phase === "prepared" ? "Pending immutable sync needs recovery" : "Local sync size limit reached";
  const guidance = detail.phase === "prepared"
    ? "Keep the original private repository and this recovery journal. Do not delete or overwrite remote files, repartition the journal, or downgrade LVL. Retry after the original file or size issue is resolved; share these numbers with support if needed."
    : "Keep the local edits and recovery journal. Retry after resolving the size issue through normal Library edits or a compatible recovery build. Do not downgrade or delete sync history.";
  return `<div class="sync-panel" data-sync-size-recovery><p class="settings-hint"><strong>${esc(heading)}</strong> · Chunk ${detail.chunk} of ${detail.chunks} · ${detail.records} records · Local limit ${detail.limitBytes} bytes</p>`
    + `<p class="settings-hint">${esc(reasons[detail.reason])} ${esc(guidance)}</p>`
    + `<p class="settings-hint">Archiving preserves the pending sync locally; it does not complete publication. Restore the archive and reconnect the original account before continuing.</p>`
    + action("Archive pending sync and disconnect", "archive-disconnect", "secondary") + "</div>";
}

function githubPanel(status, ui) {
  if (status.step === "start") {
    if (!status.appReady || ui.showToken) {
      return tokenSetup(status) + (status.appReady ? action("Sign in with GitHub instead", "hide-token", "ghost") : "") + recoveryActions(status) + errorLine(status);
    }
    return `<div class="sync-signin">${action("Sign in with GitHub", "start", "primary")}`
      + `<label class="ui-switch settings-switch-row" for="sync-renew"><input id="sync-renew" data-focus-key="sync-renew" type="checkbox"${ui.renew ? " checked" : ""} /><span class="ui-switch__track" aria-hidden="true"></span>`
      + `<span class="settings-learning-copy"><strong>Renew the sign-in by itself</strong><small>Each sign-in lasts 8 hours and renews while LVL runs. Off: it lasts until you disconnect.</small></span></label></div>`
      + action("Use a token instead", "show-token", "ghost") + recoveryActions(status) + errorLine(status);
  }
  if (status.step === "device") {
    const minutes = Math.max(0, Math.round((status.device.expiresAt - Date.now()) / 60000));
    return `<p class="settings-hint">Enter this code on GitHub to let LVL use ${esc(syncRepoName(status))}.</p>`
      + `<div class="sync-code"><span>${esc(status.device.userCode)}</span>${action("Copy", "copy", "ghost")}</div>`
      + `<div class="settings-actions">${external(status.device.verificationUri, "Open GitHub", "primary")}${action("Cancel", "cancel", "ghost")}</div>`
      + line(`Waiting for GitHub. The code works for ${minutes} more min.`, { busy: true }) + errorLine(status);
  }
  if (status.step === "repo") {
    const repo = syncRepoName(status);
    if (!status.repoMissing) return account(status) + line(`Looking for ${repo}…`, { busy: true }) + errorLine(status);
    return account(status) + `<p class="settings-hint">LVL can't see a private repository named ${esc(repo)} in this account yet.${status.mode === "token" ? " Check that your token has access to it and Contents: Read and write." : ""}</p>`
      + steps([createRepoStep(status), ...(status.mode === "token" ? [] : [{ title: "Give LVL access to it",
        text: `Only select repositories › ${repo} › Install.`, action: status.installUrl ? external(status.installUrl, "Open") : "" }])])
      + `<div class="settings-actions">${action("Check again", "find", "primary")}</div>` + errorLine(status);
  }
  if (status.step === "options") {
    return account(status) + `<p class="settings-hint">LVL keeps your tracking list in ${repoLink(status)} as plain files you can read on GitHub.</p>`
      + `<form class="sync-start" data-sync-form="begin" autocomplete="off">`
      + `<label class="ui-switch settings-switch-row" for="sync-encrypt"><input id="sync-encrypt" name="encrypt" data-focus-key="sync-encrypt" type="checkbox"${ui.encrypt ? " checked" : ""} />`
      + `<span class="ui-switch__track" aria-hidden="true"></span><span class="settings-learning-copy"><strong>Encrypt with a passphrase</strong>`
      + `<small>Optional. GitHub then only stores unreadable files.</small></span></label>`
      + `<div class="sync-pass"${ui.encrypt ? "" : " hidden"}><div class="sync-pass__fields">`
      + field("Passphrase", '<input name="pass" type="password" data-focus-key="sync-begin-pass" autocomplete="new-password" placeholder="At least 8 characters" />')
      + field("The same again", '<input name="again" type="password" data-focus-key="sync-begin-again" autocomplete="new-password" />') + "</div>"
      + `<p class="settings-hint">You type it once on each device. If it's lost, the synced copy can't be read, but every device keeps its own data.</p></div>`
      + `<div class="settings-actions">${buttonMarkup({ label: "Start syncing", variant: "primary", type: "submit", attrs: { "data-focus-key": "sync-submit-begin" } })}</div></form>` + errorLine(status);
  }
  if (status.step === "passphrase") {
    return account(status) + `<p class="settings-hint">${repoLink(status)} is encrypted. Enter the passphrase you chose on your other device.</p>`
      + `<form class="sync-form" data-sync-form="pass" autocomplete="off">${field("Passphrase", '<input name="pass" type="password" data-focus-key="sync-join-pass" autocomplete="off" required />')}`
      + buttonMarkup({ label: "Join", variant: "primary", type: "submit", attrs: { "data-focus-key": "sync-submit-pass" } }) + "</form>" + errorLine(status);
  }
  const problems = [status.skippedFiles ? `${status.skippedFiles} unreadable file${status.skippedFiles === 1 ? "" : "s"} skipped` : "",
    status.refused ? `${status.refused} invalid change${status.refused === 1 ? "" : "s"} ignored` : ""].filter(Boolean).join(" · ");
  return account(status)
    + `<div class="ui-stat-group sync-stats">${stat("Last synced", status.syncing ? "Syncing…" : ago(status.lastSyncAt))}${stat("Sent", String(status.sent))}${stat("Received", String(status.received))}</div>`
    + `<p class="settings-hint">${repoLink(status)} · ${status.encrypted ? "Encrypted with your passphrase" : "Plain files"} · Checked every 10 s while LVL is open</p>`
    + (problems ? line(problems) : "")
    + line(syncStatusText(status))
    + syncSizeRecoveryMarkup(status.sizeRecovery)
    + (status.destinationConfirmationRequired
      ? '<p class="settings-hint">An older unfinished sync has no saved repository identity. Review the original private repository before allowing the pending changes to be published.</p>'
        + action("Review original repository", "bind-destination", "primary")
      : `<div class="settings-actions">${action(status.sizeRecovery ? "Retry sync" : "Sync now", "now", "primary")}</div>`) + errorLine(status);
}

// Confirmation is tied to the exact identity returned by the preview, never
// just the displayed owner/repository name. The backend re-verifies it.
export async function reviewSyncDestination(request, confirm, stillCurrent = () => true) {
  const preview = await request("recovery/bind-destination", {});
  const d = preview?.destination;
  if (typeof preview?.repo !== "string" || !preview.repo ||
      !Number.isSafeInteger(d?.accountId) || d.accountId <= 0 ||
      !Number.isSafeInteger(d?.repositoryId) || d.repositoryId <= 0 ||
      typeof d?.branch !== "string" || !d.branch || !stillCurrent())
    throw new Error("The original sync destination could not be verified");
  const destination = { accountId: d.accountId, repositoryId: d.repositoryId, branch: d.branch };
  const sure = await confirm({
    title: "Resume this older pending sync?",
    confirmLabel: "Confirm original repository",
    text: `Verify this is the original private repository: ${preview.repo} · branch ${d.branch} · repository ID ${d.repositoryId} · account ID ${d.accountId}. This binds the preserved pending changes to that exact destination. If you are unsure, cancel; your local edits remain safe.`,
  });
  if (!sure || !stillCurrent()) return;
  return request("recovery/bind-destination", { destination });
}

// The initial browser migration may arrive after sync has already created
// Library rows. Its unmatched entries are held in a durable server receipt,
// never copied into Library until the user reviews an exact revision.
function legacyRecoveryPanel(ui) {
  const count = Number(ui.legacySummary?.pending) || 0;
  if (!count) return "";
  let markup = `<div class="sync-panel"><p class="settings-hint">${count} older Library entr${count === 1 ? "y needs" : "ies need"} review before it can be restored. Your current synced Library stays unchanged.</p>`;
  if (!ui.legacyReview) return markup + action("Review older Library entries", "bootstrap-review") + "</div>";
  const start = ui.legacyPage * 20;
  const batch = ui.legacyReview.slice(start, start + 20);
  markup += batch.map(({ entry, kind }, index) => {
    const title = String(entry.displayTitle || entry.title || entry.id).slice(0, 160);
    const label = kind === "overlap"
      ? "Different historical version; the synced record remains authoritative"
      : "Missing from the synced Library";
    return `<div class="settings-actions"><span><strong>${esc(title)}</strong><small>${esc(label)}</small></span>`
      + action("Keep current", "bootstrap-keep", "ghost", { "data-legacy-index": start + index })
      + (kind === "candidate" ? action("Restore older", "bootstrap-restore", "secondary", { "data-legacy-index": start + index }) : "")
      + "</div>";
  }).join("");
  if (start > 0) markup += action("Previous entries", "bootstrap-prev", "ghost");
  if (start + 20 < ui.legacyReview.length) markup += action("More entries", "bootstrap-next", "ghost");
  return markup + "</div>";
}

function view(status, ui) {
  const connected = status.step !== "start";
  const picked = connected ? "github" : ui.choice;
  const chips = `<div class="ui-chip-row settings-sync-options" role="group" aria-label="Where LVL keeps the synced copy">${OPTIONS.map((option) =>
    `<button type="button" class="ui-chip" data-sync-option="${option.id}" data-focus-key="sync-option:${option.id}" aria-pressed="${picked === option.id}"${connected && option.id !== "github" ? " disabled" : ""}>`
    + `${esc(option.label)}${option.ready ? "" : '<span class="ui-chip__count">Soon</span>'}</button>`).join("")}</div>`;
  if (!picked) return `<p class="settings-hint">Your Library, where you are in each video and chapter, your ratings and your comics, the same on every device. Choose where LVL keeps the synced copy.</p>${chips}${legacyRecoveryPanel(ui)}`;
  const option = OPTIONS.find((item) => item.id === picked);
  const panel = option.ready ? githubPanel(status, ui)
    : `<div class="sync-soon"><span class="ui-badge ui-badge--outline">Soon</span><p class="settings-hint">${esc(option.text)}</p></div>`;
  return `${chips}<div class="sync-panel">${panel}</div>${legacyRecoveryPanel(ui)}`;
}

async function appStateRequest(path, body) {
  const response = await fetch(`/api/app-state/${path}`, body === undefined
    ? { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(8_000) }
    : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(String(payload.message || payload.error || "Library recovery could not be completed").slice(0, 300));
    error.status = response.status;
    throw error;
  }
  return payload;
}


async function call(path, body) {
  const response = await fetch(`/api/sync/${path}`, body === undefined ? { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(8_000) }
    : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const code = String(data?.code || data?.error || `HTTP_${response.status}`);
    const safeServerMessage = typeof data?.error === "string" && !/^[a-z0-9_]+$/.test(data.error) ? data.error : null;
    const message = data?.message || data?.detail || safeServerMessage
      || (response.status === 409 ? "The synced copy changed. Review the Library conflict and retry."
        : response.status === 401 || response.status === 403 ? "Sync access was denied. Reconnect your account or check access."
          : response.status === 429 ? "Sync is rate limited. Retry when GitHub allows another request."
            : response.status === 503 ? "Sync is temporarily unavailable. Your local changes are preserved; retry."
              : (/^[a-z0-9_]+$/.test(code) ? `Sync request failed (HTTP ${response.status}). Retry or check the account connection.` : code));
    const error = new Error(message);
    error.status = error.httpStatus = response.status;
    error.code = code;
    error.detail = data?.detail || data?.message || code;
    error.recovery = data?.recovery || null;
    error.sizeRecovery = data?.sizeRecovery || null;
    throw error;
  }
  return data;
}

function mount(card, ctx) {
  card.dataset.syncMounted = "1";
  card.querySelector(".settings-card__head")?.insertAdjacentHTML("beforeend", '<span class="ui-badge ui-badge--outline settings-sync-badge" hidden></span>');
  card.insertAdjacentHTML("beforeend", '<div class="settings-sync-body"></div><p class="ui-status ui-status--error" role="alert" data-sync-action-error hidden><span></span></p>');
  const body = card.querySelector(".settings-sync-body");
  const badge = card.querySelector(".settings-sync-badge");
  const actionFeedback = card.querySelector("[data-sync-action-error]");
  let status = { step: "loading" };
  let statusError = "";
  const ui = { choice: localStorage.getItem(CHOICE_KEY) || "", showToken: false, encrypt: false, renew: true,
    legacySummary: null, legacyReview: null, legacyPage: 0 };
  let shown = "";
  let shownStep;
  let timer = 0;
  let finding = false;
  let intent = 0;
  let refreshRevision = 0;
  let inputRevision = 0;
  let actionError = "";
  let recoveryActionError = false;
  let sizeActionError = false;
  const showActionError = () => {
    if (!actionFeedback) return;
    actionFeedback.hidden = !actionError;
    const message = actionFeedback.querySelector("span");
    if (message) message.textContent = actionError;
  };
  const onVisibleTab = () => card.isConnected && !card.closest('[role="tabpanel"][hidden]');
  const render = ({ discardSubmittedDraft = false } = {}) => {
    if (!onVisibleTab()) return;
    // Preserve drafts while their form is current. An authoritative step change
    // can make an old form invalid, including when another window connects.
    const editables = [...body.querySelectorAll('input[type="password"], input[type="text"], input:not([type]), textarea')];
    if (!discardSubmittedDraft && status.step === shownStep
      && (editables.includes(document.activeElement) || editables.some((input) => input.value))) return;
    const markup = status.step === "loading"
      ? line(statusError || "Checking sync status…", { error: Boolean(statusError), busy: !statusError })
      : view(status, ui);
    if (markup === shown) return;
    const previous = card.ownerDocument.activeElement;
    const owned = body.contains(previous);
    const key = owned ? previous.getAttribute("data-focus-key") : null;
    const ticket = captureFocus(body);
    shown = markup;
    shownStep = status.step;
    body.innerHTML = markup;
    const candidates = key === null ? [] : [...body.querySelectorAll("[data-focus-key]")]
      .filter((node) => node.getAttribute("data-focus-key") === key);
    const sameAction = candidates.length === 1 && !candidates[0].disabled && !candidates[0].hidden
      && candidates[0].getClientRects().length > 0;
    const heading = card.querySelector(".settings-card__head h2");
    if (owned && !sameAction && heading) heading.tabIndex = -1;
    ticket.restore({ fallback: owned && !sameAction ? heading : null });
    if (badge) {
      badge.textContent = status.step === "ready" ? "On" : ["loading", "start"].includes(status.step) ? "" : "Setting up";
      badge.hidden = !badge.textContent;
    }
  };
  const refresh = async () => {
    const requestIntent = intent;
    const requestRevision = ++refreshRevision;
    const isCurrent = () => onVisibleTab() && requestIntent === intent && requestRevision === refreshRevision;
    let next;
    try {
      next = await call("status");
    } catch {
      if (!isCurrent()) return;
      statusError = "Sync status is unavailable. Retrying…";
      if (status.step !== "loading") status = { ...status, lastError: statusError };
      render();
      return;
    }
    if (!isCurrent()) return;
    statusError = "";
    // A healthy poll can replace an obsolete step. It does not clear
    // a failed action while the user is still working on the same step.
    if ((sizeActionError && next.step === "ready" && !next.syncing && !next.sizeRecovery && !next.lastError)
      || (status.step !== next.step
      && (!recoveryActionError || status.step === "device" && next.step === "ready"))) {
      actionError = "";
      recoveryActionError = false;
      sizeActionError = false;
      showActionError();
    }
    status = next;
    render();

    // Library recovery is independent of the sync wizard and can load later.
    const summaryRequest = appStateRequest("bootstrap-recovery?summary=1").then((summary) => {
      if (!isCurrent()) return;
      ui.legacySummary = summary;
      if (!summary.pending) { ui.legacyReview = null; ui.legacyPage = 0; }
      render();
    }, () => {});

    if (status.step === "repo" && !finding) {
      finding = true;
      try {
        const found = await call("github/find", {});
        if (!isCurrent()) return;
        if (!recoveryActionError) {
          actionError = "";
          showActionError();
        }
        status = found;
      } catch (error) {
        if (!isCurrent()) return;
        status = { ...status, lastError: actionError || error.message };
      } finally { finding = false; }
    }
    render();
    await summaryRequest;
  };
  const loop = () => {
    window.clearTimeout(timer);
    if (!card.isConnected) return;
    // Only while the card is on screen: a hidden Settings tab or a background window asks nothing.
    if (document.hidden || !card.offsetParent) { timer = window.setTimeout(loop, 5000); return; }
    void refresh().finally(() => { timer = window.setTimeout(loop, status.step === "device" || status.syncing ? 2000 : 5000); });
  };
  const run = async (control, task, { form = null } = {}) => {
    if (control?.dataset.syncPending || !card.isConnected) return;
    const actionIntent = ++intent;
    const submittedRevision = inputRevision;
    if (control) {
      control.dataset.syncPending = "1";
      control.setAttribute("aria-disabled", "true");
      control.setAttribute("aria-busy", "true");
      // Native disabled would blur a focused action before the final redraw.
      if (control.ownerDocument.activeElement !== control) control.disabled = true;
    }
    let completed = false;
    try {
      const next = await task();
      if (actionIntent !== intent || !card.isConnected) return;
      const kind = control?.dataset?.sync || form?.dataset?.syncForm;
      const recoveryResolved = ["disconnect", "archive-disconnect", "resume-archive", "token", "now",
        "bootstrap-keep", "bootstrap-restore", "bind-destination"].includes(kind) && Boolean(next || kind !== "bind-destination");
      if (!recoveryActionError || recoveryResolved) {
        actionError = "";
        recoveryActionError = false;
        sizeActionError = false;
        showActionError();
      }
      if (next) status = next;
      completed = true;
    } catch (error) {
      if (actionIntent !== intent || !card.isConnected) return;
      actionError = error.message;
      sizeActionError = Boolean(error.sizeRecovery);
      if (error.sizeRecovery) status = { ...status, sizeRecovery: error.sizeRecovery };
      recoveryActionError = Boolean(error.recovery?.pending || error.status === 401
        || error.sizeRecovery
        || ["sync_pending", "sync_account_mismatch", "sync_generation_changed", "sync_in_progress", "sync_destination_changed", "sync_destination_confirmation_required", "signed-out"].includes(error.code));
      showActionError();
      toast(error.message);
    } finally {
      if (control?.isConnected) {
        control.disabled = false;
        delete control.dataset.syncPending;
        control.removeAttribute("aria-disabled");
        control.removeAttribute("aria-busy");
      }
      if (actionIntent === intent && card.isConnected)
        render({ discardSubmittedDraft: completed && submittedRevision === inputRevision
          && (Boolean(form) || ["disconnect", "archive-disconnect", "resume-archive"].includes(control?.dataset?.sync)) });
    }
  };
  body.addEventListener("input", () => { inputRevision++; });
  body.addEventListener("change", (event) => {
    if (event.target.id === "sync-renew") { ui.renew = event.target.checked; return; }
    if (event.target.name !== "encrypt") return;
    ui.encrypt = event.target.checked;
    const fields = body.querySelector(".sync-pass");
    if (fields) fields.hidden = !ui.encrypt;
  });
  body.addEventListener("submit", (event) => {
    const form = event.target.closest("[data-sync-form]");
    if (!form) return;
    event.preventDefault();
    const submit = form.querySelector('[type="submit"]');
    if (submit?.dataset.syncPending) return;
    const kind = form.dataset.syncForm;
    void run(submit, async () => {
      if (kind === "token") return call("github/token", { token: form.token.value.trim() });
      else if (kind === "pass") return call("passphrase", { passphrase: form.pass.value });
      else if (kind === "begin") {
        const encrypt = form.encrypt.checked;
        if (encrypt && form.pass.value !== form.again.value) throw new Error("The two passphrases are different");
        return call("start", { encrypt, passphrase: encrypt ? form.pass.value : "" });
      }
    }, { form });
  });
  body.addEventListener("click", (event) => {
    const option = event.target.closest("[data-sync-option]");
    if (option && !option.disabled) {
      // The user has chosen a different wizard surface; an older async action
      // may finish on the server, but it no longer owns this visible form.
      ++intent;
      if (!recoveryActionError) {
        actionError = "";
        showActionError();
      }
      ui.choice = option.dataset.syncOption;
      localStorage.setItem(CHOICE_KEY, ui.choice);
      render({ discardSubmittedDraft: true });
      return;
    }
    const target = event.target.closest("[data-sync]");
    if (!target || target.disabled || target.dataset.syncPending) return;
    const name = target.dataset.sync;
    if (name === "show-token" || name === "hide-token") {
      ++intent;
      if (!recoveryActionError) {
        actionError = "";
        showActionError();
      }
      ui.showToken = name === "show-token";
      render({ discardSubmittedDraft: true });
      return;
    }
    if (name === "bootstrap-next" || name === "bootstrap-prev") {
      ui.legacyPage = Math.max(0, ui.legacyPage + (name === "bootstrap-next" ? 1 : -1));
      render({ discardSubmittedDraft: true });
      return;
    }
    void run(target, async () => {
      if (name === "bootstrap-review") {
        const receipt = (await appStateRequest("bootstrap-recovery")).recovery;
        const resolved = new Set(receipt?.resolvedIds || []);
        ui.legacyReview = [
          ...(receipt?.candidates || []).map(entry => ({ entry, kind: "candidate" })),
          ...(receipt?.overlaps || []).map(entry => ({ entry, kind: "overlap" })),
        ].filter(({ entry }) => !resolved.has(String(entry.id)));
        ui.legacyPage = 0;
        ui.legacySummary = { pending: ui.legacyReview.length };
        return;
      }
      if (name === "bootstrap-keep" || name === "bootstrap-restore") {
        const index = Number(target.dataset.legacyIndex);
        const selected = Number.isSafeInteger(index) && ui.legacyReview?.[index];
        if (!selected) throw new Error("This recovery entry changed. Review the pending entries again.");
        const restore = name === "bootstrap-restore";
        const decision = await confirmDialog({
          title: restore ? "Restore this older Library entry?" : "Keep the current synced Library?",
          confirmLabel: restore ? "Restore entry" : "Keep current",
          text: restore
            ? "The entry is added only if its identity is still missing and the Library revision has not changed. If sync deleted it, review carefully before restoring."
            : "Resolve this older entry without changing the current Library. This decision is saved on this device.",
        });
        if (!decision) return;
        // Fetch the current revision immediately before CAS admission. The
        // server verifies it again while holding the same SQLite write lock.
        const library = await appStateRequest("library");
        // Reuse the core's established Library write barrier. It refuses a
        // recovery while this tab has unsaved edits, a pending CAS, a pop-up
        // handoff or an unresolved conflict; the backend checks revision too.
        // Resolve the module only on an actual review click so feature import
        // remains side-effect free during app boot.
        const recovery = await import("../app/saved-state.js");
        const ids = [String(selected.entry.id)];
        const result = restore
          ? await recovery.restoreLegacyLibraryEntries(ids, library.updatedAt)
          : await recovery.keepAcceptedLegacyLibraryEntries(ids, library.updatedAt);
        const receipt = (await appStateRequest("bootstrap-recovery")).recovery;
        const resolved = new Set(receipt?.resolvedIds || []);
        ui.legacyReview = (ui.legacyReview || []).filter(({ entry }) => !resolved.has(String(entry.id)));
        ui.legacySummary = { pending: ui.legacyReview.length };
        ui.legacyPage = Math.min(ui.legacyPage, Math.max(0, Math.ceil(ui.legacyReview.length / 20) - 1));
        if (restore) {
          toast("The selected older Library entry was restored.");
        }
        return;
      }
      if (name === "start") return call("github/start", { renew: body.querySelector("#sync-renew")?.checked !== false });
      else if (name === "cancel") return call("github/cancel", {});
      else if (name === "copy") { await navigator.clipboard?.writeText(status.device?.userCode || ""); toast("Code copied"); }
      else if (name === "find") return call("github/find", {});
      else if (name === "bind-destination") {
        const owner = intent;
        return reviewSyncDestination(call, confirmDialog, () => owner === intent && card.isConnected);
      }
      else if (name === "now") {
        // The core app owns the SQLite CAS queue. Resolve that dependency only
        // through the feature host at click time: importing saved-state here
        // eagerly pulls in app.js and its browser bootstrap during registry
        // imports, including in headless feature-host consumers.
        if (typeof ctx?.flushLibraryPersistenceBeforeSync !== "function")
          throw new Error("Library persistence is unavailable. Sync now was not started.");
        await ctx.flushLibraryPersistenceBeforeSync();
        return (await call("now", {})).status;
      }
      else if (name === "reload") { await call("reload-shown", {}); window.location.reload(); }
      else if (name === "disconnect") {
        const preview = await call("recovery");
        const pending = Boolean(preview.pending?.pending);
        const sure = await confirmDialog({ title: pending ? "Archive pending sync before disconnecting?" : "Disconnect sync on this device?",
          confirmLabel: pending ? "Archive and disconnect" : "Disconnect",
          text: pending ? "The unfinished journal and local sync edits will be archived on this device for later recovery. Reconnect the original account when you restore the archive. The remote copy and your Library remain intact."
            : "Your data on this device stays, and so does the copy on GitHub. You can connect again at any time." });
        if (sure) { ui.showToken = false; ui.encrypt = false; return call("disconnect", { pending: pending ? "archive" : "reject" }); }
      }
      else if (name === "archive-disconnect") {
        const sure = await confirmDialog({ title: "Archive pending sync before disconnecting?", confirmLabel: "Archive and disconnect",
          text: "Keep the unfinished journal and local sync edits in a recovery archive on this device. Restore it later and reconnect the original GitHub account. Your Library and remote copy stay intact." });
        if (sure) { ui.showToken = false; ui.encrypt = false; return call("disconnect", { pending: "archive" }); }
      }
      else if (name === "resume-archive") {
        const id = target.dataset.recoveryId;
        const record = (status.archivedRecoveries || []).find((item) => item.id === id);
        if (!record || !status.canResumeArchived) throw new Error("Refresh the local recovery list before restoring this archive.");
        const sure = await confirmDialog({ title: "Restore this pending sync?", confirmLabel: "Restore sync",
          text: `Restore the pending journal for ${record.repo || "the original account"} on this device. Reconnect its original GitHub account to resume publication.` });
        if (sure) { ui.showToken = false; return call("recovery/resume", { id }); }
      }
    });
  });
  render();
  loop();
  return loop;
}

export const syncFeature = {
  id: "sync",
  styles: ["/frontend/sync/sync.css"],
  start(ctx) {
    let timer = null;
    let busy = false;
    let appliedRevision = null;
    let accountIdentity = null;
    const refresh = async () => {
      if (busy) return;
      busy = true;
      window.clearTimeout(timer);
      try {
        if (!document.hidden) {
          const status = await call("status");
          const identity = [status.step, status.login, status.repo].join("\u0000");
          if (accountIdentity !== identity) {
            accountIdentity = identity;
            appliedRevision = null;
            syncViewFeedback.kind = "";
            syncViewFeedback.revision = 0;
            syncViewFeedback.since = 0;
          }
          if (status.step === "ready" && Number.isSafeInteger(status.libraryRevision)) {
            const accepted = await ctx.refreshSyncedLibrary?.(status.libraryRevision);
            if (accepted) {
              const changed = appliedRevision !== null && status.libraryRevision > appliedRevision;
              const newlyApplied = changed || (appliedRevision === null && status.reloadNeeded);
              if (newlyApplied) {
                syncViewFeedback.kind = "applied";
                syncViewFeedback.since = Date.now();
              } else if (syncViewFeedback.kind !== "applied" || Date.now() - syncViewFeedback.since >= 30_000) {
                syncViewFeedback.kind = "checked";
                syncViewFeedback.since = Date.now();
              }
              syncViewFeedback.revision = status.libraryRevision;
              appliedRevision = Math.max(appliedRevision ?? 0, status.libraryRevision);
              if (status.reloadNeeded) await call("reload-shown", {});
            } else {
              syncViewFeedback.kind = "waiting";
              syncViewFeedback.since = Date.now();
            }
          }
        }
      } catch { /* Offline: the next check retries without disturbing the open view. */ }
      finally {
        busy = false;
        timer = window.setTimeout(refresh, 5000);
      }
    };
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("focus", refresh);
    timer = window.setTimeout(refresh, 500);
  },
  hooks: {
    // Settings › Library was shown: the Sync card at its top.
    "settings:library"({ panel }, ctx) {
      const card = panel?.querySelector("#settings-sync");
      if (!card) return;
      if (card.dataset.syncMounted !== "1") card.syncLoop = mount(card, ctx);
      else card.syncLoop?.();
    },
  },
};
