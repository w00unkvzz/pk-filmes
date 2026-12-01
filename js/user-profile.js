// Public profile card used by friends, chat, party participants and room hosts.
import * as store from "./store.js";
import {
  getProfileCard,
  sendFriendRequest,
  respondFriendRequest,
  syncSocialCache
} from "./social.js";
import {
  openModal,
  closeModal,
  avatar,
  escapeHTML,
  formatWatchTime,
  formatDate,
  toast
} from "./ui.js";

function localRelation(userId) {
  const friends = store.getFriends();
  if (friends.some((friend) => friend.id === userId)) {
    return { relation: "friend", friendship_id: "" };
  }
  const request = store.getFriendRequests().find((entry) => entry.id === userId);
  if (request) return { relation: "received", friendship_id: request.friendshipId };
  return { relation: "none", friendship_id: "" };
}

function localFallback(userId, member) {
  const own = store.getUser();
  if (own?.id === userId) {
    const stats = store.getWatchStats();
    return {
      id: own.id,
      name: own.name,
      avatar_url: own.avatar_url || "",
      bio: own.bio || "",
      favorite_genre: own.favoriteGenre || "",
      joined: own.joined || "",
      watch_seconds: stats.totalSeconds,
      movies_watched: stats.movies,
      series_watched: stats.series,
      animes_watched: stats.animes,
      relation: "self"
    };
  }
  const friend = store.getFriends().find((entry) => entry.id === userId);
  if (friend) {
    return {
      id: friend.id,
      name: friend.name,
      avatar_url: friend.avatar_url || "",
      bio: "",
      favorite_genre: friend.favoriteGenre || "",
      joined: friend.since || "",
      relation: "friend"
    };
  }
  if (member) {
    return {
      id: member.user_id || member.id,
      name: member.name || "Convidado",
      avatar_url: member.avatar_url || "",
      bio: member.bio || "",
      favorite_genre: member.favorite_genre || member.favoriteGenre || "",
      joined: member.joined || member.joined_at || "",
      relation: localRelation(userId).relation
    };
  }
  return null;
}

function relationBadge(relation) {
  if (relation === "friend") return `<span class="badge badge-soft"><i class="fa-solid fa-user-check"></i> Amizade</span>`;
  if (relation === "sent") return `<span class="badge badge-soft"><i class="fa-solid fa-clock"></i> Pedido enviado</span>`;
  if (relation === "self") return `<span class="badge badge-soft"><i class="fa-solid fa-user"></i> Você</span>`;
  return "";
}

