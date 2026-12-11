// w00 Party: Supabase-backed watch party with realtime chat and host-only
// playback control. The host broadcasts play/pause/seek plus a heartbeat;
// guests apply it immediately and self-correct drift automatically.
import { CATALOG, byId, getSeriesGroup, normalizeStreamUrl, latestAdditions } from "../data.js";
import { attachHls, detachHls, isHlsUrl } from "../hls.js";
import { getRoute, navigate, roomPath } from "../router.js";
import * as store from "../store.js";
import { getClient } from "../supabase.js";
import { SUPABASE_CONFIG } from "../supabase-config.js";
import {
  listRooms,
  createRoom,
  joinRoomWithRepair,
  leaveRoom,
  getRoom,
  roomMembers,
  updateRoomMovie,
  savePlaybackState,
  loadMessages,
  sendMessage,
  myRoomInvites,
  respondRoomInvite
} from "../social.js";
import {
  qs,
  qsa,
  avatar,
  preloadAvatars,
  escapeHTML,
  emptyState,
  openModal,
  closeModal,
  toast,
  formatClock
} from "../ui.js";
import { openUserProfileModal } from "../user-profile.js";

let realtimeChannel = null;
let lobbyChannel = null;
let heartbeat = null;
let chatRows = [];
let members = [];
let knownMemberIds = new Set();
let membersSeeded = false;
let activePartyTab = "chat";
let partyViewportFrame = 0;
let renderedMovieId = null;
let room = null;
let movie = null;
let isHost = false;
let user = null;
let applyingRemote = false;
let remotePaused = false;
let roomRequest = 0;
let lobbyRequest = 0;
let membersRequest = 0;
let membersSyncTimer = null;
let partyControlsTimer = 0;
let typingUsers = new Map();
let typingPruneTimer = 0;
let typingStopTimer = 0;
let typingActive = false;
let lastTypingSent = 0;
let lastTypingValue = "";
let roomMeta = { banned: [], muted: [] };
let partyGuardUrl = "";
let partyLeaveOpen = false;

const TYPING_SEND_THROTTLE_MS = 850;
const TYPING_STOP_DELAY_MS = 900;
const TYPING_TTL_MS = 1800;
const TYPING_PRUNE_INTERVAL_MS = 500;

const voice = {
  joined: false,
  muted: false,
  stream: null,
  context: null,
  meterTimer: 0,
  peers: new Map(),
  analysers: new Map(),
  audioEls: new Map(),
  icePending: new Map(),
  participants: new Map(),
  speaking: new Set()
};

