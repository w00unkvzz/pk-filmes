// Optional TMDB enrichment. The catalog feed only carries title/poster/player,
// so details use TMDB for year, runtime, rating, synopsis, backdrop and cast.
// Everything degrades gracefully when the API is unavailable.

const API_KEY = "af8b0300c48e26a8b4da9bbf571515ce";
const BASE = "https://api.themoviedb.org/3";
const IMAGE = "https://image.tmdb.org/t/p";
const memory = new Map();

export function tmdbIdFromItem(item) {
  // Catálogo novo carrega o ID explícito do TMDB. O fallback antigo (números
  // no slug) continua valendo para itens legados.
  const explicit = item?.tmdbId || item?.tmdb_id || item?.tmdb;
  if (explicit) {
    const digits = String(explicit).replace(/\D/g, "");
    if (digits) return digits;
  }
  if (!item?.id) return "";
  const matches = String(item.id).match(/(?:^|-)(\d{3,})(?=-|$)/g) || [];
  const nums = matches.map((entry) => entry.replace(/^-/, "")).filter(Boolean);
  return nums.length ? nums[nums.length - 1] : "";
}

export function imageUrl(path, size = "w500") {
  if (!path) return "";
  if (/^https?:\/\//i.test(path) || String(path).startsWith("/assets/")) return path;
  return `${IMAGE}/${size}${path.startsWith("/") ? path : `/${path}`}`;
}

function atSize(url, size = "original") {
  if (!url) return "";
  return String(url).replace(/\/t\/p\/[^/]+\//, `/t/p/${size}/`);
}

function cacheKey(kind, id, season = "") {
  // v2 invalidates old trailer keys cached by previous builds. A stale key
  // that YouTube no longer allows to be embedded looked like a broken player.
  return `w00.tmdb.v2.${kind}.${id}${season ? `.s${season}` : ""}`;
}

function readCache(key) {
  if (memory.has(key)) return memory.get(key);
  try {
    const raw = sessionStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    memory.set(key, parsed);
    return parsed;
  } catch {
    return null;
  }
}

function writeCache(key, value) {
  memory.set(key, value);
  try { sessionStorage.setItem(key, JSON.stringify(value)); } catch { /* quota */ }
}

async function request(path) {
  const response = await fetch(`${BASE}${path}`, { signal: AbortSignal.timeout(12000) });
  if (!response.ok) throw new Error(`TMDB ${response.status}`);
  return response.json();
}

export async function getTitleDetails(item) {
  const id = tmdbIdFromItem(item);
  if (!id) return null;
  const preferred = item?.type === "series" ? "tv" : "movie";
  const fallbacks = preferred === "tv" ? ["movie"] : ["tv"];
  for (const kind of [preferred, ...fallbacks]) {
    const key = cacheKey(kind, id);
    const cached = readCache(key);
    if (cached) return { ...cached, _kind: kind };
    try {
      const data = await request(`/${kind}/${id}?api_key=${API_KEY}&language=pt-BR&append_to_response=credits`);
      if (data && (data.id || data.title || data.name)) {
        writeCache(key, data);
        return { ...data, _kind: kind };
      }
    } catch {
      // try the other media type
    }
  }
  return null;
}

export async function getLogo(item, kind = "") {
  const id = tmdbIdFromItem(item);
  if (!id) return "";
  const preferred = kind || (item?.type === "series" ? "tv" : "movie");
  const kinds = preferred === "tv" ? ["tv", "movie"] : ["movie", "tv"];
  const key = cacheKey(`logo.${preferred}`, id);
  const cached = readCache(key);
  if (cached !== null) return cached || "";
  for (const type of kinds) {
    try {
      const data = await request(`/${type}/${id}/images?api_key=${API_KEY}&include_image_language=pt,en,null`);
      const logos = Array.isArray(data?.logos) ? data.logos : [];
      const logo = logos.find((entry) => entry.iso_639_1 === "pt")
        || logos.find((entry) => entry.iso_639_1 === "en")
        || logos[0];
      if (logo?.file_path) {
        const url = imageUrl(logo.file_path, "w780");
        writeCache(key, url);
        return url;
      }
    } catch {
      // tenta o outro tipo
    }
  }
  writeCache(key, "");
  return "";
}

export async function getTrailer(item) {
  const id = tmdbIdFromItem(item);
  if (!id) return null;
  const preferred = item?.type === "series" ? "tv" : "movie";
  const kinds = preferred === "tv" ? ["tv", "movie"] : ["movie", "tv"];
  const key = cacheKey("trailer", id);
  const cached = readCache(key);
  if (cached) return cached;
  for (const kind of kinds) {
    for (const language of ["pt-BR", "en-US"]) {
      try {
        const data = await request(`/${kind}/${id}/videos?api_key=${API_KEY}&language=${language}`);
        const videos = Array.isArray(data?.results) ? data.results : [];
        const trailer = videos.find((video) => video.site === "YouTube" && video.type === "Trailer")
          || videos.find((video) => video.site === "YouTube" && /teaser|clip/i.test(video.type))
          || videos.find((video) => video.site === "YouTube");
        if (trailer?.key) {
          const result = { key: trailer.key, name: trailer.name || "Trailer", site: trailer.site };
          writeCache(key, result);
          return result;
        }
      } catch {
        // tenta o próximo idioma/tipo
      }
    }
  }
  return null;
}

export async function getSeasonDetails(tvId, seasonNumber) {
  if (!tvId || seasonNumber == null) return null;
  const key = cacheKey("tv", tvId, seasonNumber);
  const cached = readCache(key);
  if (cached) return cached;
  try {
    const data = await request(`/tv/${tvId}/season/${seasonNumber}?api_key=${API_KEY}&language=pt-BR`);
    writeCache(key, data);
    return data;
  } catch {
    return null;
  }
}

// Alguns provedores dividem a temporada 1 do TMDB em "T1/T2" no catálogo.
// Se a temporada do catálogo não existir no TMDB, renumera a temporada 1 pelo
// deslocamento de episódios. Assim os stills continuam únicos por episódio.
export async function getSeasonDetailsWithOffset(tvId, seasonNumber, offset = 0) {
  const direct = await getSeasonDetails(tvId, seasonNumber);
  if (direct || !offset) return direct;
  const base = await getSeasonDetails(tvId, 1);
  if (!base) return null;
  return {
    ...base,
    episodes: (base.episodes || []).map((episode) => ({
      ...episode,
      episode_number: Number(episode.episode_number) - offset
    }))
  };
}

export function yearOf(data, fallbackItem) {
  const date = data?.release_date || data?.first_air_date || "";
  const year = Number(String(date).slice(0, 4));
  return year || fallbackItem?.year || null;
}

export function runtimeOf(data, fallbackItem) {
  if (Number(data?.runtime) > 0) return Number(data.runtime);
  if (Array.isArray(data?.episode_run_time) && data.episode_run_time.length) return Number(data.episode_run_time[0]) || 0;
  if (Number(data?.last_episode_to_air?.runtime) > 0) return Number(data.last_episode_to_air.runtime);
  return Number(fallbackItem?.duration) || 0;
}

export function genresOf(data, fallbackItem) {
  const names = (data?.genres || []).map((genre) => genre.name).filter(Boolean);
  return names.length ? names : (fallbackItem?.genres || []);
}

export function ratingOf(data, fallbackItem) {
  // O catálogo é enriquecido com a nota real do IMDb; TMDB fica só como
  // fallback para títulos que ainda não têm correspondência no dataset.
  const fallback = Number(fallbackItem?.rating) || 0;
  if (fallback > 0) return fallback;
  const value = Number(data?.vote_average);
  return value > 0 ? Math.round(value * 10) / 10 : 0;
}

export function synopsisOf(data, fallbackItem) {
  const text = String(data?.overview || "").trim();
  if (text) return text;
  const fallback = String(fallbackItem?.synopsis || "").trim();
  return fallback && fallback !== "Sinopse em preparação." ? fallback : "";
}

export function backdropOf(data, fallbackItem) {
  // Backdrops em `original` chegam a 4K e faziam a capa dos detalhes demorar
  // 2–3s no celular. w1280 é o maior tamanho que a hero realmente usa.
  if (data?.backdrop_path) return imageUrl(data.backdrop_path, "w1280");
  if (data?.poster_path) return imageUrl(data.poster_path, "w780");
  return atSize(
    fallbackItem?.backdrop || fallbackItem?.poster || "",
    fallbackItem?.backdrop ? "w1280" : "w780"
  );
}

export function castOf(data) {
  return (data?.credits?.cast || []).slice(0, 14).map((person) => ({
    id: person.id,
    name: person.name,
    character: person.character || person.roles?.[0]?.character || "",
    photo: person.profile_path ? imageUrl(person.profile_path, "w185") : ""
  }));
}
