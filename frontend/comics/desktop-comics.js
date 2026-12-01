// Desktop /comics: a four-tab workspace using the shared app header.
// Collection owns saved Library data; the other panels use the existing Comics
// providers through the companion panel module. Desktop Home is unchanged.
import { bindTabs, escapeHtml, setActiveTab } from "../ui/ui.js";
import { t } from "../ui/ui-i18n.js";
import { checkComicsEnabled, comicsEnabled } from "./comics-enabled.js";
import { hasMountedFeatured, showFeatured } from "./comics-browser.js";
import { installComicsEvents } from "./feature.js";
import { mountDesktopComicsCollection } from "./desktop-comics-collection.js";
import { mountDesktopComicsPanel } from "./desktop-comics-panels.js";

const STYLESHEET = "/frontend/comics/desktop-comics.css";
const TABS = Object.freeze([
  ["collection", "Collection"],
  ["updates", "Updates"],
  ["sources", "Sources"],
  ["discover", "Discover"],
]);
const ALLOWED = new Set(TABS.map(([name]) => name));
const instances = new WeakMap();

const tabFromQuery = (search = "") => {
  const tab = new URLSearchParams(search).get("tab");
  return ALLOWED.has(tab) ? tab : "collection";
};
const queryFor = (tab, search = "") => {
  const params = new URLSearchParams(search);
  if (tab === "collection") params.delete("tab");
  else params.set("tab", tab);
  // Source selection belongs to the Sources subroute, never another tab.
  if (tab !== "sources") { params.delete("source"); params.delete("mode"); }
  const query = params.toString();
  return query ? "?" + query : "";
};

function ensureStylesheet(doc) {
  if ([...doc.querySelectorAll('link[rel="stylesheet"]')]
    .some((link) => link.getAttribute("href") === STYLESHEET)) return;
  const link = doc.createElement("link");
  link.rel = "stylesheet";
  link.href = STYLESHEET;
  link.dataset.desktopComics = "true";
  doc.head?.append(link);
}

function retire(instance) {
  if (!instance) return;
  ++instance.generation;
  const dispose = instance.cleanup;
  instance.cleanup = null;
  if (typeof dispose === "function") {
    try { dispose(); } catch (error) { console.error("Comics tab cleanup failed:", error); }
  }
  instance.panel?.replaceChildren();
  instance.active = "";
  instance.routeSearch = "";
}

function clearInactiveHomeComics(section) {
  // The legacy Home Comics renderer can leave a mounted #comic-browser while
  // navigation selects /comics. Clear only that inactive Comics tree so IDs,
  // provider subscriptions and shelf controls cannot compete.
  const home = section.ownerDocument.getElementById("view-home");
  if (!home || home.classList.contains("is-active")) return;
  const rows = home.querySelector("#home-rows");
  const comicsBody = rows?.querySelector(":scope > .comics-home-body");
  if (!comicsBody) return;
  comicsBody.remove();
  rows.removeAttribute("aria-busy");
  const hero = home.querySelector("#home-hero");
  if (hero) {
    const owned = hasMountedFeatured(hero);
    hero.replaceChildren();
    hero.hidden = true;
    if (owned) showFeatured(null, []);
  }
}

function currentRoute(section, instance) {
  return section.classList.contains("is-active")
    && section.ownerDocument.defaultView?.location?.pathname?.replace(/\/$/, "") === "/comics"
    && comicsEnabled() && instances.get(section) === instance;
}

