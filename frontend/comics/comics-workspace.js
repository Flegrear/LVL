// One workspace route lifecycle; platform adapters retain their panel implementations and markup.
const TABS = Object.freeze([
  ["collection", "Collection"],
  ["updates", "Updates"],
  ["sources", "Sources"],
  ["discover", "Discover"],
]);
const ALLOWED = new Set(TABS.map(([name]) => name));

export const tabFromQuery = (search = "") => {
  const tab = new URLSearchParams(search).get("tab");
  return ALLOWED.has(tab) ? tab : "collection";
};
export const queryFor = (tab, search = "") => {
  const params = new URLSearchParams(search);
  if (tab === "collection") params.delete("tab");
  else params.set("tab", tab);
  // Source selection belongs to the Sources subroute, never another tab.
  if (tab !== "sources") { params.delete("source"); params.delete("mode"); }
  const query = params.toString();
  return query ? "?" + query : "";
};


export function createComicsWorkspaceView({ platform, after, renderShell, bindTabs, escapeHtml, setActiveTab, t,
  checkComicsEnabled, comicsEnabled, hasMountedFeatured, showFeatured, installComicsEvents, mountCollection, mountPanel }) {
  const prefix = platform + "-comics";
  const stylesheet = "/frontend/comics/" + prefix + ".css";
  const instances = new WeakMap();

  function ensureStylesheet(doc) {
    if ([...doc.querySelectorAll('link[rel="stylesheet"]')]
      .some((link) => link.getAttribute("href") === stylesheet)) return;
    const link = doc.createElement("link");
    link.rel = "stylesheet";
    link.href = stylesheet;
    link.dataset[platform + "Comics"] = "true";
    doc.head?.append(link);
  }

  function retire(instance) {
    if (!instance) return -1;
    const token = ++instance.generation;
    const dispose = instance.cleanup;
    instance.cleanup = null;
    instance.active = "";
    instance.routeSearch = "";
    if (typeof dispose === "function") {
      try { dispose(); } catch (error) { console.error("Comics tab cleanup failed:", error); }
    }
    if (instance.generation === token) instance.panel?.replaceChildren();
    return token;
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
      const token = retire(instance);
      // An obsolete deferred redirect must not displace a later route.
      queueMicrotask(() => {
        if (instances.get(section) === instance && instance.generation === token
          && section.classList.contains("is-active") && !comicsEnabled())
          ctx.switchView?.("home", { historyMode: "replace" });
      });
      return;
    }
    const win = section.ownerDocument.defaultView;
    const tab = tabFromQuery(win?.location?.search || "");
    setActiveTab(instance.tabs, tab);
    instance.panel.setAttribute("aria-labelledby", prefix + "-tab-" + tab);
    instance.panel.dataset.comicsTab = tab;
    // Sources has a nested URL (exact source + Popular/Latest). Re-entering the
    // same outer tab via Back must remount when its nested query changed.
    if (!force && instance.active === tab && instance.cleanup
      && (tab !== "sources" || instance.routeSearch === (win?.location?.search || ""))) return;

    const retiring = retire(instance);
    if (instance.generation !== retiring || !currentRoute(section, instance)) return;
    clearInactiveHomeComics(section);
    instance.active = tab;
    const routeSearch = instance.routeSearch = win?.location?.search || "";
    const token = instance.generation;
    const isCurrent = () => instance.generation === token && instance.active === tab
      && currentRoute(section, instance) && tabFromQuery(win?.location?.search) === tab
      && (tab !== "sources" || (win?.location?.search || "") === routeSearch);
    try {
      const cleanup = tab === "collection"
        ? mountCollection(instance.panel, ctx, { isCurrent })
        : mountPanel(instance.panel, tab, ctx, { isCurrent });
      // The panel contract returns synchronous cleanup, not a promise. If route
      // ownership changed during mount, dispose immediately.
      if (!isCurrent()) {
        if (typeof cleanup === "function") cleanup();
        return;
      }
      instance.cleanup = typeof cleanup === "function" ? cleanup : () => {};
    } catch (error) {
      if (!isCurrent()) return;
      instance.panel.innerHTML = '<div class="' + prefix + '-panel-error" role="alert">'
        + escapeHtml(String(error?.message || t("Couldn't load comics")))
        + '<button class="ui-btn ui-btn--secondary" type="button" data-' + prefix + '-retry>'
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

  return Object.freeze({
    id: "comics",
    route: "/comics",
    label: "Comics",
    keepQuery: true,
    nav: {
      after,
      icon: '<svg viewBox="0 0 24 24"><path d="M4 5.5c3.3-1.3 6-1 8 1v13c-2-2-4.7-2.3-8-1z"/><path d="M20 5.5c-3.3-1.3-6-1-8 1v13c2-2 4.7-2.3 8-1z"/></svg>',
    },
    mount(section, ctx) {
      ensureStylesheet(section.ownerDocument);
      section.classList.add("comics-route");
      if (platform === "desktop") section.classList.add("desktop-comics-route");
      const buttons = TABS.map(([value, label]) =>
        '<button type="button" class="ui-tab" role="tab" id="' + prefix + '-tab-' + value
        + '" data-value="' + value + '" data-i18n="' + label
        + '" aria-controls="' + prefix + '-panel" aria-selected="false" tabindex="-1">'
        + escapeHtml(t(label)) + "</button>").join("");
      section.innerHTML = renderShell(buttons);
      const tabs = section.querySelector("." + prefix + "-tabs");
      const panel = section.querySelector("#" + prefix + "-panel");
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
        if (!event.target.closest('[data-' + prefix + '-retry], [data-comics-action="retry"]')) return;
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
}
