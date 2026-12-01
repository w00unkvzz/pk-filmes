// Profile: Supabase identity, stats, watchlist, history and friends.
import { byId } from "../data.js";
import * as store from "../store.js";
import { syncSocialCache, getProfileCard } from "../social.js";
import { openProfileStudio } from "../onboarding.js";
import { openUserProfileModal } from "../user-profile.js";
import {
  qs, qsa, avatar, posterCard, posterImage, emptyState, formatWatchTime, formatDate,
  escapeHTML, toast, bindSlidingTabs, refreshSlidingTabs
} from "../ui.js";

const validTabs = ["minha-lista", "historico", "amigos"];

function currentTab() {
  const hash = location.hash.replace("#", "");
  return validTabs.includes(hash) ? hash : "minha-lista";
}

function historyItem(entry) {
  const item = byId(entry.id);
  if (!item) return "";
  const percent = store.progressPercent(entry);
  return `<article class="continue-item" data-open-details="${escapeHTML(item.id)}">
    <div class="poster ${item.poster ? "has-image" : ""}" style="--c1:${item.colors[0]};--c2:${item.colors[1]}">${posterImage(item)}<span class="poster-title">${escapeHTML(item.title)}</span></div>
    <div class="grow">
      <strong>${escapeHTML(item.title)}</strong>
      <span>${entry.episode ? `T${entry.episode.season} E${entry.episode.number} · ` : ""}${percent}% assistido</span>
      <div class="progress"><span style="width:${percent}%"></span></div>
    </div>
    <button class="btn-icon" data-remove-history="${escapeHTML(item.id)}" type="button" title="Remover do histórico" aria-label="Remover do histórico"><i class="fa-solid fa-xmark"></i></button>
  </article>`;
}