const DIRECT_VIDEO = /\.(mp4|webm|ogv|mov|m3u8)(\?|#|$)/i;
const SWITCH_MOVIE_LIST = latestAdditions;

function normalizeMetaList(value) {
  if (!Array.isArray(value)) return [];
  return value
    .map((entry) => typeof entry === "string" ? { id: entry, name: "", avatar_url: "" } : entry)
    .filter((entry) => entry?.id)
    .map((entry) => ({
      id: String(entry.id),
      name: entry.name || "",
      avatar_url: entry.avatar_url || ""
    }));
}

function syncRoomMeta(state = room?.playback_state) {
  roomMeta = {
    banned: normalizeMetaList(state?.banned),
    muted: normalizeMetaList(state?.muted)
  };
}

function metaHas(list, id) {
  return Boolean(id) && list.some((entry) => String(entry.id) === String(id));
}

function metaAdd(list, person) {
  const id = person?.id || person?.user_id;
  if (!id || metaHas(list, id)) return;
  list.push({
    id: String(id),
    name: person.name || "Convidado",
    avatar_url: person.avatar_url || ""
  });
}

function metaRemove(list, id) {
  return list.filter((entry) => String(entry.id) !== String(id));
}

function memberFor(userId) {
  if (String(userId) === String(user?.id)) {
    return { user_id: user.id, name: user.name, avatar_url: user.avatar_url || "", is_host: isHost };
  }
  return members.find((member) => String(member.user_id) === String(userId)) || null;
}

function selfVoiceParticipant() {
  return { user_id: user.id, name: user.name, avatar_url: user.avatar_url || "" };
}

function activeRoomCode() {
  return String(getRoute().roomCode || new URLSearchParams(location.search).get("sala") || "").toUpperCase();
}

function safePlay(video) {
  try {
    const started = video.play();
    if (started && typeof started.catch === "function") started.catch(() => {});
  } catch {}
}

// O convidado só pode dar o gesto que libera o autoplay do navegador.
// Quem decide play/pause continua sendo o anfitrião.
function primeGuestPlayback(video) {
  applyingRemote = true;
  const finish = () => setTimeout(() => { applyingRemote = false; updatePartyControls(); }, 150);
  try {
    const started = video.play();
    if (started && typeof started.then === "function") {
      started.then(() => {
        if (remotePaused) { try { video.pause(); } catch {} }
        finish();
      }).catch(finish);
    } else {
      if (remotePaused) { try { video.pause(); } catch {} }
      finish();
    }
  } catch {
    finish();
  }
}

function isDirectVideo(url = "") {
  const value = String(url);
  return DIRECT_VIDEO.test(value) || /\/api\/(stream|media)(\?|$)/i.test(value);
}

function uuid() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  const bytes = new Uint8Array(16);
  if (globalThis.crypto?.getRandomValues) globalThis.crypto.getRandomValues(bytes);
  else for (let i = 0; i < 16; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function movieForRoom(nextRoom) {
  if (!nextRoom?.movie_id) return null;
  const catalogItem = byId(nextRoom.movie_id);
  if (catalogItem) return catalogItem;
  if (/^https?:\/\//i.test(nextRoom.movie_id)) {
    const stream = normalizeStreamUrl(nextRoom.movie_id);
    return {
      id: nextRoom.movie_id,
      title: "Sessão privada",
      stream,
      player: stream,
      poster: "",
      age: "L",
      duration: 0,
      synopsis: "Vídeo enviado pelo anfitrião.",
      genres: []
    };
  }
  return null;
}

function nextRoomEpisode() {
  if (!movie) return null;
  const group = getSeriesGroup(movie);
  if (!group) return null;
  const index = group.items.findIndex((entry) => entry.item.id === movie.id);
  return index >= 0 ? group.items[index + 1] || null : null;
}

function timeAgo(timestamp) {
  const diff = Math.max(0, Date.now() - new Date(timestamp).getTime());
  const minutes = Math.floor(diff / 60000);
  if (minutes < 1) return "agora";
  if (minutes < 60) return `há ${minutes} min`;
  return `há ${Math.floor(minutes / 60)}h`;
}

function posterMarkup(item, className = "room-poster") {
  if (item?.poster) return `<div class="${className}"><img src="${escapeHTML(item.poster)}" alt="${escapeHTML(item.title)}" loading="lazy"></div>`;
  const colors = item?.colors || ["#1c0f0a", "#ff5a36"];
  return `<div class="${className}" style="--c1:${colors[0]};--c2:${colors[1]}"><span>${escapeHTML(item?.title || "w00")}</span></div>`;
}

function invitesMarkup(invites = []) {
  if (!invites.length) return "";
  return `<section class="page-section"><div class="section-head"><div><div class="section-kicker"><i class="fa-solid fa-envelope-open-text"></i> Convites</div><h2>Chamaram você.</h2></div></div><div class="invite-grid">${invites.map((invite) => `
        <div class="panel panel-pad invite-card">
          ${avatar({ name: invite.host_name, avatar_url: invite.host_avatar }, "md")}
          <div class="grow"><strong>${escapeHTML(invite.room_name)}</strong><span class="tiny muted">${escapeHTML(invite.host_name)} convidou você · ${timeAgo(invite.created_at)}</span></div>
          <button class="btn btn-sm btn-primary" data-accept-invite="${escapeHTML(invite.id)}" data-invite-code="${escapeHTML(invite.room_code)}" type="button">Entrar</button>
          <button class="btn-icon" data-decline-invite="${escapeHTML(invite.id)}" type="button" aria-label="Recusar convite"><i class="fa-solid fa-xmark"></i></button>
        </div>`).join("")}</div></section>`;
}

function roomsMarkup(rooms = []) {
  return rooms.length ? rooms.map(roomCard).join("") : emptyState("fa-tower-broadcast", "Nenhuma sala ativa", "Crie a primeira e chame seus amigos.");
}

function paintLobby(rooms, invites) {
  const inviteSection = qs("#invite-section");
  if (inviteSection) {
    const signature = JSON.stringify(invites.map((invite) => `${invite.id}:${invite.room_name}:${invite.host_name}`));
    if (inviteSection.dataset.signature !== signature) {
      inviteSection.innerHTML = invitesMarkup(invites);
      inviteSection.dataset.signature = signature;
    }
  }
  const grid = qs("#rooms-grid");
  if (grid) {
    const signature = JSON.stringify(rooms.map((room) => `${room.id}:${room.name}:${room.member_count}:${room.is_member}`));
    if (grid.dataset.signature !== signature) {
      grid.innerHTML = roomsMarkup(rooms);
      grid.dataset.signature = signature;
    }
  }
  const badge = qs("#rooms-count-badge");
  if (badge) badge.innerHTML = `<i class="fa-solid fa-users"></i> ${rooms.length} salas`;
  mountLobby();
}

function roomCard(item) {
  const itemMovie = movieForRoom({ movie_id: item.movie_id });
  return `<article class="room-card">
    ${posterMarkup(itemMovie)}
    <div class="room-info">
      <div class="row-between"><h3>${escapeHTML(item.name)}</h3><span class="room-live">ao vivo</span></div>
      <p>${escapeHTML(itemMovie?.title || "Sessão privada")}</p>
      <div class="room-meta">
        ${avatar({ name: item.host_name, avatar_url: item.host_avatar }, "xs")}
        <span>${escapeHTML(item.host_name)}</span><span>·</span><span>${item.member_count} na sala</span><span>·</span><span>${timeAgo(item.created_at)}</span>
      </div>
      <div class="row-between">
        <span class="tiny muted">${item.is_member ? "Você participa" : "Anfitrião convida"}</span>
        <a class="btn btn-sm btn-primary" href="${roomPath(item.code)}">${item.is_member ? "Entrar" : "Participar"} <i class="fa-solid fa-arrow-right"></i></a>
      </div>
    </div>
  </article>`;
}

function destroyPartyVideo() {
  detachHls();
  const video = qs("#party-video");
  if (!video) return;
  try { video.pause(); } catch {}
  try { video.removeAttribute("src"); video.load(); } catch {}
  try { video.remove(); } catch {}
}

function cleanupParty() {
  roomRequest += 1;
  lobbyRequest += 1;
  membersRequest += 1;
  document.body.classList.remove("party-theater", "party-typing");
  document.documentElement.style.removeProperty("--party-viewport-h");
  cancelAnimationFrame(partyViewportFrame);
  partyViewportFrame = 0;
  activePartyTab = "chat";
  renderedMovieId = null;
  knownMemberIds.clear();
  membersSeeded = false;
  destroyPartyVideo();
  clearInterval(heartbeat);
  heartbeat = null;
  clearInterval(membersSyncTimer);
  membersSyncTimer = null;
  clearTimeout(partyControlsTimer);
  partyControlsTimer = 0;
  clearTimeout(typingPruneTimer);
  typingPruneTimer = 0;
  clearTimeout(typingStopTimer);
  typingStopTimer = 0;
  typingActive = false;
  typingUsers.clear();
  lastTypingSent = 0;
  lastTypingValue = "";
  leaveVoice(false);
  try {
    const sb = getClient();
    if (realtimeChannel) sb?.removeChannel(realtimeChannel);
    if (lobbyChannel) sb?.removeChannel(lobbyChannel);
  } catch {}
  realtimeChannel = null;
  lobbyChannel = null;
  chatRows = [];
  members = [];
  room = null;
  movie = null;
  isHost = false;
  applyingRemote = false;
  remotePaused = false;
  roomMeta = { banned: [], muted: [] };
  partyGuardUrl = "";
  partyLeaveOpen = false;
  if (window.__w00BeforeHistoryBack === guardPartyBack) window.__w00BeforeHistoryBack = null;
  voice.icePending.clear();
  voice.participants.clear();
  voice.speaking.clear();
}

export function hasActivePartyRoom() {
  return Boolean(room?.id);
}

function closeRoomQuietly(roomId) {
  if (!roomId) return;
  if (isHost) {
    try {
      realtimeChannel?.send({ type: "broadcast", event: "room-closed", payload: { sender_id: user.id } });
    } catch {}
  }
  leaveRoom(roomId).catch((error) => console.warn("[party] sair:", error.message));
}

export function destroyPkparty() {
  const roomId = room?.id;
  closeRoomQuietly(roomId);
  cleanupParty();
}

export async function renderPkparty() {
  const previousRoomId = room?.id;
  const previousCode = String(room?.code || "").toUpperCase();
  const code = activeRoomCode();
  if (previousRoomId && previousCode !== code) closeRoomQuietly(previousRoomId);
  cleanupParty();
  user = store.getUser();
  if (!user.cloud) {
    qs("#page-content").innerHTML = `<div class="page-section">${emptyState("fa-tower-broadcast", "Entre para assistir junto", "Entre para criar salas, conversar e assistir junto.")}<div class="row" style="justify-content:center;margin-top:14px"><button class="btn btn-primary" data-auth-open type="button"><i class="fa-solid fa-right-to-bracket"></i>Entrar ou criar conta</button></div></div>`;
    return;
  }
  if (code) {
    qs("#page-content").innerHTML = `<div class="page-section"><div class="empty-state"><i class="fa-solid fa-spinner fa-spin"></i><h3>Entrando na sala…</h3></div></div>`;
    await openRoom(code);
    return;
  }
  await renderLobby();
}

async function renderLobby() {
  if (document.body.dataset.page !== "pkparty" || activeRoomCode()) return;
  const request = ++lobbyRequest;
  try {
    const [rooms, invites] = await Promise.all([listRooms(), myRoomInvites()]);
    if (request !== lobbyRequest || document.body.dataset.page !== "pkparty" || activeRoomCode()) return;
    qs("#page-content").innerHTML = `
      <section class="party-hero">
        <div class="party-hero-inner">
          <div>
            <div class="section-kicker"><i class="fa-solid fa-tower-broadcast"></i> Sessão ao vivo</div>
            <h1>w00 Party</h1>
            <div class="row wrap" style="margin-top:18px">
              <button class="btn btn-primary" id="create-room" type="button"><i class="fa-solid fa-plus"></i>Criar sala</button>
              <span class="badge badge-soft" id="rooms-count-badge"><i class="fa-solid fa-users"></i> ${rooms.length} salas</span>
            </div>
          </div>
        </div>
      </section>

      <div id="invite-section">${invitesMarkup(invites)}</div>

      <section class="page-section">
        <div class="section-head"><div><div class="section-kicker"><i class="fa-solid fa-circle-play"></i> Ao vivo agora</div><h2>Salas</h2></div><span class="badge badge-live"><i class="fa-solid fa-circle"></i> ao vivo</span></div>
        <div class="rooms-grid" id="rooms-grid">${roomsMarkup(rooms)}</div>
      </section>

`;

    const inviteSection = qs("#invite-section");
    if (inviteSection) {
      inviteSection.dataset.signature = JSON.stringify(invites.map((invite) => `${invite.id}:${invite.room_name}:${invite.host_name}`));
    }
    const grid = qs("#rooms-grid");
    if (grid) {
      grid.dataset.signature = JSON.stringify(rooms.map((room) => `${room.id}:${room.name}:${room.member_count}:${room.is_member}`));
    }

    mountLobby();
    subscribeLobby();
  } catch (error) {
    if (request !== lobbyRequest || document.body.dataset.page !== "pkparty" || activeRoomCode()) return;
    qs("#page-content").innerHTML = `<div class="page-section">${emptyState("fa-triangle-exclamation", "Não foi possível carregar o w00 Party", error.message)}</div>`;
  }
}

function subscribeLobby() {
  if (lobbyChannel) return;
  const sb = getClient();
  // Só criação/remoção de sala muda o lobby. O UPDATE a cada 2s é o
  // playback_state do anfitrião e não deve redesenhar nada.
  lobbyChannel = sb.channel(`party-lobby:${user.id}`)
    .on("postgres_changes", { event: "INSERT", schema: "public", table: "rooms" }, () => {
      if (document.body.dataset.page === "pkparty" && !activeRoomCode()) refreshLobby();
    })
    .on("postgres_changes", { event: "DELETE", schema: "public", table: "rooms" }, () => {
      if (document.body.dataset.page === "pkparty" && !activeRoomCode()) refreshLobby();
    })
    .subscribe();
}

// Convites de sala chegam pelo feed global do Supabase (js/social.js), então
// aparecem em qualquer página. Aqui só atualizamos o lobby, sem recarregar.
if (typeof window !== "undefined" && !window.__w00PartyInvitesBound) {
  window.__w00PartyInvitesBound = true;
  window.addEventListener("pk:room-invites-changed", () => {
    if (document.body.dataset.page === "pkparty" && !activeRoomCode()) refreshLobby();
  });
}

// Atualiza convites e salas em segundo plano, sem reconstruir a página inteira
// (evita a sensação de reload quando chega um convite ou uma sala nova).
async function refreshLobby() {
  if (document.body.dataset.page !== "pkparty" || activeRoomCode()) return;
  const request = ++lobbyRequest;
  try {
    const [rooms, invites] = await Promise.all([listRooms(), myRoomInvites()]);
    if (request !== lobbyRequest || document.body.dataset.page !== "pkparty" || activeRoomCode()) return;
    if (!qs("#rooms-grid")) { await renderLobby(); return; }
    paintLobby(rooms, invites);
  } catch (error) {
    console.warn("[party] lobby:", error.message);
  }
}

function mountLobby() {
  const create = qs("#create-room");
  if (create && !create.dataset.bound) {
    create.dataset.bound = "1";
    create.addEventListener("click", openCreateRoom);
  }
  qsa("[data-accept-invite]").forEach((button) => {
    if (button.dataset.bound) return;
    button.dataset.bound = "1";
    button.addEventListener("click", async () => {
      try {
        await respondRoomInvite(button.dataset.acceptInvite, true);
        await handleJoin(button.dataset.inviteCode);
      } catch (error) { toast(error.message, "error"); }
    });
  });
  qsa("[data-decline-invite]").forEach((button) => {
    if (button.dataset.bound) return;
    button.dataset.bound = "1";
    button.addEventListener("click", async () => {
      try {
        await respondRoomInvite(button.dataset.declineInvite, false);
        toast("Convite recusado.", "info");
        await refreshLobby();
      } catch (error) { toast(error.message, "error"); }
    });
  });
}

async function handleJoin(code) {
  try {
    await joinRoomWithRepair(code);
    navigate(roomPath(code));
  } catch (error) {
    toast(error.message === "invite required" ? "Esta sala é privada. Peça um convite novo ao anfitrião." : error.message, "error", "Não foi possível entrar");
  }
}

function openCreateRoom() {
  if (!user.cloud) { toast("Entre na sua conta primeiro.", "info"); return; }
  const items = CATALOG;
  const content = `
    <button class="modal-close" data-close-modal type="button" aria-label="Fechar"><i class="fa-solid fa-xmark"></i></button>
    <div class="auth-head"><div class="brand-mark">w00</div><h2>Criar sala</h2></div>
    <form class="auth-body" id="create-room-form">
      <div class="field"><label for="room-name">Nome da sala</label><input class="input" id="room-name" maxlength="40" placeholder="Ex.: Noite de filme" required></div>
      ${items.length ? `<div class="field"><label for="room-movie">Título do catálogo</label><select class="select" id="room-movie">${items.map((item) => `<option value="${escapeHTML(item.id)}">${escapeHTML(item.title)}</option>`).join("")}</select></div>` : ""}
      <div class="field"><label for="room-url">${items.length ? "Ou link direto do vídeo" : "Link direto do vídeo"}</label><input class="input" id="room-url" type="url" placeholder="https://.../filme.mp4" ${items.length ? "" : "required"}></div>
      <label class="row-between tiny" style="gap:12px"><span>Sala privada (só entra com convite ou link)</span><input type="checkbox" id="room-private"></label>
      <button class="btn btn-primary btn-block" type="submit"><i class="fa-solid fa-tower-broadcast"></i>Criar sala</button>
    </form>`;

  openModal(content, {
    className: "modal-sm",
    label: "Criar sala",
    onMount: () => {
      qs("#create-room-form")?.addEventListener("submit", async (event) => {
        event.preventDefault();
        const name = qs("#room-name").value.trim();
        const url = qs("#room-url").value.trim();
        const selected = qs("#room-movie")?.value || "";
        const movieId = url || selected;
        if (!movieId) { toast("Escolha um título ou cole um link de vídeo.", "error"); return; }
        const submit = event.currentTarget.querySelector("button[type=submit]");
        submit.disabled = true;
        submit.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i>Criando...';
        try {
          const created = await createRoom({ name, movieId, isPrivate: qs("#room-private").checked });
          closeModal();
          const shareId = created?.id ? `?id=${encodeURIComponent(created.id)}` : "";
          navigate(`${roomPath(created.code)}${shareId}`);
        } catch (error) {
          toast(error.message, "error");
          submit.disabled = false;
          submit.innerHTML = '<i class="fa-solid fa-tower-broadcast"></i>Criar sala';
        }
      });
    }
  });
}

async function openRoom(code) {
  const wanted = String(code || "").toUpperCase();
  const request = ++roomRequest;
  const stillActive = () => request === roomRequest && document.body.dataset.page === "pkparty" && activeRoomCode() === wanted;
  try {
    if (lobbyChannel) {
      getClient().removeChannel(lobbyChannel);
      lobbyChannel = null;
    }
    const sharedRoomId = new URLSearchParams(location.search).get("id") || "";
    const joined = await joinRoomWithRepair(wanted, sharedRoomId);
    if (!stillActive()) return;
    room = await getRoom(joined.id);
    if (!stillActive()) return;
    if (!room) throw new Error("room not found");
    syncRoomMeta(room.playback_state);
    if (metaHas(roomMeta.banned, user.id)) {
      await leaveRoom(room.id).catch(() => {});
      throw new Error("banned from room");
    }
    movie = movieForRoom(room);
    isHost = room.host === user.id;
    members = (await roomMembers(room.id)).filter((member) => !metaHas(roomMeta.banned, member.user_id));
    preloadAvatars(members);
    knownMemberIds = new Set(members.map((member) => String(member.user_id)));
    membersSeeded = true;
    if (!stillActive()) return;
    const messages = await loadMessages(room.id);
    if (!stillActive()) return;
    chatRows = messages;
    preloadAvatars(chatRows.map((message) => ({ avatar_url: message.sender_avatar })));
    chatRows.push({
      client_id: `system-self-${room.id}-${user.id}-${Date.now()}`,
      kind: "system",
      body: "Você entrou na sala.",
      created_at: new Date().toISOString()
    });
    renderRoom();
    mountRoom();
  } catch (error) {
    if (!stillActive()) return;
    const message = error.message === "invite required"
      ? "Esta sala é privada. Peça um convite novo ao anfitrião."
      : error.message === "room not found"
        ? "Sala não encontrada. Confira o link."
        : String(error.message || "").includes("banned")
          ? "Você foi expulso desta sala. Só o anfitrião pode liberar sua entrada."
          : error.message;
    qs("#page-content").innerHTML = `<div class="page-section">${emptyState("fa-tower-broadcast", "Não foi possível entrar", message)}<div class="row" style="justify-content:center;margin-top:14px"><a class="btn btn-primary" href="/party"><i class="fa-solid fa-arrow-left"></i>Voltar ao lobby</a></div></div>`;
  }
}

/* ---------------------------------------------------------------------------
 * Voice call (WebRTC mesh over the room Realtime channel)
 * ------------------------------------------------------------------------ */
function presenceEntries() {
  return Object.values(realtimeChannel?.presenceState?.() || {})
    .flat()
    .filter((entry) => entry?.user_id);
}

function sendVoice(event, payload) {
  if (!realtimeChannel) return;
  try {
    realtimeChannel.send({ type: "broadcast", event, payload });
  } catch {}
}

function startVoiceAnalyser(stream, userId) {
  if (!stream) return;
  try {
    if (!voice.context) {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      voice.context = new AudioCtx();
    }
    const resumed = voice.context.resume?.();
    resumed?.catch?.(() => {});
    const source = voice.context.createMediaStreamSource(stream);
    const analyser = voice.context.createAnalyser();
    analyser.fftSize = 512;
    analyser.smoothingTimeConstant = 0.68;
    source.connect(analyser);
    voice.analysers.set(String(userId), {
      analyser,
      source,
      data: new Uint8Array(analyser.fftSize)
    });
    startVoiceMeter();
  } catch (error) {
    console.warn("[party] analisador de voz:", error.message);
  }
}

function startVoiceMeter() {
  if (voice.meterTimer) return;
  voice.meterTimer = window.setInterval(() => {
    const next = new Set();
    voice.analysers.forEach((entry, userId) => {
      if (userId === String(user.id) && voice.muted) return;
      entry.analyser.getByteTimeDomainData(entry.data);
      let sum = 0;
      for (const sample of entry.data) {
        const centered = (sample - 128) / 128;
        sum += centered * centered;
      }
      const rms = Math.sqrt(sum / entry.data.length);
      const wasSpeaking = voice.speaking.has(userId);
      if (rms > (wasSpeaking ? 0.025 : 0.045)) next.add(userId);
    });
    const changed = next.size !== voice.speaking.size
      || [...next].some((id) => !voice.speaking.has(id));
    if (!changed) return;
    voice.speaking = next;
    updateSpeakingClasses();
  }, 120);
}

function updateSpeakingClasses() {
  qsa("[data-voice-speaking]").forEach((element) => {
    element.classList.toggle("is-speaking", voice.speaking.has(String(element.dataset.voiceSpeaking)));
  });
  qsa("[data-party-profile]").forEach((element) => {
    element.classList.toggle("is-speaking", voice.speaking.has(String(element.dataset.partyProfile)));
  });
}

function renderVoiceStrip() {
  const strip = qs("#party-voice-strip");
  if (!strip) return;
  const people = [...voice.participants.values()];
  if (!voice.joined && !people.length) {
    strip.innerHTML = `<span class="party-voice-empty">Call de voz desligada</span>`;
    return;
  }
  const ordered = voice.joined
    ? [selfVoiceParticipant(), ...people.filter((person) => String(person.user_id) !== String(user.id))]
    : people;
  strip.innerHTML = ordered.map((person) => {
    const id = String(person.user_id);
    const speaking = voice.speaking.has(id);
    return `<button class="party-voice-person ${speaking ? "is-speaking" : ""}" data-profile-user="${escapeHTML(id)}" data-voice-speaking="${escapeHTML(id)}" type="button" title="${escapeHTML(person.name || "Convidado")}${speaking ? " · falando" : ""}">
      ${avatar({ name: person.name || "Convidado", avatar_url: person.avatar_url || "" }, "sm")}
      <span class="voice-name">${escapeHTML(person.name || "Convidado")}</span>
    </button>`;
  }).join("");
}

function updateVoiceButton() {
  const button = qs("[data-voice-toggle]");
  if (!button) return;
  const active = voice.joined && !voice.muted;
  button.classList.toggle("is-live", voice.joined);
  button.classList.toggle("is-muted", voice.muted);
  button.setAttribute("aria-pressed", String(active));
  button.innerHTML = `<i class="fa-solid fa-microphone${active ? "" : "-slash"}"></i><span>${voice.joined ? (voice.muted ? "Ativar mic" : "Mutar") : "Entrar na call"}</span>`;
}

async function trackVoicePresence() {
  if (!realtimeChannel) return;
  try {
    await realtimeChannel.track({
      user_id: user.id,
      name: user.name,
      avatar_url: user.avatar_url || "",
      voice: voice.joined
    });
  } catch (error) {
    console.warn("[party] presença de voz:", error.message);
  }
}

function micErrorMessage(error) {
  switch (error?.name) {
    case "NotAllowedError":
    case "SecurityError":
      return "Permissão de microfone bloqueada. Abra o cadeado da barra de endereço, permita o microfone e tente de novo.";
    case "NotFoundError":
      return "Nenhum microfone encontrado neste aparelho.";
    case "NotReadableError":
      return "O microfone está ocupado por outro app. Feche o outro app e tente de novo.";
    case "AbortError":
      return "A captura de áudio foi interrompida. Tente de novo.";
    default:
      return `Não foi possível acessar o microfone${error?.name ? ` (${error.name})` : ""}.`;
  }
}

async function requestMicStream() {
  const preferred = {
    audio: {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true
    },
    video: false
  };
  try {
    return await navigator.mediaDevices.getUserMedia(preferred);
  } catch (error) {
    // Alguns Android recusam os constraints de processamento, mas aceitam
    // áudio puro. Só repete quando o erro permite uma segunda tentativa.
    if (!["OverconstrainedError", "NotFoundError", "NotReadableError", "TypeError"].includes(error?.name)) throw error;
    return navigator.mediaDevices.getUserMedia({ audio: true, video: false });
  }
}

async function joinVoice() {
  if (voice.joined) return;
  if (!navigator.mediaDevices?.getUserMedia || typeof RTCPeerConnection === "undefined") {
    toast("Seu navegador não suporta chamada de voz.", "error", "Call");
    return;
  }

  let stream;
  try {
    stream = await requestMicStream();
  } catch (error) {
    console.warn("[party] microfone:", error);
    toast(micErrorMessage(error), "error", "Microfone");
    return;
  }

  voice.stream = stream;
  voice.joined = true;
  voice.muted = false;
  voice.participants.set(String(user.id), selfVoiceParticipant());
  startVoiceAnalyser(stream, user.id);

  try {
    await trackVoicePresence();
    sendVoice("voice-join", selfVoiceParticipant());
    for (const entry of presenceEntries()) {
      if (String(entry.user_id) === String(user.id) || !entry.voice) continue;
      voice.participants.set(String(entry.user_id), {
        user_id: entry.user_id,
        name: entry.name || "Convidado",
        avatar_url: entry.avatar_url || ""
      });
      if (String(user.id) < String(entry.user_id)) ensureVoicePeer(entry.user_id, true);
    }
    renderVoiceStrip();
    updateVoiceButton();
    toast("Você entrou na call.", "success", "Voz");
  } catch (error) {
    console.warn("[party] sincronização da call:", error);
    renderVoiceStrip();
    updateVoiceButton();
    toast("Microfone ativo, mas a call não sincronizou. Tente sair e entrar de novo.", "error", "Call");
  }
}

function toggleVoiceMute() {
  if (!voice.joined || !voice.stream) return;
  voice.muted = !voice.muted;
  voice.stream.getAudioTracks().forEach((track) => { track.enabled = !voice.muted; });
  if (voice.muted) voice.speaking.delete(String(user.id));
  updateVoiceButton();
  updateSpeakingClasses();
  renderVoiceStrip();
  sendVoice("voice-state", { user_id: user.id, muted: voice.muted });
}

function attachRemoteAudio(userId, stream) {
  if (!stream) return;
  let audio = voice.audioEls.get(String(userId));
  if (!audio) {
    audio = document.createElement("audio");
    audio.autoplay = true;
    audio.playsInline = true;
    audio.className = "party-remote-audio";
    document.body.appendChild(audio);
    voice.audioEls.set(String(userId), audio);
  }
  audio.srcObject = stream;
  audio.play().catch(() => {});
  startVoiceAnalyser(stream, userId);
}

function ensureVoicePeer(remoteId, initiator = false) {
  if (!voice.joined || !voice.stream || String(remoteId) === String(user.id)) return null;
  if (typeof RTCPeerConnection === "undefined") return null;
  let peer = voice.peers.get(String(remoteId));
  if (peer) return peer;

  const pc = new RTCPeerConnection({
    iceServers: [
      { urls: "stun:stun.l.google.com:19302" },
      { urls: "stun:stun1.l.google.com:19302" }
    ]
  });
  peer = { pc, remoteId: String(remoteId), offered: false, remoteSet: false };
  voice.peers.set(String(remoteId), peer);

  voice.stream.getTracks().forEach((track) => pc.addTrack(track, voice.stream));
  pc.onicecandidate = (event) => {
    if (event.candidate) {
      sendVoice("voice-ice", {
        from: user.id,
        to: String(remoteId),
        candidate: event.candidate
      });
    }
  };
  pc.ontrack = (event) => {
    attachRemoteAudio(remoteId, event.streams[0] || new MediaStream([event.track]));
  };
  pc.onconnectionstatechange = () => {
    if (pc.connectionState === "failed" || pc.connectionState === "closed") {
      removeVoicePeer(remoteId);
      renderVoiceStrip();
    }
  };

  if (initiator) {
    peer.offered = true;
    pc.createOffer()
      .then((offer) => pc.setLocalDescription(offer))
      .then(() => sendVoice("voice-offer", {
        from: user.id,
        to: String(remoteId),
        sdp: pc.localDescription
      }))
      .catch((error) => console.warn("[party] offer:", error.message));
  }
  return peer;
}

async function flushPendingIce(peer) {
  if (!peer) return;
  const pending = voice.icePending.get(peer.remoteId);
  if (!pending?.length) return;
  voice.icePending.delete(peer.remoteId);
  for (const candidate of pending) {
    try {
      await peer.pc.addIceCandidate(new RTCIceCandidate(candidate));
    } catch (error) {
      console.warn("[party] ice pendente:", error.message);
    }
  }
}

function removeVoicePeer(userId) {
  const id = String(userId);
  const peer = voice.peers.get(id);
  if (peer) {
    try { peer.pc.close(); } catch {}
    voice.peers.delete(id);
  }
  const analyser = voice.analysers.get(id);
  if (analyser) {
    try { analyser.source.disconnect(); } catch {}
    voice.analysers.delete(id);
  }
  const audio = voice.audioEls.get(id);
  if (audio) {
    try { audio.pause(); } catch {}
    audio.srcObject = null;
    audio.remove();
    voice.audioEls.delete(id);
  }
  voice.participants.delete(id);
  voice.speaking.delete(id);
  voice.icePending.delete(id);
}

function leaveVoice(announce = true) {
  if (!voice.joined) return;
  if (announce) sendVoice("voice-leave", { user_id: user.id });
  voice.joined = false;
  voice.muted = false;
  voice.stream?.getTracks().forEach((track) => track.stop());
  voice.stream = null;
  voice.peers.forEach((peer) => { try { peer.pc.close(); } catch {} });
  voice.peers.clear();
  voice.analysers.forEach((entry) => { try { entry.source.disconnect(); } catch {} });
  voice.analysers.clear();
  voice.audioEls.forEach((audio) => {
    try { audio.pause(); } catch {}
    audio.srcObject = null;
    audio.remove();
  });
  voice.audioEls.clear();
  voice.icePending.clear();
  voice.participants.clear();
  voice.speaking.clear();
  clearInterval(voice.meterTimer);
  voice.meterTimer = 0;
  try {
    const closing = voice.context?.close();
    closing?.catch?.(() => {});
  } catch {}
  voice.context = null;
  if (announce) trackVoicePresence().catch(() => {});
  renderVoiceStrip();
  updateVoiceButton();
}

function syncVoiceFromPresence() {
  if (!realtimeChannel) return;
  const entries = presenceEntries();
  const voiceIds = new Set(entries.filter((entry) => entry.voice).map((entry) => String(entry.user_id)));
  for (const id of [...voice.participants.keys()]) {
    if (id === String(user.id)) continue;
    if (!voiceIds.has(id)) removeVoicePeer(id);
  }
  for (const entry of entries) {
    const id = String(entry.user_id);
    if (id === String(user.id) || !entry.voice) continue;
    voice.participants.set(id, {
      user_id: entry.user_id,
      name: entry.name || "Convidado",
      avatar_url: entry.avatar_url || ""
    });
    if (voice.joined && String(user.id) < id) ensureVoicePeer(id, true);
  }
  renderVoiceStrip();
  updateSpeakingClasses();
}

function renderRoom() {
  document.body.classList.remove("party-typing");
  const participants = members.map((member) => ({
    ...member,
    online: member.user_id === user.id,
    isHost: member.is_host
  }));
  const canPlay = Boolean(movie && isDirectVideo(movie.stream));
  const nextEntry = isHost ? nextRoomEpisode() : null;

  qs("#page-content").innerHTML = `
    <section class="party-room party-room-v2">
      <div class="party-watch">
        <header class="party-room-head glass">
          <div class="party-room-meta">
            <span class="party-live-pill"><i class="fa-solid fa-circle"></i> ao vivo</span>
            <button class="party-people-pill" id="party-member-count" data-party-people type="button" aria-label="Ver pessoas na sala" title="Ver pessoas na sala"><i class="fa-solid fa-users"></i> ${participants.length}</button>
          </div>
          <div class="party-room-title">
            <h1 id="party-room-name">${escapeHTML(room.name || movie?.title || "Sala sem título")}</h1>
            <span id="party-movie-title">${escapeHTML(movie?.title || "Sala sem vídeo")}</span>
          </div>
        </header>

        <div class="party-stage glass ${canPlay ? "has-video" : ""}" id="party-stage">
          ${movie
            ? canPlay
              ? `<div class="party-video-wrap">
                  <video id="party-video" playsinline preload="metadata"></video>
                  <div class="player-hitbox" id="party-hitbox"></div>
                  <div class="player-overlay party-overlay" id="party-overlay">
                    <div class="player-top-bar">
                      <div class="player-top-left">
                        <div class="meta-info">
                          <span class="meta-title">${escapeHTML(movie.title || "Sala")}</span>
                          <span class="meta-subtitle">${escapeHTML(room.name || "")}</span>
                        </div>
                      </div>
                      <span class="brand-logo-pk">W00</span>
                    </div>
                    <div class="player-bottom-wrapper">
                      <div class="timeline-container">
                        <button class="control-icon" data-party-play type="button" aria-label="Reproduzir"><i class="fa-solid fa-play"></i></button>
                        <div class="timeline ${isHost ? "" : "is-disabled"}" id="party-timeline" role="slider" aria-label="Progresso do vídeo" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0" tabindex="0">
                          <div class="timeline-buffered" id="party-buffered"></div>
                          <div class="timeline-progress" id="party-progress"><div class="timeline-handle"></div></div>
                        </div>
                        <span class="time-display" id="party-time">00:00 / 00:00</span>
                      </div>
                      <div class="controls-bar">
                        <div class="controls-left">
                          <button class="control-icon" data-party-back10 type="button" title="Voltar 10s" aria-label="Voltar 10 segundos" ${isHost ? "" : "disabled"}><i class="fa-solid fa-rotate-left"></i></button>
                          <button class="control-icon" data-party-forward10 type="button" title="Avançar 10s" aria-label="Avançar 10 segundos" ${isHost ? "" : "disabled"}><i class="fa-solid fa-rotate-right"></i></button>
                          <div class="volume-container">
                            <button class="control-icon" data-party-mute type="button" aria-label="Silenciar"><i class="fa-solid fa-volume-high"></i></button>
                            <input type="range" class="volume-slider" id="party-volume" min="0" max="1" step="0.05" value="1" aria-label="Volume">
                          </div>
                        </div>
                        <div class="controls-right">
                          <button class="control-icon" data-party-fullscreen type="button" title="Tela cheia" aria-label="Tela cheia"><i class="fa-solid fa-expand"></i></button>
                        </div>
                      </div>
                    </div>
                  </div>
                </div>`
              : `<div class="party-embed-wrap">
                  <iframe id="party-iframe" src="${escapeHTML(movie.stream)}" allow="autoplay; encrypted-media; picture-in-picture; fullscreen" allowfullscreen></iframe>
                </div>`
            : `<div class="party-stage-empty">${emptyState("fa-film", "Sala sem vídeo", "Nenhum vídeo definido para esta sala.")}</div>`}
        </div>

      </div>

      <aside class="party-chat party-side glass" aria-label="Chat da sala">
        <div class="party-chat-tools">
          ${nextEntry ? `<button class="party-tool" data-party-next type="button" title="${escapeHTML(nextEntry.name || nextEntry.item.title)}"><i class="fa-solid fa-forward-step"></i><span>Próximo EP</span></button>` : ""}
          ${isHost ? `<button class="party-tool" data-party-switch type="button"><i class="fa-solid fa-clapperboard"></i><span>Trocar título</span></button>` : ""}
          <button class="party-tool" data-copy-room-link type="button"><i class="fa-solid fa-link"></i><span>Copiar link</span></button>
          ${isHost ? `<button class="party-tool" data-room-controls type="button"${roomMeta.banned.length || roomMeta.muted.length ? "" : " hidden"}><i class="fa-solid fa-user-shield"></i><span>Gerenciar</span></button>` : ""}
        </div>
        <div class="party-chat-log" id="party-chat-log" role="log" aria-live="polite"></div>
        <form class="party-chat-form" id="party-chat-form">
          <input id="party-chat-input" maxlength="1000" placeholder="Escreva uma mensagem..." autocomplete="off" enterkeyhint="send" aria-label="Mensagem do chat">
          <button type="submit" aria-label="Enviar mensagem"><i class="fa-solid fa-paper-plane"></i></button>
        </form>
      </aside>
    </section>`;

  renderParticipants();
  renderChat();
  updateChatMutedState();
  renderedMovieId = room?.movie_id || null;
}

function currentPresenceIds() {
  const entries = Object.values(realtimeChannel?.presenceState?.() || {})
    .flat()
    .filter((entry) => entry?.user_id);
  return new Set(entries.map((entry) => entry.user_id));
}

async function refreshMembers(onlineIds = new Set()) {
  const roomId = room?.id;
  if (!roomId || document.body.dataset.page !== "pkparty") return;
  const request = ++membersRequest;
  try {
    const next = await roomMembers(roomId);
    if (request !== membersRequest || room?.id !== roomId || document.body.dataset.page !== "pkparty") return;
    // room_members is the source of truth for who is still in the room.
    // Presence only decides the online dot; merging it back into membership
    // resurrects people whose leave has already been committed.
    if (!Array.isArray(next) || !next.length) return;
    const cleanMembers = next.filter((member) => !metaHas(roomMeta.banned, member.user_id));
    if (!membersSeeded) {
      knownMemberIds = new Set(cleanMembers.map((member) => String(member.user_id)));
      membersSeeded = true;
    } else {
      const currentIds = new Set(cleanMembers.map((member) => String(member.user_id)));
      cleanMembers.forEach((member) => {
        const id = String(member.user_id);
        if (id === String(user.id) || knownMemberIds.has(id)) return;
        knownMemberIds.add(id);
        appendSystemMessage(
          `${member.name || "Alguém"} entrou na sala.`,
          `system-join-${roomId}-${id}-${Date.now()}`
        );
      });
      knownMemberIds = currentIds;
    }
    members = cleanMembers;
    preloadAvatars(members);
    renderParticipants(onlineIds);
  } catch (error) {
    console.warn("[party] membros:", error.message);
  }
}

function syncPresenceMembers() {
  const onlineIds = currentPresenceIds();
  renderParticipants(onlineIds);
  syncVoiceFromPresence();
  refreshMembers(onlineIds);
}

function setPartyTab(tab = "chat") {
  activePartyTab = tab === "people" ? "people" : "chat";
  qsa("[data-party-tab]").forEach((button) => {
    const active = button.dataset.partyTab === activePartyTab;
    button.classList.toggle("is-active", active);
    button.setAttribute("aria-selected", String(active));
    button.tabIndex = active ? 0 : -1;
    if (active) button.classList.remove("has-unread");
  });
  qsa("[data-party-panel]").forEach((panel) => {
    const active = panel.dataset.partyPanel === activePartyTab;
    panel.classList.toggle("is-active", active);
    panel.hidden = !active;
  });
  if (activePartyTab === "chat") {
    const log = qs("#party-chat-log");
    if (log) log.scrollTop = log.scrollHeight;
  } else {
      qs("#party-chat-input")?.blur();
  }
}

function syncPartyViewport() {
  if (document.body.dataset.page !== "pkparty") return;
  cancelAnimationFrame(partyViewportFrame);
  partyViewportFrame = requestAnimationFrame(() => {
    const height = Math.round(window.visualViewport?.height || window.innerHeight);
    document.documentElement.style.setProperty("--party-viewport-h", `${height}px`);
  });
}

function bindPartyViewport() {
  if (window.__w00PartyViewportBound) {
    syncPartyViewport();
    return;
  }
  window.__w00PartyViewportBound = true;
  const update = () => syncPartyViewport();
  window.visualViewport?.addEventListener("resize", update);
  window.visualViewport?.addEventListener("scroll", update);
  window.addEventListener("resize", update);
  syncPartyViewport();
}

function announcePresenceJoin(payload = {}) {
  if (!membersSeeded) return;
  const joined = payload.joinedPresences || payload.newPresences || [];
  joined.forEach((entry) => {
    const id = String(entry?.user_id || "");
    if (!id || id === String(user.id) || knownMemberIds.has(id)) return;
    knownMemberIds.add(id);
    appendSystemMessage(
      `${entry.name || "Alguém"} entrou na sala.`,
      `system-join-${room?.id || "room"}-${id}-${Date.now()}`
    );
  });
}

function handlePresenceLeave(payload = {}) {
  const leftKeys = new Set(
    (payload.leftPresences || [])
      .map((entry) => entry?.user_id)
      .filter(Boolean)
      .map(String)
  );
  if (user?.id) leftKeys.delete(String(user.id));
  if (leftKeys.size) {
    const leavers = members.filter((member) => leftKeys.has(String(member.user_id)));
    members = members.filter((member) => !leftKeys.has(String(member.user_id)));
    leftKeys.forEach((id) => {
      knownMemberIds.delete(String(id));
      typingUsers.delete(id);
      removeVoicePeer(id);
    });
    renderTypingIndicator();
    renderParticipants(currentPresenceIds());
    renderVoiceStrip();
    leavers.forEach((member) => {
      appendSystemMessage(
        `${member.name || "Alguém"} saiu da sala.`,
        `system-leave-${room?.id || "room"}-${member.user_id}-${Date.now()}`,
        "leave"
      );
    });
  }
  // Let the leave RPC finish deleting room_members before the DB refresh.
  setTimeout(syncPresenceMembers, 1200);
}

function renderParticipants(onlineIds = new Set()) {
  const all = members.map((member) => ({
    ...member,
    online: member.user_id === user.id || onlineIds.has(member.user_id)
  }));
  all.sort((a, b) => Number(b.is_host) - Number(a.is_host));
  const list = qs("#party-participants");
  if (list) {
    list.innerHTML = all.map((person) => {
      const id = String(person.user_id);
      const speaking = voice.speaking.has(id);
      const muted = metaHas(roomMeta.muted, person.user_id);
      const name = id === String(user.id) ? "Você" : (person.name || "Convidado");
      const status = [
        person.is_host ? "Anfitrião" : person.online ? "Online" : "Offline",
        muted ? "silenciado no chat" : "",
        speaking ? "falando" : ""
      ].filter(Boolean).join(" · ");
      const label = `${name} · ${status}`;
      return `<button class="party-member${person.is_host ? " is-host" : ""}${person.online ? " is-online" : " is-offline"}${speaking ? " is-speaking" : ""}" data-party-profile="${escapeHTML(id)}" type="button" aria-label="${escapeHTML(label)}" title="${escapeHTML(label)}">
        <span class="party-member-avatar">${avatar({ name: person.name, avatar_url: person.avatar_url }, "xs")}<span class="party-member-dot" aria-hidden="true"></span></span>
        <span class="party-member-body"><strong>${escapeHTML(name)}${person.is_host ? '<i class="fa-solid fa-crown" aria-label="Anfitrião"></i>' : ""}</strong><span>${escapeHTML(status)}</span></span>
        ${muted ? '<i class="fa-solid fa-comment-slash party-member-muted" aria-label="Silenciado no chat"></i>' : ""}
      </button>`;
    }).join("");
  }
  const online = all.filter((person) => person.online).length;
  const count = qs("#party-member-count");
  if (count) count.innerHTML = `<i class="fa-solid fa-users"></i> ${all.length}`;
  const onlineCount = qs("#party-online-count");
  if (onlineCount) onlineCount.textContent = `${online} online`;
  const peopleCount = qs("#party-people-count");
  if (peopleCount) peopleCount.textContent = all.length;
  const peopleNote = qs("#party-people-note");
  if (peopleNote) peopleNote.textContent = `${all.length} na sala`;
}

function chatMessageMarkup(message, showIdentity = true) {
  if (message.kind === "system") {
    const icon = message.tone === "leave" ? "fa-arrow-right-from-bracket" : "fa-arrow-right-to-bracket";
    return `<div class="chat-msg system" role="status"><p><i class="fa-solid ${icon}" aria-hidden="true"></i>${escapeHTML(message.body || "")}</p></div>`;
  }
  const self = message.user_id === user.id;
  const identity = showIdentity
    ? `<button class="chat-msg-avatar" data-profile-user="${escapeHTML(message.user_id)}" type="button" aria-label="Ver perfil de ${escapeHTML(message.sender_name || "Convidado")}">${avatar({ name: message.sender_name || "Convidado", avatar_url: message.sender_avatar || "" }, "xs")}</button>`
    : "";
  const name = showIdentity
    ? `<button class="chat-name" data-profile-user="${escapeHTML(message.user_id)}" type="button">${escapeHTML(self ? "Você" : message.sender_name || "Convidado")}</button>`
    : "";
  return `<div class="chat-msg ${self ? "self" : ""}${showIdentity ? "" : " grouped"}">${identity}<div class="chat-msg-body">${name}<p>${escapeHTML(message.body)}</p></div></div>`;
}

function chatMarkup() {
  return chatRows.map((message, index) => {
    const previous = chatRows[index - 1];
    return chatMessageMarkup(message, !previous || previous.user_id !== message.user_id);
  }).join("");
}

function typingLabel() {
  const names = [...typingUsers.values()].map((entry) => entry.name).filter(Boolean);
  if (!names.length) return "";
  if (names.length > 2) return "Várias pessoas estão digitando";
  if (names.length === 2) return `${names[0]} e ${names[1]} estão digitando`;
  return `${names[0]} está digitando`;
}

function isChatNearBottom(log, threshold = 48) {
  if (!log) return true;
  return log.scrollHeight - log.scrollTop - log.clientHeight <= threshold;
}

function renderTypingIndicator() {
  const log = qs("#party-chat-log");
  if (!log) return;
  const stick = isChatNearBottom(log);
  let indicator = qs("#party-typing", log);
  const label = typingLabel();
  if (!label) {
    indicator?.remove();
    return;
  }
  if (!indicator) {
    indicator = document.createElement("div");
    indicator.id = "party-typing";
    indicator.className = "chat-typing";
    indicator.setAttribute("aria-live", "polite");
  }
  indicator.innerHTML = `<span class="chat-typing-dots" aria-hidden="true"><span></span><span></span><span></span></span><span>${escapeHTML(label)}</span>`;
  log.appendChild(indicator);
  if (stick) log.scrollTop = log.scrollHeight;
}

function pruneTyping() {
  const now = Date.now();
  let changed = false;
  typingUsers.forEach((entry, id) => {
    if (now - entry.at > TYPING_TTL_MS) {
      typingUsers.delete(id);
      changed = true;
    }
  });
  if (changed) renderTypingIndicator();
  typingPruneTimer = typingUsers.size ? setTimeout(pruneTyping, TYPING_PRUNE_INTERVAL_MS) : 0;
}

function clearTyping(payload = {}) {
  if (!payload?.user_id || payload.user_id === user?.id) return;
  if (typingUsers.delete(payload.user_id)) renderTypingIndicator();
}

function markTyping(payload) {
  if (!payload?.user_id || payload.user_id === user.id) return;
  if (payload.typing === false) {
    clearTyping(payload);
    return;
  }
  typingUsers.set(payload.user_id, {
    name: payload.sender_name || "Alguém",
    at: Date.now()
  });
  clearTimeout(typingPruneTimer);
  typingPruneTimer = setTimeout(pruneTyping, TYPING_PRUNE_INTERVAL_MS);
  renderTypingIndicator();
}

function stopTyping() {
  clearTimeout(typingStopTimer);
  typingStopTimer = 0;
  if (!typingActive) return;
  typingActive = false;
  lastTypingSent = 0;
  if (!room?.id || !realtimeChannel) return;
  try {
    realtimeChannel.send({
      type: "broadcast",
      event: "typing-stop",
      payload: { room_id: room.id, user_id: user.id }
    });
  } catch {}
}

function broadcastTyping(value = "") {
  if (!String(value || "").trim()) {
    stopTyping();
    return;
  }
  if (!room?.id || !realtimeChannel) return;
  const now = Date.now();
  if (now - lastTypingSent >= TYPING_SEND_THROTTLE_MS) {
    lastTypingSent = now;
    typingActive = true;
    try {
      realtimeChannel.send({
        type: "broadcast",
        event: "typing",
        payload: { room_id: room.id, user_id: user.id, sender_name: user.name }
      });
    } catch {}
  }
  // Se a pessoa parar de digitar, avisa o outro lado em menos de 1s.
  clearTimeout(typingStopTimer);
  typingStopTimer = setTimeout(stopTyping, TYPING_STOP_DELAY_MS);
}

function renderChat() {
  const log = qs("#party-chat-log");
  if (!log) return;
  log.innerHTML = chatMarkup();
  log.scrollTop = log.scrollHeight;
  renderTypingIndicator();
}

function appendSystemMessage(body, clientId = "", tone = "join") {
  const text = String(body || "").trim();
  if (!text) return;
  appendChat({
    client_id: clientId || `system-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    kind: "system",
    tone,
    body: text,
    created_at: new Date().toISOString()
  });
}

function appendChat(message) {
  if (!message?.client_id) return;
  const isSelf = Boolean(message.user_id && message.user_id === user.id);
  if (message.user_id && !isSelf) {
    typingUsers.delete(message.user_id);
  }
  if (message.user_id && !isSelf && metaHas(roomMeta.muted, message.user_id)) {
    renderTypingIndicator();
    return;
  }
  if (chatRows.some((row) => row.client_id === message.client_id)) {
    renderTypingIndicator();
    return;
  }
  const previous = chatRows[chatRows.length - 1];
  const showIdentity = !previous || previous.user_id !== message.user_id;
  chatRows.push(message);
  const log = qs("#party-chat-log");
  if (!log) return;
  const stick = isSelf || isChatNearBottom(log);
  log.insertAdjacentHTML("beforeend", chatMessageMarkup(message, showIdentity));
  renderTypingIndicator();
  if (stick) log.scrollTop = log.scrollHeight;
  if (!isSelf && activePartyTab !== "chat") {
    qs('[data-party-tab="chat"]')?.classList.add("has-unread");
  }
}

function roomShareUrl() {
  const url = new URL(roomPath(room.code), location.origin);
  if (room?.id) url.searchParams.set("id", room.id);
  return url.toString();
}

async function copyText(text, message = "Link copiado.") {
  try {
    await navigator.clipboard.writeText(text);
    toast(message, "success", "Compartilhar");
  } catch {
    const input = document.createElement("textarea");
    input.value = text;
    input.style.position = "fixed";
    input.style.opacity = "0";
    document.body.appendChild(input);
    input.select();
    try {
      document.execCommand("copy");
      toast(message, "success", "Compartilhar");
    } catch {
      toast(text, "info", "Copie manualmente");
    }
    input.remove();
  }
}

function partyFullscreenElement() {
  return document.fullscreenElement || document.webkitFullscreenElement || document.msFullscreenElement || null;
}

// Native fullscreen on the stage container (same approach as the reference
// player) so the in-room controls stay visible while the browser hides its
// chrome and the mobile navigation bar.
async function togglePartyTheater(force) {
  const stage = qs("#party-stage");
  if (!stage) return;
  const isFullscreen = partyFullscreenElement() === stage;
  const wantFullscreen = typeof force === "boolean" ? force : !isFullscreen;
  if (wantFullscreen === isFullscreen) return;

  if (!wantFullscreen) {
    try {
      if (document.exitFullscreen) await document.exitFullscreen();
      else if (document.webkitExitFullscreen) document.webkitExitFullscreen();
      else if (document.msExitFullscreen) document.msExitFullscreen();
    } catch {}
    return;
  }

  const request = stage.requestFullscreen || stage.webkitRequestFullscreen || stage.msRequestFullscreen;
  if (request) {
    try {
      await request.call(stage, { navigationUI: "hide" });
      return;
    } catch {}
  }
  // iOS Safari cannot fullscreen a container; fullscreen the video element.
  const video = qs("#party-video");
  if (video && typeof video.webkitEnterFullscreen === "function") {
    try { video.webkitEnterFullscreen(); } catch {}
  }
}

function syncPartyFullscreenUi() {
  const stage = qs("#party-stage");
  const active = Boolean(stage && partyFullscreenElement() === stage);
  stage?.classList.toggle("is-theater", active);
  document.body.classList.toggle("party-theater", active);
  qsa("[data-party-fullscreen]").forEach((button) => {
    const icon = button.querySelector("i");
    if (icon) icon.className = `fa-solid fa-${active ? "compress" : "expand"}`;
    button.setAttribute("aria-pressed", String(active));
  });
  if (!active) stage?.scrollIntoView({ block: "nearest" });
}

function bindPartyFullscreenListener() {
  if (window.__w00PartyFullscreenBound) return;
  window.__w00PartyFullscreenBound = true;
  ["fullscreenchange", "webkitfullscreenchange", "MSFullscreenChange"].forEach((eventName) => {
    document.addEventListener(eventName, syncPartyFullscreenUi);
  });
}

async function goToNextEpisode() {
  if (!isHost || !room?.id) return;
  const next = nextRoomEpisode();
  if (!next) {
    toast("Este é o último episódio da série.", "info", "Maratona");
    return;
  }
  const button = qs("[data-party-next]");
  if (button) {
    button.disabled = true;
    button.classList.add("is-loading");
  }
  const previousVideo = qs("#party-video");
  const wasPlaying = Boolean(previousVideo && !previousVideo.paused);
  clearInterval(heartbeat);
  heartbeat = null;
  try { previousVideo?.pause(); } catch {}
  try {
    const updated = await updateRoomMovie(room.id, next.item.id, { paused: !wasPlaying, time: 0, at: Date.now() }, roomMeta);
    if (!updated) throw new Error("A sala não confirmou a troca de episódio.");
    applyRoomRow(updated);
    // Se o Realtime venceu a corrida, a linha recebida já basta; se a
    // renderização não reconheceu o novo ID, faz uma leitura final.
    if (renderedMovieId !== next.item.id) {
      const latest = await getRoom(room.id);
      if (latest) applyRoomRow(latest);
    }
    if (wasPlaying) safePlay(qs("#party-video"));
    toast(`Próximo episódio: ${next.name || next.item.title}`, "info", "Maratona");
  } catch (error) {
    toast("Não foi possível trocar o episódio.", "error");
    if (wasPlaying) safePlay(previousVideo);
    if (button) {
      button.disabled = false;
      button.classList.remove("is-loading");
    }
  }
}

function updateChatMutedState() {
  const muted = metaHas(roomMeta.muted, user?.id);
  const form = qs("#party-chat-form");
  const input = qs("#party-chat-input");
  if (form) form.classList.toggle("is-muted", muted);
  if (input) {
    input.disabled = muted;
    input.placeholder = muted ? "Você foi silenciado pelo anfitrião." : "Escreva uma mensagem...";
  }
  let note = qs("#party-chat-muted");
  if (muted && form && !note) {
    note = document.createElement("div");
    note.id = "party-chat-muted";
    note.className = "party-chat-muted";
    note.innerHTML = `<i class="fa-solid fa-comment-slash"></i><span>O anfitrião silenciou você nesta sala.</span>`;
    form.before(note);
  }
  if (!muted) note?.remove();
  const manage = qs("[data-room-controls]");
  if (manage) manage.hidden = !(isHost && (roomMeta.banned.length || roomMeta.muted.length));
}

async function persistRoomMeta() {
  if (!room?.id || !isHost) return;
  const video = qs("#party-video");
  const playback = video
    ? { paused: video.paused, time: Number(video.currentTime) || 0, at: Date.now() }
    : { ...(room.playback_state || {}) };
  delete playback.banned;
  delete playback.muted;
  await savePlaybackState(room.id, playback, roomMeta);
  room = { ...room, playback_state: { ...playback, ...roomMeta } };
}

async function kickMember(userId) {
  if (!isHost || !room?.id || String(userId) === String(user.id)) return;
  const person = memberFor(userId) || { user_id: userId, name: "Convidado", avatar_url: "" };
  const previousMeta = { banned: [...roomMeta.banned], muted: [...roomMeta.muted] };
  metaAdd(roomMeta.banned, { id: userId, name: person.name, avatar_url: person.avatar_url });
  roomMeta.muted = metaRemove(roomMeta.muted, userId);
  try {
    await persistRoomMeta();
    // A policy do host só existe depois da migração 004; se ainda não rodou,
    // o alvo sai pelo broadcast abaixo e o ban fica no playback_state.
    try {
      const { error: removeError } = await getClient().from("room_members")
        .delete()
        .eq("room_id", room.id)
        .eq("user_id", userId);
      if (removeError) console.warn("[party] remover membro:", removeError.message);
    } catch (error) {
      console.warn("[party] remover membro:", error.message);
    }
    sendVoice("member-kicked", {
      sender_id: user.id,
      user_id: String(userId),
      name: person.name || "Convidado"
    });
    members = members.filter((member) => String(member.user_id) !== String(userId));
    knownMemberIds.delete(String(userId));
    removeVoicePeer(userId);
    renderParticipants(currentPresenceIds());
    renderVoiceStrip();
    updateChatMutedState();
    closeModal();
    toast(`${person.name || "A pessoa"} foi expulsa da sala.`, "success", "Sala");
  } catch (error) {
    roomMeta = previousMeta;
    updateChatMutedState();
    renderParticipants(currentPresenceIds());
    renderVoiceStrip();
    toast(error.message, "error", "Sala");
  }
}

async function unbanMember(userId) {
  if (!isHost || !room?.id) return;
  const person = roomMeta.banned.find((entry) => String(entry.id) === String(userId));
  const previousMeta = { banned: [...roomMeta.banned], muted: [...roomMeta.muted] };
  roomMeta.banned = metaRemove(roomMeta.banned, userId);
  try {
    await persistRoomMeta();
    sendVoice("member-unbanned", { sender_id: user.id, user_id: String(userId) });
    updateChatMutedState();
    closeModal();
    toast(`${person?.name || "A pessoa"} pode entrar de novo.`, "success", "Sala");
  } catch (error) {
    roomMeta = previousMeta;
    updateChatMutedState();
    renderParticipants(currentPresenceIds());
    renderVoiceStrip();
    toast(error.message, "error", "Sala");
  }
}

async function muteMember(userId, muted) {
  if (!isHost || !room?.id || String(userId) === String(user.id)) return;
  const person = memberFor(userId)
    || roomMeta.muted.find((entry) => String(entry.id) === String(userId))
    || roomMeta.banned.find((entry) => String(entry.id) === String(userId))
    || { user_id: userId, name: "Convidado", avatar_url: "" };
  const previousMeta = { banned: [...roomMeta.banned], muted: [...roomMeta.muted] };
  if (muted) metaAdd(roomMeta.muted, { id: userId, name: person.name, avatar_url: person.avatar_url });
  else roomMeta.muted = metaRemove(roomMeta.muted, userId);
  try {
    await persistRoomMeta();
    sendVoice("member-muted", {
      sender_id: user.id,
      user_id: String(userId),
      muted: Boolean(muted),
      name: person.name || "Convidado"
    });
    updateChatMutedState();
    closeModal();
    toast(
      muted ? `${person.name || "A pessoa"} não pode mais mandar mensagem.` : `${person.name || "A pessoa"} pode voltar a mandar mensagem.`,
      "success",
      "Sala"
    );
  } catch (error) {
    roomMeta = previousMeta;
    updateChatMutedState();
    renderParticipants(currentPresenceIds());
    renderVoiceStrip();
    toast(error.message, "error", "Sala");
  }
}

function openMemberProfile(userId) {
  if (!userId) return;
  const person = memberFor(userId) || {
    user_id: userId,
    name: roomMeta.banned.find((entry) => String(entry.id) === String(userId))?.name || "Convidado",
    avatar_url: ""
  };
  openUserProfileModal(userId, {
    member: person,
    room,
    isHost,
    isMuted: metaHas(roomMeta.muted, userId),
    isBanned: metaHas(roomMeta.banned, userId),
    onMute: muteMember,
    onKick: kickMember,
    onUnban: unbanMember
  });
}

function openPeopleModal() {
  openModal(`
    <button class="modal-close" data-close-modal type="button" aria-label="Fechar"><i class="fa-solid fa-xmark"></i></button>
    <div class="auth-head"><div class="brand-mark">w00</div><h2>Pessoas na sala</h2></div>
    <div class="auth-body">
      <div class="party-people-head"><span>Quem está aqui</span><span id="party-people-note">${members.length} na sala</span></div>
      <div class="party-people-list" id="party-participants"></div>
    </div>`, {
    className: "modal-sm party-people-modal",
    label: "Pessoas na sala",
    onMount: () => {
      renderParticipants(currentPresenceIds());
      qsa("[data-close-modal]").forEach((button) => button.addEventListener("click", closeModal));
      qs("#party-participants")?.addEventListener("click", (event) => {
        const person = event.target.closest("[data-party-profile]");
        if (person) openMemberProfile(person.dataset.partyProfile);
      });
      qs("#party-participants")?.addEventListener("keydown", (event) => {
        if (event.key !== "Enter" && event.key !== " ") return;
        const person = event.target.closest("[data-party-profile]");
        if (!person) return;
        event.preventDefault();
        openMemberProfile(person.dataset.partyProfile);
      });
    }
  });
}

function openRoomControls() {
  if (!isHost) return;
  const row = (person, action, key) => `<div class="friend-mini" data-control-profile="${escapeHTML(person.id)}" role="button" tabindex="0">
    ${avatar({ name: person.name || "Convidado", avatar_url: person.avatar_url || "" }, "sm")}
    <div class="grow"><strong>${escapeHTML(person.name || "Convidado")}</strong><span>${key === "banned" ? "expulso da sala" : "silenciado no chat"}</span></div>
    ${action}
  </div>`;
  const content = `
    <button class="modal-close" data-close-modal type="button" aria-label="Fechar"><i class="fa-solid fa-xmark"></i></button>
    <div class="auth-head"><div class="brand-mark">w00</div><h2>Gerenciar sala</h2></div>
    <div class="auth-body">
      <div class="panel-head"><h3>Expulsos</h3><span class="badge badge-soft">${roomMeta.banned.length}</span></div>
      <div class="my-friends-list">${roomMeta.banned.length
        ? roomMeta.banned.map((person) => row(person, `<button class="btn btn-sm btn-ghost" data-control-unban="${escapeHTML(person.id)}" type="button">Permitir</button>`, "banned")).join("")
        : `<p class="tiny muted">Ninguém expulso.</p>`}</div>
      <div class="panel-head" style="margin-top:16px"><h3>Silenciados</h3><span class="badge badge-soft">${roomMeta.muted.length}</span></div>
      <div class="my-friends-list">${roomMeta.muted.length
        ? roomMeta.muted.map((person) => row(person, `<button class="btn btn-sm btn-ghost" data-control-unmute="${escapeHTML(person.id)}" type="button">Permitir</button>`, "muted")).join("")
        : `<p class="tiny muted">Ninguém silenciado.</p>`}</div>
    </div>`;
  openModal(content, {
    className: "modal-sm",
    label: "Gerenciar sala",
    onMount: () => {
      qsa("[data-control-unban]").forEach((button) => {
        button.addEventListener("click", async (event) => {
          event.stopPropagation();
          await unbanMember(button.dataset.controlUnban);
          closeModal();
          openRoomControls();
        });
      });
      qsa("[data-control-unmute]").forEach((button) => {
        button.addEventListener("click", async (event) => {
          event.stopPropagation();
          await muteMember(button.dataset.controlUnmute, false);
          closeModal();
          openRoomControls();
        });
      });
      qsa("[data-control-profile]").forEach((entry) => {
        entry.addEventListener("click", (event) => {
          if (event.target.closest("button")) return;
          const person = [...roomMeta.banned, ...roomMeta.muted]
            .find((item) => String(item.id) === String(entry.dataset.controlProfile));
          closeModal();
          openUserProfileModal(entry.dataset.controlProfile, {
            member: { user_id: entry.dataset.controlProfile, name: person?.name || "Convidado", avatar_url: person?.avatar_url || "" },
            room,
            isHost,
            isMuted: metaHas(roomMeta.muted, entry.dataset.controlProfile),
            isBanned: metaHas(roomMeta.banned, entry.dataset.controlProfile),
            onMute: muteMember,
            onKick: kickMember,
            onUnban: unbanMember
          });
        });
      });
    }
  });
}

function openSwitchMovie() {
  if (!isHost || !room?.id) return;
  const currentId = String(room.movie_id || "");
  const content = `
    <button class="modal-close" data-close-modal type="button" aria-label="Fechar"><i class="fa-solid fa-xmark"></i></button>
    <div class="auth-head"><div class="brand-mark">w00</div><h2>Trocar título</h2></div>
    <div class="auth-body">
      <p class="tiny muted">Escolha filme, série ou anime. A sala continua com todo mundo dentro.</p>
      <div class="party-switch-search"><i class="fa-solid fa-magnifying-glass"></i><input id="party-switch-search" type="search" placeholder="Buscar filme, série ou anime..." autocomplete="off" aria-label="Buscar filme"></div>
      <div class="party-switch-list" id="party-switch-results"></div>
    </div>`;
  openModal(content, {
    className: "modal-party-switch",
    label: "Trocar título",
    onMount: () => {
      qsa("[data-close-modal]").forEach((button) => button.addEventListener("click", closeModal));
      const input = qs("#party-switch-search");
      const results = qs("#party-switch-results");
      if (!input || !results) return;
      const fold = (value) => String(value || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
      const paint = (query = "") => {
        const needle = fold(query.trim());
        const items = (needle
          ? SWITCH_MOVIE_LIST.filter((item) => fold(`${item.title} ${item.year || ""}`).includes(needle))
          : SWITCH_MOVIE_LIST
        ).slice(0, 40);
        results.innerHTML = items.length
          ? items.map((item) => {
              const current = String(item.id) === currentId;
              return `<button class="party-switch-item${current ? " is-current" : ""}" data-switch-movie="${escapeHTML(item.id)}" type="button"${current ? ' aria-current="true"' : ""}>
                ${item.poster ? `<img src="${escapeHTML(item.poster)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : `<span class="party-switch-poster-fallback">${escapeHTML(String(item.title || "w").slice(0, 1))}</span>`}
                <span class="party-switch-info"><strong>${escapeHTML(item.title)}</strong><span>${escapeHTML(String(item.year || ""))}${item.duration ? ` · ${Math.round(item.duration)} min` : ""}</span></span>
                ${current ? '<span class="badge badge-soft">Atual</span>' : '<i class="fa-solid fa-chevron-right"></i>'}
              </button>`;
            }).join("")
          : '<p class="tiny muted" style="padding:12px 4px">Nenhum filme encontrado.</p>';
      };
      results.addEventListener("click", async (event) => {
        const button = event.target.closest("[data-switch-movie]");
        if (!button || !room?.id) return;
        const next = byId(button.dataset.switchMovie);
        if (!next) return;
        if (String(next.id) === String(room.movie_id)) { closeModal(); return; }
        button.disabled = true;
        try {
          const updated = await updateRoomMovie(room.id, next.id, { paused: true, time: 0, at: Date.now() }, roomMeta);
          if (!updated) throw new Error("A sala não confirmou a troca.");
          closeModal();
          applyRoomRow(updated);
          toast(`Agora: ${next.title}`, "success", "Sala");
        } catch (error) {
          button.disabled = false;
          toast("Não foi possível trocar o filme.", "error", "Sala");
        }
      });
      input.addEventListener("input", () => paint(input.value));
      paint();
      input.focus();
    }
  });
}

