// Application entry: shell, History API routing and cross-page events.
import { renderShell, bindGlobalEvents, refreshShell, refreshSocialBadges, setupRowArrows, openPasswordModal, resetRowObservers, closeModal, sidebarClose, toast, preloadAvatars } from "./ui.js";
import { CONFIG } from "./config.js";
import * as store from "./store.js";
import { initAuth } from "./auth.js";
import { startOnboarding } from "./onboarding.js";
import { normalizeLocation, getRoute, navigate, routeForHref, searchPath } from "./router.js";
import { renderHome, destroyHome } from "./pages/home.js";
import { renderCatalogo } from "./pages/catalogo.js";
import { renderPerfil } from "./pages/perfil.js";
import { renderAmigos, destroyAmigos } from "./pages/amigos.js";
import { renderPkparty, destroyPkparty, hasActivePartyRoom } from "./pages/pkparty.js";
import { renderCartaz } from "./pages/cartaz.js";
import { renderDetalhes } from "./pages/detalhes.js";
import { renderPlayer } from "./pages/player.js";

const routes = {
  home: renderHome,
  catalogo: renderCatalogo,
  perfil: renderPerfil,
  amigos: renderAmigos,
  pkparty: renderPkparty,
  cartaz: renderCartaz,
  detalhes: renderDetalhes,
  player: renderPlayer
};

let currentRoute = { page: "home", params: new URLSearchParams(), roomCode: "" };
let currentPage = document.body.dataset.page || "home";
let renderToken = 0;

// Supabase fires several auth events on boot (INITIAL_SESSION, SIGNED_IN,
// TOKEN_REFRESHED). Re-rendering the whole page for each one rebuilt every
// card row and was a big source of jank. Coalesce them and skip no-op changes.
let authRenderTimer = null;
let authRenderKey = null;
function currentAuthKey() {
  const user = store.getUser();
  return [user.authed ? 1 : 0, user.id || "", user.name || "", user.cloud ? 1 : 0, user.avatar_url || ""].join("|");
}
function scheduleAuthRender() {
  // Never restart an in-progress video because the session refreshed.
  if (currentPage === "player") return;
  // A room owns its player, chat and realtime channel. Re-rendering it on a
  // token refresh would restart playback and drop the current message list.
  if (currentPage === "pkparty" && hasActivePartyRoom()) return;
  const key = currentAuthKey();
  if (key === authRenderKey) return;
  clearTimeout(authRenderTimer);
  authRenderTimer = setTimeout(() => {
    authRenderKey = key;
    renderCurrent();
  }, 80);
}

let revealObserver = null;

function setupReveals() {
  revealObserver?.disconnect();
  revealObserver = null;
  if (!("IntersectionObserver" in window)) return;
  if (window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const targets = [...document.querySelectorAll(
    "#page-content .page-section, #page-content .catalog-head, #page-content .catalog-controls, " +
    "#page-content .profile-cover, #page-content .friends-hero, #page-content .party-hero, " +
    "#page-content .cartaz-hero, #page-content .details-hero, #page-content .editorial-banner"
  )].filter((el) => !el.closest(".hero") && !el.classList.contains("revealed"));
  if (!targets.length) return;
  revealObserver = new IntersectionObserver((entries) => {
    entries.forEach((entry) => {
      if (!entry.isIntersecting) return;
      entry.target.classList.add("revealed");
      revealObserver?.unobserve(entry.target);
    });
  }, { rootMargin: "0px 0px -7% 0px", threshold: 0.04 });
  targets.forEach((el, index) => {
    el.classList.add("will-reveal");
    el.style.setProperty("--reveal-delay", `${Math.min(index, 7) * 45}ms`);
    revealObserver.observe(el);
  });
}

async function renderCurrent() {
  const token = ++renderToken;
  destroyHome();
  resetRowObservers();
  revealObserver?.disconnect();
  revealObserver = null;
  const render = routes[currentPage] || routes.home;
  await render();
  if (token !== renderToken) return;
  setupRowArrows();
  setupReveals();
}

async function applyRoute(route) {
  // Release page-owned channels/timers before switching to the next route.
  if (currentPage === "pkparty" && route.page !== "pkparty") destroyPkparty();
  if (currentPage === "amigos" && route.page !== "amigos") destroyAmigos();
  currentRoute = route;
  currentPage = route.page;
  document.body.dataset.page = currentPage;
  document.body.classList.remove("party-theater");
  if (document.fullscreenElement || document.webkitFullscreenElement) {
    try {
      if (document.exitFullscreen) document.exitFullscreen();
      else if (document.webkitExitFullscreen) document.webkitExitFullscreen();
    } catch {}
  }
  closeModal();
  sidebarClose();
  renderShell();
  window.scrollTo({ top: 0, behavior: "auto" });
  await renderCurrent();
  authRenderKey = currentAuthKey();
}

function bindRouter() {
  if (window.__w00RouterBound) return;
  window.__w00RouterBound = true;

  document.addEventListener("click", (event) => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const dataLink = event.target.closest?.("[data-href]");
    if (dataLink) {
      const clean = routeForHref(dataLink.getAttribute("data-href"));
      if (!clean) return;
      event.preventDefault();
      navigate(clean);
      return;
    }
    const anchor = event.target.closest?.("a[href]");
    if (!anchor || anchor.target === "_blank" || anchor.hasAttribute("download")) return;
    const href = anchor.getAttribute("href");
    const clean = routeForHref(href);
    if (!clean) return;
    event.preventDefault();
    navigate(clean);
  });

  document.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    const dataLink = event.target.closest?.("[data-href]");
    if (!dataLink) return;
    const clean = routeForHref(dataLink.getAttribute("data-href"));
    if (!clean) return;
    event.preventDefault();
    navigate(clean);
  });

  document.addEventListener("submit", (event) => {
    const form = event.target.closest?.(".topbar-search");
    if (!form) return;
    event.preventDefault();
    document.body.classList.remove("mobile-search-open");
    const value = String(new FormData(form).get("q") || "").trim();
    navigate(searchPath(value));
  });

  window.addEventListener("popstate", () => {
    if (window.__w00BeforeHistoryBack?.()) return;
    applyRoute(getRoute());
  });

  window.addEventListener("w00:navigate", () => {
    applyRoute(getRoute());
  });
}

