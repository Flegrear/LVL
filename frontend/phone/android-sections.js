// Android-only five-position shell. The existing Watch catalog remains /home;
// playback stays /watch. Desktop and ordinary phone browsers keep their own UI.
import { androidComicsView } from "../comics/android-comics.js";

export function androidSectionsEnabled(win = globalThis.window) {
  return /\bLVL-Android\//.test(win?.navigator?.userAgent || "");
}

// Conventional centered Settings cog (not the sliders used in the legacy nav).
const SETTINGS_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33 1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82 1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>';
const CALENDAR_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><rect x="3.5" y="5.5" width="17" height="15" rx="2"/><path d="M7.5 3.5v4M16.5 3.5v4M3.5 10h17M8 14h3M8 17.5h5"/></svg>';
const BOOKS_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M12 6c-2.8-1.8-5.3-2-9-1v13c3.7-1 6.2-.8 9 1 2.8-1.8 5.3-2 9-1V5c-3.7-1-6.2-.8-9 1ZM12 6v13"/></svg>';
// Comics is a speech-balloon panel, not the open-book silhouette of the
// disabled future Books destination. Only the Android feature registers it.
const COMICS_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M5 4.5h11a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H8l-4 3v-14a2 2 0 0 1 2-2Z"/><path d="M18 8.5h1a2 2 0 0 1 2 2v9l-3-2h-3"/><path d="M8 10h6M8 13h4"/></svg>';
const androidComicsNavView = Object.freeze({
  ...androidComicsView,
  nav: Object.freeze({ ...androidComicsView.nav, icon: COMICS_ICON }),
});
const LEARNING_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="m2.5 9.5 9.5-5 9.5 5-9.5 5-9.5-5ZM6 11.5v5c3.5 2.8 8.5 2.8 12 0v-5M21.5 10v6"/></svg>';

function createHeaderAction(doc, kind, header, ctx) {
  const actions = header?.querySelector(".ui-topbar__actions");
  if (!actions) return null;
  const name = kind === "settings" ? "Settings" : "Calendar";
  const button = doc.createElement("button");
  button.type = "button";
  button.className = `android-header-action android-header-${kind} ui-icon-btn`;
  button.setAttribute("aria-label", name);
  button.setAttribute("title", name);
  button.setAttribute("data-i18n-aria-label", name);
  button.setAttribute("data-i18n-title", name);
  button.innerHTML = kind === "settings" ? SETTINGS_ICON : CALENDAR_ICON;
  button.querySelector("svg")?.setAttribute("aria-hidden", "true");
  button.querySelector("svg")?.setAttribute("focusable", "false");
  button.addEventListener("click", () => {
    const startedOnHome = doc.getElementById("view-home")?.classList.contains("is-active");
    ctx.switchView(kind);
    // A hidden Home-header trigger must not remain the keyboard focus owner.
    if (startedOnHome) {
      const destination = kind === "settings"
        ? doc.querySelector("#section-topbar .android-header-settings")
        : doc.getElementById("section-home-button");
      destination?.focus({ preventScroll: true });
    }
  });
  actions.append(button);
  return button;
}

function setWatchLabel(element, ctx, { caps = false } = {}) {
  if (!element) return;
  const key = caps ? "WATCH" : "Watch";
  element.setAttribute("data-i18n", key);
  element.textContent = ctx.t?.(key) || key;
}

