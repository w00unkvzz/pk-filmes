// Local-first cache. Cloud-backed social data is mirrored by js/social.js.
import { CONFIG } from "./config.js";
import { DEFAULT_USER, byId, getSeriesGroup } from "./data.js";

const P = CONFIG.storagePrefix;
const bus = new EventTarget();
const listeners = new Set();

function read(key, fallback) {
  try {
    const raw = localStorage.getItem(P + key);
    if (raw === null) return structuredClone(fallback);
    return JSON.parse(raw);
  } catch {
    return structuredClone(fallback);
  }
}

function write(key, value, silent = false) {
  localStorage.setItem(P + key, JSON.stringify(value));
  if (!silent) {
    bus.dispatchEvent(new CustomEvent("change", { detail: { key, value } }));
    listeners.forEach((fn) => fn(key, value));
  }
  return value;
}

export function subscribe(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function safeParse(value) {
  try { return JSON.parse(value); } catch { return value; }
}

/* User */
export function getUser() {
  const user = read("user", { ...DEFAULT_USER, authed: false });
  return { ...DEFAULT_USER, authed: false, ...user };
}

export function saveUser(patch) {
  const next = { ...getUser(), ...patch };
  return write("user", next);
}

export function login(name, email) {
  const current = getUser();
  return saveUser({
    ...current,
    name: (name || "").trim() || "Visitante",
    email: (email || "").trim() || "",
    authed: true
  });
}

export function logout() {
  _wlSet = null;
  const watchlist = getWatchlist();
  const history = getHistory();
  write("user", { ...DEFAULT_USER, authed: false });
  write("watchlist", watchlist);
  write("history", history);
  setSocialCache([], []);
}

/* Watchlist — Set memoizado para lookup O(1) e atualização atômica */
let _wlSet = null;

function _wlSync(list) {
  if (!_wlSet) _wlSet = new Set();
  _wlSet.clear();
  for (const id of list) _wlSet.add(id);
}

export function getWatchlist() {
  const raw = read("watchlist", []);
  _wlSync(raw);
  return raw;
}

export function isInWatchlist(id) {
  getWatchlist();
  return _wlSet.has(id);
}

export function toggleWatchlist(id) {
  const raw = read("watchlist", []);
  _wlSync(raw);
  const exists = _wlSet.has(id);
  const next = exists ? raw.filter((value) => value !== id) : [id, ...raw];
  _wlSync(next);
  write("watchlist", next);
  return { added: !exists, list: next };
}

/* History / continue watching */
export function getHistory() {
  const raw = read("history", {});
  return Object.values(raw)
    .filter((item) => byId(item.id))
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

export function getHistoryEntry(id) {
  const raw = read("history", {});
  return raw[id] || null;
}

export function addHistory(item, progress = 0, duration = null, extra = {}) {
  if (!item) return null;
  const raw = read("history", {});
  const total = duration || (item.duration ? item.duration * 60 : 0);
  const previous = raw[item.id] || {};
  const entry = {
    id: item.id,
    progress: Math.max(0, Number(progress) || 0),
    duration: total || previous.duration || 0,
    updatedAt: Date.now(),
    episode: extra.episode || previous.episode || null,
    title: item.title,
    type: item.type,
    ...extra
  };
  raw[item.id] = entry;
  write("history", raw);
  const ownerId = getUser()?.id || "local-user";
  if (read("historyOwner", null) !== ownerId) write("historyOwner", ownerId, true);
  return entry;
}

export function removeHistory(id) {
  const raw = read("history", {});
  delete raw[id];
  write("history", raw);
}

export function clearHistory() {
  write("history", {});
}

export function progressPercent(entry) {
  if (!entry || !entry.duration) return 0;
  return Math.min(100, Math.round((entry.progress / entry.duration) * 100));
}

/* Watch time ledger — separado do histórico para não sumir ao remover um
 * título de "Continuar assistindo". O total é cumulativo e o ledger guarda
 * quais títulos já foram assistidos para as contagens de filmes/séries/animes.
 * A chave inclui o id do usuário para duas contas no mesmo navegador não
 * herdarem o tempo uma da outra. */
function watchStorageKey(name) {
  const user = getUser();
  return `${name}@${user?.id || "local-user"}`;
}

function removeStorage(key) {
  try { localStorage.removeItem(P + key); } catch {}
}

function hasOtherCloudLedger(currentKey) {
  const prefix = `${P}watchLedger@`;
  try {
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index);
      if (!key?.startsWith(prefix) || key === P + currentKey) continue;
      if (key.endsWith("@local-user")) continue;
      return true;
    }
  } catch {}
  return false;
}