function ensurePartyBackEntry() {
  if (history.state?.from) return;
  const roomUrl = `${location.pathname}${location.search}${location.hash}`;
  try {
    history.replaceState({ ...(history.state || {}), w00PartyPlaceholder: true }, "", "/party");
    history.pushState({ ...(history.state || {}), from: "/party" }, "", roomUrl);
  } catch {}
}

function guardPartyBack() {
  if (document.body.dataset.page !== "pkparty" || !room?.id) return false;
  const target = partyGuardUrl || `${location.pathname}${location.search}${location.hash}`;
  history.pushState({ ...(history.state || {}), w00PartyGuard: true }, "", target);
  if (!partyLeaveOpen) openLeaveRoomConfirm();
  return true;
}

function closeLeaveRoomConfirm() {
  closeModal();
}

function openLeaveRoomConfirm() {
  if (partyLeaveOpen) return;
  partyLeaveOpen = true;
  openModal(`
    <div class="party-leave-confirm">
      <h2>Sair?</h2>
      <div class="party-leave-actions">
        <button class="party-leave-btn" data-leave-cancel type="button" aria-label="Cancelar"><i class="fa-solid fa-xmark"></i></button>
        <button class="party-leave-btn confirm" data-leave-confirm type="button" aria-label="Sair da sala"><i class="fa-solid fa-check"></i></button>
      </div>
    </div>`, {
    className: "modal-party-leave",
    backdropClassName: "party-leave-backdrop",
    label: "Sair da sala",
    onMount: () => {
      qs("[data-leave-cancel]")?.addEventListener("click", closeLeaveRoomConfirm);
      qs("[data-leave-confirm]")?.addEventListener("click", () => {
        closeLeaveRoomConfirm();
        leaveCurrentRoom();
      });
    },
    onClose: () => { partyLeaveOpen = false; }
  });
}