function profileMarkup(card, options = {}) {
  const relation = options.relationOverride || card.relation || localRelation(card.id).relation;
  const friendshipId = card.friendship_id || localRelation(card.id).friendship_id;
  const hasStats = Number.isFinite(Number(card.watch_seconds));
  const stat = (value, label) => `<div class="up-stat"><strong>${escapeHTML(String(value))}</strong><span>${label}</span></div>`;
  const isSelf = relation === "self" || card.id === store.getUser()?.id;
  const roomActions = Boolean(options.room && options.isHost && !isSelf);
  const friendAction = isSelf
    ? ""
    : relation === "received"
      ? `<button class="btn btn-sm btn-primary" data-up-accept="${escapeHTML(friendshipId)}" type="button"><i class="fa-solid fa-check"></i>Aceitar amizade</button>`
      : relation === "none"
        ? `<button class="btn btn-sm btn-primary" data-up-add="${escapeHTML(card.id)}" type="button"><i class="fa-solid fa-user-plus"></i>Adicionar amizade</button>`
        : "";

  return `
    <button class="modal-close" data-close-modal type="button" aria-label="Fechar"><i class="fa-solid fa-xmark"></i></button>
    <div class="up-head">
      <div class="up-avatar">${avatar(card, "xl")}</div>
      <div class="up-identity">
        <h2>${escapeHTML(card.name || "Convidado")}</h2>
        <span class="up-handle">${escapeHTML(card.favorite_genre || "w00filmes")}</span>
        <div class="up-badges">${relationBadge(relation)}${card.joined ? `<span class="badge badge-soft">Desde ${escapeHTML(formatDate(card.joined))}</span>` : ""}</div>
      </div>
    </div>
    ${card.bio ? `<p class="up-bio">${escapeHTML(card.bio)}</p>` : ""}
    <div class="up-stats">
      ${stat(hasStats ? formatWatchTime(card.watch_seconds) : "—", "Assistido")}
      ${stat(hasStats ? Number(card.movies_watched) || 0 : "—", "Filmes")}
      ${stat(hasStats ? Number(card.series_watched) || 0 : "—", "Séries")}
      ${stat(hasStats ? Number(card.animes_watched) || 0 : "—", "Animes")}
    </div>
    <div class="up-actions">
      ${friendAction}
      ${roomActions ? `
        <button class="btn btn-sm btn-ghost" data-up-mute="${escapeHTML(card.id)}" type="button">
          <i class="fa-solid ${options.isMuted ? "fa-comment" : "fa-comment-slash"}"></i>${options.isMuted ? "Permitir mensagens" : "Silenciar no chat"}
        </button>
        ${options.isBanned
          ? `<button class="btn btn-sm btn-ghost" data-up-unban="${escapeHTML(card.id)}" type="button"><i class="fa-solid fa-door-open"></i>Permitir entrada</button>`
          : `<button class="btn btn-sm btn-danger" data-up-kick="${escapeHTML(card.id)}" type="button"><i class="fa-solid fa-user-xmark"></i>Expulsar da sala</button>`}
      ` : ""}
    </div>
    ${roomActions ? `<p class="up-hint">Como anfitrião, você controla mensagens e entrada desta pessoa nesta sala.</p>` : ""}
  `;
}

export async function openUserProfileModal(userId, options = {}) {
  if (!userId) return;
  let card = null;
  try {
    card = await getProfileCard(userId);
  } catch {
    card = null;
  }
  card = card || localFallback(userId, options.member);
  if (!card) {
    toast("Não foi possível carregar este perfil.", "error");
    return;
  }
  if (options.relationOverride) card.relation = options.relationOverride;
  const relation = card.relation || localRelation(userId).relation;
  card.friendship_id = card.friendship_id || localRelation(userId).friendship_id;

  const close = openModal(profileMarkup(card, { ...options, relationOverride: relation }), {
    className: "modal-sm user-profile-modal",
    label: `Perfil de ${card.name || "convidado"}`,
    onMount: () => {
      document.querySelector("[data-up-add]")?.addEventListener("click", async (event) => {
        const button = event.currentTarget;
        button.disabled = true;
        try {
          await sendFriendRequest(userId);
          await syncSocialCache().catch(() => {});
          toast("Pedido de amizade enviado.", "success", "Amizade");
          closeModal();
          openUserProfileModal(userId, { ...options, relationOverride: "sent" });
        } catch (error) {
          toast(error.message, "error");
          button.disabled = false;
        }
      });
      document.querySelector("[data-up-accept]")?.addEventListener("click", async (event) => {
        const button = event.currentTarget;
        button.disabled = true;
        try {
          await respondFriendRequest(button.dataset.upAccept, true);
          await syncSocialCache().catch(() => {});
          toast("Amizade aceita.", "success", "Novo amigo");
          closeModal();
          openUserProfileModal(userId, { ...options, relationOverride: "friend" });
        } catch (error) {
          toast(error.message, "error");
          button.disabled = false;
        }
      });
      document.querySelector("[data-up-mute]")?.addEventListener("click", () => {
        options.onMute?.(userId, !options.isMuted);
      });
      document.querySelector("[data-up-kick]")?.addEventListener("click", () => {
        options.onKick?.(userId);
      });
      document.querySelector("[data-up-unban]")?.addEventListener("click", () => {
        options.onUnban?.(userId);
      });
    }
  });
  return close;
}