function ensureWatchLedger() {
  const ledgerKey = watchStorageKey("watchLedger");
  const totalKey = watchStorageKey("watchTotal");
  const ownerId = getUser()?.id || "local-user";
  let existing = read(ledgerKey, null);
  let storedTotal = Number(read(totalKey, 0)) || 0;

  // Migração única do formato antigo (global) para a chave do usuário atual.
  if (!existing) {
    const legacy = read("watchLedger", null);
    const legacyTotal = Number(read("watchTotal", 0)) || 0;
    if (legacy && typeof legacy === "object") {
      existing = legacy;
      storedTotal = Math.max(storedTotal, legacyTotal);
      write(ledgerKey, existing, true);
      write(totalKey, storedTotal, true);
      removeStorage("watchLedger");
      removeStorage("watchTotal");
    }
  }

  // Visitante -> primeira conta cloud do aparelho: transfere o ledger local
  // só se ainda não houver estatística de outra conta cloud.
  if (!existing && ownerId !== "local-user" && !hasOtherCloudLedger(ledgerKey)) {
    const guest = read("watchLedger@local-user", null);
    const guestTotal = Number(read("watchTotal@local-user", 0)) || 0;
    if (guest && typeof guest === "object") {
      const sum = Object.values(guest).reduce((total, entry) => total + (Number(entry?.seconds) || 0), 0);
      existing = guest;
      storedTotal = Math.max(storedTotal, guestTotal, sum);
      write(ledgerKey, existing, true);
      write(totalKey, storedTotal, true);
      removeStorage("watchLedger@local-user");
      removeStorage("watchTotal@local-user");
    }
  }

  if (existing && typeof existing === "object") {
    const sum = Object.values(existing).reduce((total, entry) => total + (Number(entry?.seconds) || 0), 0);
    return { ledger: existing, total: Math.max(storedTotal, sum) };
  }

  // O histórico antigo não tem dono. Só migra para a conta atual se ele
  // pertence a ela ou se ainda não existe estatística de outra conta cloud
  // neste navegador. Isso evita conta B herdar o histórico da conta A.
  const historyOwner = read("historyOwner", null);
  const otherCloudLedger = hasOtherCloudLedger(ledgerKey);
  const canMigrateHistory = !historyOwner
    ? !otherCloudLedger
    : historyOwner === ownerId
      || (ownerId !== "local-user" && historyOwner === "local-user" && !otherCloudLedger);
  if (!canMigrateHistory) {
    write(ledgerKey, {}, true);
    write(totalKey, 0, true);
    return { ledger: {}, total: 0 };
  }

  const history = read("history", {});
  const ledger = {};
  let migrated = 0;
  for (const entry of Object.values(history)) {
    const seconds = Math.max(0, Number(entry?.progress) || 0);
    if (!seconds) continue;
    const item = byId(entry.id);
    if (!item) continue;
    const statsItem = item.type === "series" ? (getSeriesGroup(item)?.show || item) : item;
    const previous = ledger[statsItem.id];
    ledger[statsItem.id] = {
      id: statsItem.id,
      title: statsItem.title || entry.title || previous?.title || "",
      type: statsItem.type || entry.type || previous?.type || "movie",
      category: statsItem.category || previous?.category || "",
      genres: statsItem.genres || previous?.genres || [],
      seconds: (Number(previous?.seconds) || 0) + seconds,
      updatedAt: Math.max(Number(entry.updatedAt) || 0, Number(previous?.updatedAt) || 0) || Date.now()
    };
    migrated += seconds;
  }
  write(ledgerKey, ledger, true);
  const total = Math.max(storedTotal, migrated);
  if (total !== storedTotal) write(totalKey, total, true);
  return { ledger, total };
}