async function leaveCurrentRoom() {
  const currentRoomId = room?.id;
  if (!currentRoomId) {
    navigate("/party", { replace: true });
    return;
  }
  if (isHost) {
    try {
      realtimeChannel?.send({ type: "broadcast", event: "room-closed", payload: { sender_id: user.id } });
    } catch {}
  }
  try {
    await leaveRoom(currentRoomId);
  } catch (error) {
    console.warn("[party] sair:", error.message);
  } finally {
    room = null;
  }
  navigate("/party", { replace: true });
}

function mountRoom({ reconnect = true } = {}) {
  ensurePartyBackEntry();
  partyGuardUrl = `${location.pathname}${location.search}${location.hash}`;
  window.__w00BeforeHistoryBack = guardPartyBack;
  bindPartyViewport();
  renderParticipants();
  renderChat();

  qs("#party-stage")?.addEventListener("pointerdown", () => {
    const input = qs("#party-chat-input");
    if (input && document.activeElement === input) input.blur();
  });

  qs("[data-party-next]")?.addEventListener("click", goToNextEpisode);
  qs("[data-party-switch]")?.addEventListener("click", openSwitchMovie);
  qs("[data-copy-room-link]")?.addEventListener("click", () => copyText(roomShareUrl(), "Link da sala copiado."));
  qs("[data-party-people]")?.addEventListener("click", openPeopleModal);
  qs("[data-room-controls]")?.addEventListener("click", openRoomControls);
  qs("#party-participants")?.addEventListener("click", (event) => {
    const person = event.target.closest("[data-party-profile]");
    if (person) openMemberProfile(person.dataset.partyProfile);
  });
  qs("#party-participants")?.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    const person = event.target.closest("[data-party-profile]");
    if (!person) return;
    event.preventDefault();
    openMemberProfile(person.dataset.partyProfile);
  });
  qs("#party-chat-log")?.addEventListener("click", (event) => {
    const person = event.target.closest("[data-profile-user]");
    if (person) openMemberProfile(person.dataset.profileUser);
  });
  qsa("[data-party-fullscreen]").forEach((button) => button.addEventListener("click", () => togglePartyTheater()));
  bindPartyFullscreenListener();

  qs("#party-chat-form")?.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (metaHas(roomMeta.muted, user.id)) {
      toast("O anfitrião silenciou você nesta sala.", "error", "Chat");
      return;
    }
    const input = qs("#party-chat-input");
    const text = input.value.trim();
    if (!text) return;
    stopTyping();
    input.value = "";
    lastTypingValue = "";
    const optimistic = {
      client_id: uuid(),
      user_id: user.id,
      body: text,
      sender_name: user.name,
      sender_avatar: user.avatar_url || "",
      created_at: new Date().toISOString()
    };
    appendChat(optimistic);
    realtimeChannel?.send({
      type: "broadcast",
      event: "chat",
      payload: { ...optimistic, room_id: room.id }
    });
    try {
      const saved = await sendMessage(room.id, text, optimistic.client_id);
      if (saved?.client_id) {
        chatRows = chatRows.map((row) => row.client_id === optimistic.client_id ? saved : row);
        renderChat();
      }
    } catch (error) {
      if (/muted/i.test(error.message || "")) {
        metaAdd(roomMeta.muted, memberFor(user.id) || selfVoiceParticipant());
        updateChatMutedState();
        toast("O anfitrião silenciou você nesta sala.", "error", "Chat");
      } else {
        toast("Mensagem não foi salva. Verifique a conexão.", "error");
      }
    }
  });

  const chatInput = qs("#party-chat-input");
  chatInput?.addEventListener("focus", () => {
    // Digitar no chat não deve abrir os controles nem escurecer o vídeo.
    clearTimeout(partyControlsTimer);
    setPartyControlsHidden(true);
    // O teclado móvel pode disparar `input` ao abrir sem o usuário digitar.
    // Guarda o valor atual para ignorar esse evento e só anunciar mudança real.
    lastTypingValue = chatInput.value;
    document.body.classList.add("party-typing");
    syncPartyViewport();
    setTimeout(syncPartyViewport, 140);
  });
  chatInput?.addEventListener("input", (event) => {
    const value = String(event.target.value || "");
    if (value === lastTypingValue) return;
    lastTypingValue = value;
    if (value.trim()) broadcastTyping(value);
    else stopTyping();
  });
  chatInput?.addEventListener("blur", () => {
    stopTyping();
    lastTypingValue = "";
    document.body.classList.remove("party-typing");
    syncPartyViewport();
    setTimeout(syncPartyViewport, 140);
  });

  if (!window.__w00PartyKeyBound) {
    window.__w00PartyKeyBound = true;
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && document.body.classList.contains("party-theater")) togglePartyTheater(false);
    });
  }

  bindExitCleanup();
  if (reconnect) connectRoomRealtime();
  setupPlayback();
}