function setupChrome() {
  let ticking = false;
  const sync = () => {
    ticking = false;
    document.getElementById("topbar")?.classList.toggle("is-scrolled", window.scrollY > 6);
  };
  window.addEventListener("scroll", () => {
    if (ticking) return;
    ticking = true;
    requestAnimationFrame(sync);
  }, { passive: true });
  sync();
}

function setupServiceWorker() {
  if (!("serviceWorker" in navigator)) return;

  navigator.serviceWorker.register("/sw.js").then((registration) => {
    const activateUpdate = (worker) => {
      if (!worker) return;
      worker.addEventListener("statechange", () => {
        if (worker.state !== "installed") return;
        // Em uma atualização, o controller antigo ainda está ativo.
        // Pede ao novo worker para assumir sem recarregar a página: a troca
        // acontece em silêncio e o próximo carregamento já usa os arquivos novos.
        if (navigator.serviceWorker.controller) {
          (registration.waiting || worker).postMessage({ type: "SKIP_WAITING" });
        }
      });
    };
    registration.addEventListener("updatefound", () => activateUpdate(registration.installing));
    if (registration.installing) activateUpdate(registration.installing);
    registration.update().catch(() => {});
  }).catch((error) => console.warn("[sw] registro falhou:", error.message));
}

async function boot() {
  setupServiceWorker();
  currentRoute = normalizeLocation();
  currentPage = currentRoute.page;
  document.body.dataset.page = currentPage;
  bindGlobalEvents();
  bindRouter();
  renderShell();
  setupChrome();
  // Começa a baixar as fotos do cache local antes de o usuário abrir Amigos/sala.
  preloadAvatars([store.getUser(), ...store.getFriends(), ...store.getFriendRequests()]);

  // A sessão restaurada decide se o gate aparece. O site já está sendo pintado
  // atrás do overlay, então quando o gate fecha a rota atual está pronta.
  const authReady = initAuth().catch((error) => {
    console.warn("[auth] não restaurado:", error.message);
    return false;
  });
  const onboarding = startOnboarding({ authReady });

  await renderCurrent();
  authRenderKey = currentAuthKey();
  onboarding.then((authed) => {
    refreshShell();
    authRenderKey = currentAuthKey();
    if (authed && currentPage !== "player") renderCurrent();
  }).catch(() => {});

  // Password recovery links land on /perfil?recovery=1.
  if (currentPage === "perfil" && currentRoute.params.has("recovery")) {
    const url = new URL(location.href);
    url.searchParams.delete("recovery");
    history.replaceState({}, "", url);
    setTimeout(() => openPasswordModal(), 0);
  }

  window.addEventListener("pk:auth-changed", () => {
    refreshShell();
    scheduleAuthRender();
  });

  window.addEventListener("pk:social-changed", (event) => {
    // Só o contador muda; nada de reconstruir a sidebar/topbar inteira.
    refreshSocialBadges();
    preloadAvatars([...(event.detail?.friends || []), ...(event.detail?.requests || [])]);
    const added = event.detail?.addedRequests || [];
    if (!added.length) return;
    const first = added[0];
    toast(
      added.length === 1
        ? `${first.name} quer ser seu amigo.`
        : `${added.length} novos pedidos de amizade.`,
      "info",
      "Amizade"
    );
  });

  window.addEventListener("pk:room-invites-changed", (event) => {
    refreshSocialBadges();
    const added = event.detail?.added || [];
    if (!added.length) return;
    const first = added[0];
    toast(
      added.length === 1
        ? `${first.host_name} te convidou para "${first.room_name}".`
        : `${added.length} novos convites de sala.`,
      "info",
      "w00 Party"
    );
  });

  window.addEventListener("pk:history-changed", () => {
    if (currentPage === "home" || currentPage === "perfil") renderCurrent();
  });

  // Keep badges and profile labels in sync when another tab changes local state.
  window.addEventListener("storage", (event) => {
    if (event.key && event.key.startsWith(CONFIG.storagePrefix)) {
      refreshShell();
      if (event.key === `${CONFIG.storagePrefix}user`) scheduleAuthRender();
    }
  });
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", () => { boot(); }, { once: true });
} else {
  boot();
}