function statsFromLedger(ledger, total) {
  let movies = 0;
  let series = 0;
  let animes = 0;
  for (const entry of Object.values(ledger || {})) {
    const item = byId(entry.id);
    const category = entry.category || item?.category || "";
    const genres = Array.isArray(entry.genres) && entry.genres.length ? entry.genres : (item?.genres || []);
    // No catálogo, a prateleira "Animação" é anime. Filme animado fica em
    // "Filmes" e não deve inflar a contagem de animes.
    const isAnime = category === "Animação" || genres.some((genre) => /anime/i.test(String(genre)));
    if (isAnime) animes += 1;
    else if ((entry.type || item?.type) === "series") series += 1;
    else movies += 1;
  }
  return {
    totalSeconds: Math.max(0, Number(total) || 0),
    movies,
    series,
    animes,
    titles: movies + series + animes,
    ledger
  };
}

export function getWatchStats() {
  const { ledger, total } = ensureWatchLedger();
  return statsFromLedger(ledger, total);
}

export function addWatchTime(item, seconds) {
  const amount = Math.max(0, Number(seconds) || 0);
  if (!item?.id || amount <= 0) return getWatchStats();

  // Episódios do mesmo show compartilham uma entrada no ledger. Sem isso,
  // maratonar T1E1, T1E2 e T1E3 contava três séries/animes no perfil.
  const statsItem = item.type === "series" ? (getSeriesGroup(item)?.show || item) : item;
  const { ledger, total } = ensureWatchLedger();
  const previous = ledger[statsItem.id] || {};
  ledger[statsItem.id] = {
    id: statsItem.id,
    title: statsItem.title || previous.title || "",
    type: statsItem.type || previous.type || "movie",
    category: statsItem.category || previous.category || "",
    genres: statsItem.genres?.length ? statsItem.genres : (previous.genres || []),
    seconds: (Number(previous.seconds) || 0) + amount,
    updatedAt: Date.now()
  };
  const nextTotal = total + amount;
  write(watchStorageKey("watchLedger"), ledger, true);
  write(watchStorageKey("watchTotal"), nextTotal, true);
  const stats = statsFromLedger(ledger, nextTotal);
  bus.dispatchEvent(new CustomEvent("change", { detail: { key: "watchStats", value: stats } }));
  listeners.forEach((fn) => fn("watchStats", stats));
  return stats;
}

export function clearWatchStats() {
  write(watchStorageKey("watchLedger"), {}, true);
  write(watchStorageKey("watchTotal"), 0, true);
  const stats = getWatchStats();
  bus.dispatchEvent(new CustomEvent("change", { detail: { key: "watchStats", value: stats } }));
  listeners.forEach((fn) => fn("watchStats", stats));
  return stats;
}

/* Friends (cached from Supabase by js/social.js) */
export function getFriends() {
  return read("friends", []);
}

export function getFriendRequests() {
  return read("requests", []);
}

export function setSocialCache(friends = [], requests = []) {
  write("friends", friends, true);
  write("requests", requests, true);
  listeners.forEach((fn) => fn("social", { friends, requests }));
  return { friends, requests };
}

/* Room invites (cached from Supabase by js/social.js) */
export function getRoomInvites() {
  return read("roomInvites", []);
}

export function setRoomInvites(invites = []) {
  write("roomInvites", invites, true);
  listeners.forEach((fn) => fn("roomInvites", invites));
  return invites;
}

export function addFriend(user) {
  const friends = getFriends();
  if (friends.some((friend) => friend.id === user.id || friend.email === user.email)) {
    return { added: false, friends };
  }
  const friend = {
    id: user.id || `friend-${Date.now()}`,
    name: user.name || "Novo amigo",
    email: user.email || "",
    status: user.status || "offline",
    since: String(new Date().getFullYear())
  };
  const next = [friend, ...friends];
  write("friends", next);
  return { added: true, friend, friends: next };
}

export function acceptRequest(id) {
  const requests = getFriendRequests();
  const request = requests.find((item) => item.id === id);
  if (!request) return getFriends();
  const nextRequests = requests.filter((item) => item.id !== id);
  write("requests", nextRequests);
  const { added, friends } = addFriend(request);
  return added ? friends : friends;
}

export function rejectRequest(id) {
  const requests = getFriendRequests().filter((item) => item.id !== id);
  return write("requests", requests);
}

export function removeFriend(id) {
  return write("friends", getFriends().filter((friend) => friend.id !== id));
}

/* Settings */
export function getSettings() {
  return read("settings", { autoSkipIntro: false, reduceMotion: false, notifications: true });
}

export function saveSettings(patch) {
  return write("settings", { ...getSettings(), ...patch });
}