function leaveRoomOnExit() {
  const currentRoom = room;
  if (!currentRoom?.id) return;
  stopTyping();
  leaveVoice(false);
  try {
    realtimeChannel?.send({ type: "broadcast", event: "room-closed", payload: { sender_id: user.id } });
  } catch {}
  const sb = getClient();
  if (!sb) return;
  sb.auth.getSession().then(({ data }) => {
    const token = data?.session?.access_token;
    if (!token) return;
    const base = SUPABASE_CONFIG.url.replace(/\/$/, "");
    fetch(`${base}/rest/v1/rpc/leave_room`, {
      method: "POST",
      keepalive: true,
      headers: {
        apikey: SUPABASE_CONFIG.anonKey,
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ p_room: currentRoom.id })
    }).catch(() => {});
  }).catch(() => {});
}

let exitCleanupBound = false;
function bindExitCleanup() {
  if (exitCleanupBound) return;
  exitCleanupBound = true;
  window.addEventListener("pagehide", leaveRoomOnExit);
}

function applyRoomMeta(state) {
  // O host é a fonte da verdade local. O heartbeat de 2s pode trazer uma
  // atualização atrasada e reverter um mute/ban recém-aplicado.
  if (isHost) return;
  const before = JSON.stringify(roomMeta);
  syncRoomMeta(state);
  if (metaHas(roomMeta.banned, user.id)) {
    toast("Você foi expulso desta sala.", "error", "Sala");
    leaveVoice(false);
    leaveRoom(room.id).catch(() => {});
    setTimeout(() => navigate("/party"), 700);
    return;
  }
  if (JSON.stringify(roomMeta) === before) return;
  updateChatMutedState();
  renderParticipants(currentPresenceIds());
  renderVoiceStrip();
}