function disableFutureDestination(doc, id, label, ctx) {
  const button = doc.querySelector(`.side-nav .nav-btn[data-view="${id}"]`);
  if (!button) return;
  // Native disabled buttons cannot fire click/keyboard activation, including
  // programmatic click(). The router independently blocks direct view requests.
  button.disabled = true;
  button.setAttribute("aria-disabled", "true");
  button.classList.remove("is-active");
  button.removeAttribute("aria-current");
  button.setAttribute("data-i18n-title", label);
  button.setAttribute("data-i18n-aria-label", label);
  button.title = ctx.t?.(label) || label;
  button.setAttribute("aria-label", ctx.t?.(label) || label);
  const name = button.querySelector(".nav-label");
  if (name) {
    name.setAttribute("data-i18n", label.toUpperCase());
    name.textContent = ctx.t?.(label.toUpperCase()) || label.toUpperCase();
  }
  if (!button.querySelector(".android-nav-soon")) {
    const badge = doc.createElement("span");
    badge.id = `android-${id}-coming-soon`;
    badge.className = "android-nav-soon";
    badge.setAttribute("data-i18n", "Coming soon");
    badge.textContent = ctx.t?.("Coming soon") || "Coming soon";
    button.setAttribute("aria-describedby", badge.id);
    button.querySelector(".nav-icon")?.before(badge);
  }
}

function startAndroidSections(ctx) {
  const win = globalThis.window;
  const doc = win?.document;
  if (!androidSectionsEnabled(win) || !doc?.documentElement) return;
  const html = doc.documentElement;
  if (html.classList.contains("android-sections-active")) return;
  html.classList.add("android-sections-active");

  const watch = doc.querySelector('.side-nav .nav-btn[data-view="watch"]');
  if (watch) {
    delete watch.dataset.androidVideo;
    for (const attr of ["title", "aria-label"]) watch.setAttribute(attr, ctx.t?.("Watch") || "Watch");
    watch.setAttribute("data-i18n-title", "Watch");
    watch.setAttribute("data-i18n-aria-label", "Watch");
    setWatchLabel(watch.querySelector(".nav-label"), ctx, { caps: true });
  }
  setWatchLabel(doc.getElementById("home-heading"), ctx);
  // Comics has its own bottom destination. Remove its legacy Home category
  // from both layout and the native roving-tab keyboard list, not CSS alone.
  const homeComics = doc.getElementById("home-tab-comics");
  if (homeComics) {
    homeComics.hidden = true;
    homeComics.disabled = true;
    homeComics.tabIndex = -1;
    homeComics.setAttribute("aria-selected", "false");
  }
  // Existing /home logo destinations remain intact; only their Android name changes.
  for (const id of ["sidebar-brand-link", "section-home-button"]) {
    const trigger = doc.getElementById(id);
    if (!trigger) continue;
    trigger.setAttribute("data-i18n-title", "Watch");
    trigger.setAttribute("data-i18n-aria-label", "Watch");
    trigger.setAttribute("title", ctx.t?.("Watch") || "Watch");
    trigger.setAttribute("aria-label", ctx.t?.("Watch") || "Watch");
  }
  disableFutureDestination(doc, "books", "Books", ctx);
  disableFutureDestination(doc, "learning", "Learn", ctx);

  const homeHeader = doc.getElementById("home-topbar");
  const sectionHeader = doc.getElementById("section-topbar");
  // Append Settings after Calendar so it is rightmost in both action rows.
  // The phone search/bell integration inserts its buttons before Random.
  createHeaderAction(doc, "calendar", homeHeader, ctx);
  createHeaderAction(doc, "calendar", sectionHeader, ctx);
  createHeaderAction(doc, "settings", homeHeader, ctx);
  createHeaderAction(doc, "settings", sectionHeader, ctx);
}

export const androidSectionsFeature = Object.freeze({
  id: "android-sections",
  styles: ["/frontend/phone/android-sections.css"],
  translations: { es: { Books: "Libros", Learn: "Aprender", Learning: "Aprendizaje",
    "Coming soon": "Próximamente", Calendar: "Calendario" } },
  views: [
    androidComicsNavView,
    { id: "books", route: "/books", label: "Books",
      nav: { after: "library", icon: BOOKS_ICON } },
    { id: "learning", route: "/learning", label: "Learning",
      nav: { after: "library", icon: LEARNING_ICON } },
  ],
  start: startAndroidSections,
});