function show(section, ctx, { force = false } = {}) {
  const instance = instances.get(section);
  if (!instance || !section.classList.contains("is-active")) return;
  if (!comicsEnabled()) {
    retire(instance);
    // Avoid reentering featureHost.showView from its own activate callback.
    queueMicrotask(() => {
      if (section.classList.contains("is-active") && !comicsEnabled())
        ctx.switchView?.("home", { historyMode: "replace" });
    });
    return;
  }
  const win = section.ownerDocument.defaultView;
  const tab = tabFromQuery(win?.location?.search || "");
  setActiveTab(instance.tabs, tab);
  instance.panel.setAttribute("aria-labelledby", "desktop-comics-tab-" + tab);
  instance.panel.dataset.comicsTab = tab;
  // Sources has a nested URL (exact source + Popular/Latest). Re-entering the
  // same outer tab via Back must remount when its nested query changed.
  if (!force && instance.active === tab && instance.cleanup
    && (tab !== "sources" || instance.routeSearch === (win?.location?.search || ""))) return;

  retire(instance);
  clearInactiveHomeComics(section);
  instance.active = tab;
  instance.routeSearch = win?.location?.search || "";
  const token = instance.generation;
  const isCurrent = () => instance.generation === token && instance.active === tab
    && currentRoute(section, instance) && tabFromQuery(win?.location?.search) === tab;
  try {
    const cleanup = tab === "collection"
      ? mountDesktopComicsCollection(instance.panel, ctx, { isCurrent })
      : mountDesktopComicsPanel(instance.panel, tab, ctx, { isCurrent });
    // The panel contract returns synchronous cleanup, not a promise. If route
    // ownership changed during mount, dispose immediately.
    if (!isCurrent()) {
      if (typeof cleanup === "function") cleanup();
      return;
    }
    instance.cleanup = typeof cleanup === "function" ? cleanup : () => {};
  } catch (error) {
    if (!isCurrent()) return;
    instance.panel.innerHTML = '<div class="desktop-comics-panel-error" role="alert">'
      + escapeHtml(String(error?.message || t("Couldn't load comics")))
      + '<button class="ui-btn ui-btn--secondary" type="button" data-desktop-comics-retry>'
      + escapeHtml(t("Try again")) + "</button></div>";
    instance.cleanup = () => {};
  }
}

function checkEnabledLater(section, ctx) {
  const instance = instances.get(section);
  if (!instance) return;
  const generation = ++instance.settingsCheck;
  void checkComicsEnabled(ctx).then(() => {
    if (instances.get(section) !== instance || instance?.settingsCheck !== generation) return;
    if (!comicsEnabled() && section.classList.contains("is-active")) {
      retire(instance);
      ctx.switchView?.("home", { historyMode: "replace" });
    }
  });
}

export const desktopComicsView = Object.freeze({
  id: "comics",
  route: "/comics",
  label: "Comics",
  keepQuery: true,
  nav: {
    after: "library",
    icon: '<svg viewBox="0 0 24 24"><path d="M4 5.5c3.3-1.3 6-1 8 1v13c-2-2-4.7-2.3-8-1z"/><path d="M20 5.5c-3.3-1.3-6-1-8 1v13c2-2 4.7-2.3 8-1z"/></svg>',
  },
  mount(section, ctx) {
    ensureStylesheet(section.ownerDocument);
    section.classList.add("comics-route", "desktop-comics-route");
    const buttons = TABS.map(([value, label]) =>
      '<button type="button" class="ui-tab" role="tab" id="desktop-comics-tab-' + value
      + '" data-value="' + value + '" data-i18n="' + label
      + '" aria-controls="desktop-comics-panel" aria-selected="false" tabindex="-1">'
      + escapeHtml(t(label)) + "</button>").join("");
    section.innerHTML = '<div class="desktop-comics-page" role="region" aria-label="' + escapeHtml(t("Comics")) + '">'
      + '<div class="desktop-comics-tabs ui-tabs" role="tablist" aria-label="' + escapeHtml(t("Comics sections")) + '">'
      + buttons + "</div>"
      + '<div class="desktop-comics-panel" id="desktop-comics-panel" role="tabpanel" tabindex="0" '
      + 'aria-labelledby="desktop-comics-tab-collection"></div></div>';
    const tabs = section.querySelector(".desktop-comics-tabs");
    const panel = section.querySelector("#desktop-comics-panel");
    const instance = { tabs, panel, cleanup: null, generation: 0, settingsCheck: 0, active: "", routeSearch: "" };
    instances.set(section, instance);
    bindTabs(tabs, {
      onChange(tab) {
        if (!ALLOWED.has(tab) || !currentRoute(section, instance)) return;
        const query = queryFor(tab, section.ownerDocument.defaultView?.location?.search || "");
        ctx.switchView?.("comics", { query, historyMode: "push" });
      },
    });
    section.addEventListener("click", (event) => {
      if (!currentRoute(section, instance)) return;
      if (!event.target.closest('[data-desktop-comics-retry], [data-comics-action="retry"]')) return;
      event.stopPropagation();
      show(section, ctx, { force: true });
    });
    installComicsEvents(ctx);
  },
  activate(section, ctx) {
    show(section, ctx);
    checkEnabledLater(section, ctx);
  },
  deactivate(section) {
    const instance = instances.get(section);
    if (instance) ++instance.settingsCheck;
    retire(instance);
  },
});

export const desktopComicsFeature = Object.freeze({ id: "desktop-comics", views: [desktopComicsView] });