function applyRoomRow(updated) {
  if (!updated || !room?.id) return false;
  room = { ...room, ...updated };
  applyRoomMeta(updated.playback_state);
  if (room.movie_id === renderedMovieId) return false;
  if (document.body.classList.contains("party-theater")) togglePartyTheater(false);
  movie = movieForRoom(room);
  renderRoom();
  mountRoom({ reconnect: false });
  return true;
}

async function refreshRoomState() {
  const roomId = room?.id;
  if (!roomId || document.body.dataset.page !== "pkparty") return false;
  try {
    const updated = await getRoom(roomId);
    if (!updated || room?.id !== roomId || document.body.dataset.page !== "pkparty") return false;
    return applyRoomRow(updated);
  } catch (error) {
    console.warn("[party] atualizar sala:", error.message);
    return false;
  }
}

function connectRoomRealtime() {
  const sb = getClient();
  if (realtimeChannel) sb.removeChannel(realtimeChannel);
  realtimeChannel = sb.channel(`w00-room:${room.id}`, {
    config: {
      broadcast: { self: false },
      presence: { key: user.id }
    }
  });

  realtimeChannel
    .on("broadcast", { event: "playback" }, ({ payload }) => applyPlayback(payload))
    .on("broadcast", { event: "media" }, ({ payload }) => {
      if (payload?.sender_id !== room.host || !payload.movie_id) return;
      updateRoomMovie(room.id, payload.movie_id).then(() => refreshRoomState()).catch(() => {});
    })
    .on("broadcast", { event: "state-request" }, ({ payload }) => {
      if (!isHost || payload?.sender_id === user.id) return;
      broadcastPlayback(true);
    })
    .on("broadcast", { event: "room-closed" }, ({ payload }) => {
      if (payload?.sender_id !== room.host) return;
      toast("O anfitrião encerrou a sala.", "info", "Sessão encerrada");
      setTimeout(() => navigate("/party"), 700);
    })
    .on("broadcast", { event: "chat" }, ({ payload }) => {
      if (payload?.room_id === room.id && payload.user_id !== user.id && payload.sender_name !== "Você") appendChat(payload);
    })
    .on("broadcast", { event: "typing" }, ({ payload }) => {
      if (payload?.room_id === room.id) markTyping(payload);
    })
    .on("broadcast", { event: "typing-stop" }, ({ payload }) => {
      if (payload?.room_id === room.id) clearTyping(payload);
    })
    .on("broadcast", { event: "voice-join" }, ({ payload }) => {
      if (!payload?.user_id || String(payload.user_id) === String(user.id)) return;
      voice.participants.set(String(payload.user_id), {
        user_id: payload.user_id,
        name: payload.name || "Convidado",
        avatar_url: payload.avatar_url || ""
      });
      if (voice.joined && String(user.id) < String(payload.user_id)) ensureVoicePeer(payload.user_id, true);
      renderVoiceStrip();
    })
    .on("broadcast", { event: "voice-offer" }, async ({ payload }) => {
      if (!voice.joined || !payload?.from || String(payload.to) !== String(user.id)) return;
      const peer = ensureVoicePeer(payload.from, false);
      if (!peer) return;
      try {
        await peer.pc.setRemoteDescription(new RTCSessionDescription(payload.sdp));
        peer.remoteSet = true;
        await flushPendingIce(peer);
        const answer = await peer.pc.createAnswer();
        await peer.pc.setLocalDescription(answer);
        sendVoice("voice-answer", {
          from: user.id,
          to: String(payload.from),
          sdp: peer.pc.localDescription
        });
      } catch (error) {
        console.warn("[party] answer:", error.message);
      }
    })
    .on("broadcast", { event: "voice-answer" }, async ({ payload }) => {
      if (!voice.joined || !payload?.from || String(payload.to) !== String(user.id)) return;
      const peer = voice.peers.get(String(payload.from));
      if (!peer) return;
      try {
        await peer.pc.setRemoteDescription(new RTCSessionDescription(payload.sdp));
        peer.remoteSet = true;
        await flushPendingIce(peer);
      } catch (error) {
        console.warn("[party] remote answer:", error.message);
      }
    })
    .on("broadcast", { event: "voice-ice" }, async ({ payload }) => {
      if (!voice.joined || !payload?.from || String(payload.to) !== String(user.id) || !payload.candidate) return;
      const fromId = String(payload.from);
      const peer = voice.peers.get(fromId);
      // O candidato pode chegar antes do offer/answer. Guarda até o
      // setRemoteDescription para não perder a rota de conexão.
      if (!peer || !peer.remoteSet) {
        const pending = voice.icePending.get(fromId) || [];
        pending.push(payload.candidate);
        voice.icePending.set(fromId, pending);
        return;
      }
      try {
        await peer.pc.addIceCandidate(new RTCIceCandidate(payload.candidate));
      } catch (error) {
        console.warn("[party] ice:", error.message);
      }
    })
    .on("broadcast", { event: "voice-leave" }, ({ payload }) => {
      if (!payload?.user_id || String(payload.user_id) === String(user.id)) return;
      removeVoicePeer(payload.user_id);
      renderVoiceStrip();
      updateSpeakingClasses();
    })
    .on("broadcast", { event: "voice-state" }, ({ payload }) => {
      if (!payload?.user_id || String(payload.user_id) === String(user.id)) return;
      const person = voice.participants.get(String(payload.user_id));
      if (person) {
        person.muted = Boolean(payload.muted);
        renderVoiceStrip();
      }
    })
    .on("broadcast", { event: "member-kicked" }, ({ payload }) => {
      if (payload?.sender_id !== room.host || !payload?.user_id) return;
      if (String(payload.user_id) === String(user.id)) {
        toast("Você foi expulso da sala pelo anfitrião.", "error", "Sala");
        leaveVoice(false);
        leaveRoom(room.id).catch(() => {});
        setTimeout(() => navigate("/party"), 700);
        return;
      }
      members = members.filter((member) => String(member.user_id) !== String(payload.user_id));
      knownMemberIds.delete(String(payload.user_id));
      removeVoicePeer(payload.user_id);
      renderParticipants(currentPresenceIds());
      renderVoiceStrip();
    })
    .on("broadcast", { event: "member-muted" }, ({ payload }) => {
      if (payload?.sender_id !== room.host || !payload?.user_id) return;
      if (payload.muted) metaAdd(roomMeta.muted, { id: payload.user_id, name: payload.name || "Convidado" });
      else roomMeta.muted = metaRemove(roomMeta.muted, payload.user_id);
      updateChatMutedState();
      if (String(payload.user_id) === String(user.id)) {
        toast(payload.muted ? "O anfitrião silenciou você." : "Você pode voltar a mandar mensagem.", payload.muted ? "info" : "success", "Chat");
      }
    })
    .on("broadcast", { event: "member-unbanned" }, ({ payload }) => {
      if (payload?.sender_id !== room.host || !payload?.user_id) return;
      roomMeta.banned = metaRemove(roomMeta.banned, payload.user_id);
      updateChatMutedState();
    })
    .on("presence", { event: "sync" }, syncPresenceMembers)
    .on("presence", { event: "join" }, (payload) => {
      announcePresenceJoin(payload);
      syncPresenceMembers();
    })
    .on("presence", { event: "leave" }, handlePresenceLeave)
    .on("postgres_changes", { event: "INSERT", schema: "public", table: "room_messages", filter: `room_id=eq.${room.id}` }, ({ new: message }) => {
      appendChat(message);
    })
    .on("postgres_changes", { event: "UPDATE", schema: "public", table: "rooms", filter: `id=eq.${room.id}` }, ({ new: updated }) => {
      if (!updated) return;
      applyRoomRow(updated);
    })
    .subscribe(async (status) => {
      if (status !== "SUBSCRIBED") return;
      try {
        await realtimeChannel.track({
          user_id: user.id,
          name: user.name,
          avatar_url: user.avatar_url || "",
          voice: voice.joined
        });
      } catch (error) {
        console.warn("[party] presença:", error.message);
      }
      if (isHost) {
        broadcastPlayback(true);
      } else {
        realtimeChannel.send({ type: "broadcast", event: "state-request", payload: { sender_id: user.id } });
        const saved = room.playback_state || {};
        if (Number.isFinite(Number(saved.time))) applyPlayback({ ...saved, sender_id: room.host });
      }
    });

  // Safety net for a missed presence leave: room_members is not in the
  // Realtime publication, so poll the authoritative membership occasionally.
  clearInterval(membersSyncTimer);
  membersSyncTimer = setInterval(syncPresenceMembers, 10000);

  if (!window.__w00PartyUnloadBound) {
    window.__w00PartyUnloadBound = true;
    window.addEventListener("beforeunload", () => {
      clearInterval(heartbeat);
      clearInterval(membersSyncTimer);
      membersSyncTimer = null;
      destroyPartyVideo();
      if (realtimeChannel) sb.removeChannel(realtimeChannel);
      realtimeChannel = null;
    }, { once: true });
  }
}