export async function renderPerfil() {
  if (document.body.dataset.page !== "perfil") return;
  const user = store.getUser();
  if (user.cloud) {
    try { await syncSocialCache(); } catch {}
    if (document.body.dataset.page !== "perfil") return;
  }
  const watchlist = store.getWatchlist().map(byId).filter(Boolean);
  const history = store.getHistory();
  const friends = store.getFriends();
  const stats = store.getWatchStats();
  let displayStats = stats;
  if (user.cloud) {
    try {
      const card = await getProfileCard(user.id);
      if (card) {
        displayStats = {
          totalSeconds: Math.max(stats.totalSeconds, Number(card.watch_seconds) || 0),
          movies: Math.max(stats.movies, Number(card.movies_watched) || 0),
          series: Math.max(stats.series, Number(card.series_watched) || 0),
          animes: Math.max(stats.animes, Number(card.animes_watched) || 0)
        };
      }
    } catch {}
    if (document.body.dataset.page !== "perfil") return;
  }
  const tab = currentTab();

  qs("#page-content").innerHTML = `
    <section class="profile-cover">
      <div class="profile-cover-glow"></div>
    </section>
    <div class="profile-head">
      <div class="profile-avatar-wrap">
        ${avatar(user, "xl", "self")}
      </div>
      <div class="profile-identity">
        <div class="row wrap" style="gap:9px"><h1>${escapeHTML(user.name)}</h1>${user.cloud ? '<span class="badge badge-live"><i class="fa-solid fa-cloud"></i>sincronizado</span>' : '<span class="badge badge-soft">local</span>'}</div>
        <div class="meta"><span>${escapeHTML(user.email || "sem e-mail")}</span><span class="dot"></span><span>Desde ${formatDate(user.joined)}</span><span class="dot"></span><span>${escapeHTML(user.bio)}</span></div>
      </div>
      <div class="profile-actions">
        ${user.authed ? `<button class="btn btn-primary" id="edit-profile" type="button"><i class="fa-solid fa-user-pen"></i>Gerenciar perfil</button>` : `<button class="btn btn-primary" data-auth-open type="button"><i class="fa-solid fa-right-to-bracket"></i>Entrar</button>`}
      </div>
    </div>

    <div class="profile-body">
      <div class="profile-main">
        <div class="stat-grid">
          <div class="stat"><strong>${formatWatchTime(displayStats.totalSeconds)}</strong><span>Tempo assistido</span></div>
          <div class="stat"><strong>${displayStats.movies}</strong><span>Filmes</span></div>
          <div class="stat"><strong>${displayStats.series}</strong><span>Séries</span></div>
          <div class="stat"><strong>${displayStats.animes}</strong><span>Animes</span></div>
          <div class="stat"><strong>${watchlist.length}</strong><span>Na minha lista</span></div>
          <div class="stat"><strong>${friends.length}</strong><span>Amigos</span></div>
        </div>

        <div class="profile-section profile-panel">
          <div class="tabs" role="tablist">
            <span class="tab-indicator" aria-hidden="true"></span>
            <button class="tab ${tab === "minha-lista" ? "active" : ""}" data-profile-tab="minha-lista" type="button">Minha lista</button>
            <button class="tab ${tab === "historico" ? "active" : ""}" data-profile-tab="historico" type="button">Histórico</button>
            <button class="tab ${tab === "amigos" ? "active" : ""}" data-profile-tab="amigos" type="button">Amigos</button>
          </div>
          <div class="profile-panel-body">
            <div class="profile-tab-panel ${tab === "minha-lista" ? "active" : ""}" id="profile-panel-minha-lista">
              ${watchlist.length ? `<div class="card-grid">${watchlist.map((item) => posterCard(item)).join("")}</div>` : emptyState("fa-bookmark", "Sua lista está vazia", "Abra um título e toque no + nos detalhes para guardar aqui.")}
            </div>
            <div class="profile-tab-panel ${tab === "historico" ? "active" : ""}" id="profile-panel-historico">
              <div class="row-between" style="margin-bottom:12px"><span class="tiny muted">${history.length} título${history.length === 1 ? "" : "s"} no histórico</span>${history.length ? '<button class="section-link" id="clear-history" type="button">Limpar histórico <i class="fa-solid fa-trash-can"></i></button>' : ""}</div>
              ${history.length ? `<div class="continue-grid">${history.map(historyItem).join("")}</div>` : emptyState("fa-clock-rotate-left", "Nada assistido ainda", "Quando você abrir um player, o progresso aparece aqui automaticamente.")}
            </div>
            <div class="profile-tab-panel ${tab === "amigos" ? "active" : ""}" id="profile-panel-amigos">
              ${friends.length ? `<div class="my-friends-list">${friends.map((friend) => `<div class="friend-mini" data-profile-user="${escapeHTML(friend.id)}" role="button" tabindex="0">${avatar(friend, "sm")}<div class="grow"><strong>${escapeHTML(friend.name)}</strong><span>${escapeHTML(friend.favoriteGenre || "amigo")}</span></div><span class="status-dot"></span></div>`).join("")}</div><a class="btn btn-ghost btn-sm" href="/amigos" style="margin-top:13px"><i class="fa-solid fa-user-group"></i>Gerenciar amigos</a>` : emptyState("fa-user-group", "Conecte-se com alguém", "Adicione amigos para compartilhar sessões e salas do w00 Party.")}
            </div>
          </div>
        </div>
      </div>

      <aside class="profile-side">
        <div class="profile-panel">
          <div class="panel-head"><h3>Preferências</h3><i class="fa-solid fa-sliders muted"></i></div>
          <div class="panel-body" style="display:flex;flex-direction:column;gap:12px">
            <label class="row-between tiny" style="gap:12px"><span>Pular abertura automaticamente</span><input type="checkbox" id="setting-autoSkip" ${store.getSettings().autoSkipIntro ? "checked" : ""}></label>
            <label class="row-between tiny" style="gap:12px"><span>Notificações de amigos</span><input type="checkbox" id="setting-notifications" ${store.getSettings().notifications ? "checked" : ""}></label>
          </div>
        </div>
      </aside>
    </div>`;

  mountPerfil();
}

function mountPerfil() {
  bindSlidingTabs(qs(".tabs"), { selector: ".tab", indicator: ".tab-indicator" });

  qs("#profile-panel-amigos")?.addEventListener("click", (event) => {
    const person = event.target.closest("[data-profile-user]");
    if (!person) return;
    openUserProfileModal(person.dataset.profileUser);
  });
  qs("#profile-panel-amigos")?.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    const person = event.target.closest("[data-profile-user]");
    if (!person) return;
    event.preventDefault();
    openUserProfileModal(person.dataset.profileUser);
  });

  qsa("[data-profile-tab]").forEach((button) => {
    button.addEventListener("click", () => {
      const tab = button.dataset.profileTab;
      qsa("[data-profile-tab]").forEach((entry) => entry.classList.toggle("active", entry === button));
      qsa(".profile-tab-panel").forEach((panel) => panel.classList.toggle("active", panel.id === `profile-panel-${tab}`));
      refreshSlidingTabs();
      history.replaceState(history.state || {}, "", `#${tab}`);
    });
  });

  qs("#edit-profile")?.addEventListener("click", () => openProfileStudio({ mode: "manage" }));

  qs("#clear-history")?.addEventListener("click", () => {
    store.clearHistory();
    window.dispatchEvent(new CustomEvent("pk:history-changed"));
    toast("Histórico limpo.", "success");
  });

  qs("#setting-autoSkip")?.addEventListener("change", (event) => {
    store.saveSettings({ autoSkipIntro: event.target.checked });
    toast("Preferência salva.", "success");
  });
  qs("#setting-notifications")?.addEventListener("change", (event) => {
    store.saveSettings({ notifications: event.target.checked });
    toast("Preferência salva.", "success");
  });
}