function setPartyControlsHidden(hidden) {
  const overlay = qs("#party-overlay");
  if (!overlay) return;
  overlay.classList.toggle("controls-hidden", hidden);
  overlay.classList.toggle("hide-controls", hidden);
}

function revealPartyControls() {
  const overlay = qs("#party-overlay");
  if (!overlay) return;
  setPartyControlsHidden(false);
  clearTimeout(partyControlsTimer);
  partyControlsTimer = window.setTimeout(() => setPartyControlsHidden(true), 3000);
}

function revealPartyControlsOnKey(event) {
  const target = event.target;
  if (target instanceof Element && (target.closest("input, textarea, select") || target.isContentEditable)) return;
  revealPartyControls();
}

function togglePartyControls() {
  const overlay = qs("#party-overlay");
  if (!overlay) return;
  const hidden = overlay.classList.contains("controls-hidden") || overlay.classList.contains("hide-controls");
  if (hidden) {
    revealPartyControls();
    return;
  }
  clearTimeout(partyControlsTimer);
  setPartyControlsHidden(true);
}

function isPartyControlTarget(target) {
  return !!target?.closest?.("button, a, input, select, textarea, .timeline, .player-top-bar, .player-bottom-wrapper");
}

function bindPartyOverlayAutoHide() {
  const overlay = qs("#party-overlay");
  if (overlay && !overlay.dataset.clickBound) {
    overlay.dataset.clickBound = "1";
    overlay.addEventListener("click", (event) => {
      if (isPartyControlTarget(event.target)) return;
      togglePartyControls();
    });
  }
  const stage = qs("#party-stage");
  if (!stage || stage.dataset.hideBound) return;
  stage.dataset.hideBound = "1";
  stage.addEventListener("pointermove", (event) => {
    if (event.pointerType === "touch") return;
    revealPartyControls();
  }, { passive: true });
  stage.addEventListener("mousemove", revealPartyControls, { passive: true });
  stage.addEventListener("pointerdown", (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    if (!overlay || overlay.classList.contains("controls-hidden")) return;
    if (target.closest("#party-overlay")) revealPartyControls();
  }, { passive: true });
  if (!window.__w00PartyOverlayKeyBound) {
    window.__w00PartyOverlayKeyBound = true;
    document.addEventListener("keydown", revealPartyControlsOnKey);
  }
  revealPartyControls();
}

function seekPartyToClientX(clientX) {
  const video = qs("#party-video");
  const timeline = qs("#party-timeline");
  if (!video || !timeline || !isHost || !Number.isFinite(video.duration)) return;
  const rect = timeline.getBoundingClientRect();
  const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / (rect.width || 1)));
  video.currentTime = ratio * video.duration;
  updatePartyControls();
}

function bindPartyTimeline() {
  const timeline = qs("#party-timeline");
  if (!timeline || timeline.dataset.bound) return;
  timeline.dataset.bound = "1";
  timeline.addEventListener("pointerdown", (event) => {
    if (!isHost) return;
    event.preventDefault();
    seekPartyToClientX(event.clientX);
    const move = (moveEvent) => seekPartyToClientX(moveEvent.clientX);
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      updatePartyControls();
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up, { once: true });
  });
  timeline.addEventListener("keydown", (event) => {
    if (!isHost) return;
    const video = qs("#party-video");
    if (!video || !Number.isFinite(video.duration)) return;
    if (event.key === "ArrowRight") { video.currentTime = Math.min(video.duration, video.currentTime + 5); event.preventDefault(); }
    if (event.key === "ArrowLeft") { video.currentTime = Math.max(0, video.currentTime - 5); event.preventDefault(); }
    updatePartyControls();
  });
}

function updatePartyControls() {
  const video = qs("#party-video");
  if (!video) return;
  const duration = Number.isFinite(video.duration) ? video.duration : 0;
  const time = qs("#party-time");
  if (time) time.textContent = `${formatClock(video.currentTime || 0)} / ${formatClock(duration)}`;
  const progress = qs("#party-progress");
  if (progress) progress.style.width = duration ? `${(video.currentTime / duration) * 100}%` : "0%";
  const buffered = qs("#party-buffered");
  if (buffered) {
    const end = video.buffered && video.buffered.length ? video.buffered.end(video.buffered.length - 1) : 0;
    buffered.style.width = duration ? `${(end / duration) * 100}%` : "0%";
  }
  const timeline = qs("#party-timeline");
  if (timeline) timeline.setAttribute("aria-valuenow", duration ? String(Math.round((video.currentTime / duration) * 100)) : "0");
  const playIcon = qs("[data-party-play] i");
  if (playIcon) playIcon.className = `fa-solid fa-${video.paused ? "play" : "pause"}`;
  const muteIcon = qs("[data-party-mute] i");
  if (muteIcon) muteIcon.className = `fa-solid fa-volume-${video.muted || !video.volume ? "xmark" : "high"}`;
  const volume = qs("#party-volume");
  if (volume && document.activeElement !== volume) volume.value = String(video.muted ? 0 : (video.volume || 0));
}

function setupPlayback() {
  clearInterval(heartbeat);
  heartbeat = null;
  const video = qs("#party-video");
  if (!video || !movie) return;
  const hlsSource = isHlsUrl(movie.stream);
  if (!hlsSource) video.src = movie.stream;
  video.preload = "metadata";
  video.controls = false;

  if (!isHost) {
    video.style.pointerEvents = "none";
    video.addEventListener("play", () => { if (!applyingRemote) video.pause(); });
    video.addEventListener("pause", () => { if (!applyingRemote && !remotePaused && !video.ended) safePlay(video); });
  } else {
    const send = () => { if (!applyingRemote) broadcastPlayback(); };
    video.addEventListener("play", send);
    video.addEventListener("pause", send);
    video.addEventListener("seeked", send);
    video.addEventListener("loadedmetadata", () => {
      const saved = room.playback_state || {};
      if (Number(saved.time) > 0) video.currentTime = Number(saved.time);
      if (saved.paused === false) safePlay(video);
      updatePartyControls();
    });
  }

  qs("[data-party-play]")?.addEventListener("click", () => {
    revealPartyControls();
    if (!isHost) {
      // Convidado não controla a sessão: o clique só libera o autoplay.
      primeGuestPlayback(video);
      return;
    }
    if (video.paused) safePlay(video);
    else video.pause();
  });

  bindPartyTimeline();

  qs("[data-party-back10]")?.addEventListener("click", () => {
    if (!isHost || !Number.isFinite(video.duration)) return;
    video.currentTime = Math.max(0, video.currentTime - 10);
    updatePartyControls();
  });

  qs("[data-party-forward10]")?.addEventListener("click", () => {
    if (!isHost || !Number.isFinite(video.duration)) return;
    video.currentTime = Math.min(video.duration, video.currentTime + 10);
    updatePartyControls();
  });

  qs("[data-party-mute]")?.addEventListener("click", () => {
    if (video.muted || video.volume === 0) {
      video.muted = false;
      if (video.volume === 0) video.volume = 1;
    } else {
      video.muted = true;
    }
    updatePartyControls();
  });

  qs("#party-volume")?.addEventListener("input", (event) => {
    const value = Number(event.target.value);
    video.volume = value;
    video.muted = value === 0;
    updatePartyControls();
  });

  bindPartyOverlayAutoHide();

  ["timeupdate", "play", "pause", "loadedmetadata", "volumechange", "seeked"].forEach((eventName) => {
    video.addEventListener(eventName, updatePartyControls);
  });
  updatePartyControls();

  if (hlsSource) {
    attachHls(video, movie.stream, {
      onFatal: () => toast("Não foi possível carregar o vídeo da sala.", "error")
    });
  }

  heartbeat = setInterval(() => {
    if (!isHost || !video || video.paused) return;
    broadcastPlayback();
    const state = { paused: false, time: video.currentTime, at: Date.now() };
    savePlaybackState(room.id, state, roomMeta).catch(() => {});
  }, 2000);
}

function broadcastPlayback(force = false) {
  const video = qs("#party-video");
  if (!isHost || !video || !realtimeChannel) return;
  const payload = {
    sender_id: user.id,
    paused: video.paused,
    time: video.currentTime,
    at: Date.now(),
    force
  };
  realtimeChannel.send({ type: "broadcast", event: "playback", payload });
  savePlaybackState(room.id, {
    paused: video.paused,
    time: video.currentTime,
    at: Date.now()
  }, roomMeta).catch(() => {});
}

function setGuestNoteVisible(visible) {
  const note = qs(".party-guest-note");
  if (!note || isHost) return;
  note.classList.toggle("is-hidden", !visible);
}

function applyPlayback(payload) {
  if (!payload || payload.sender_id !== room.host || isHost) return;
  const video = qs("#party-video");
  if (!video || !Number.isFinite(Number(payload.time))) return;
  const expected = Number(payload.time);
  applyingRemote = true;
  remotePaused = Boolean(payload.paused);

  // "O anfitrião controla" only matters while the host has it paused.
  setGuestNoteVisible(Boolean(payload.paused));

  if (payload.paused) {
    if (Math.abs(video.currentTime - expected) > 0.3) video.currentTime = expected;
    video.pause();
  } else {
    if (Math.abs(video.currentTime - expected) > 0.8) video.currentTime = expected;
    safePlay(video);
  }
  setTimeout(() => { applyingRemote = false; updatePartyControls(); }, 120);
}
