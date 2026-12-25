// Vercel serverless proxy: resolves a fresh Cuevana HLS URL per request.
// Cuevana signs its .m3u8 URLs for ~7 days; fetching the detail page on demand
// gives us a valid token without hardcoding an expiring link in catalog.json.
const SHOWS = {
  "parede-de-gelo": {
    1: "wdFYzTWzfnuuW009ByWGC-The-Ramparts-of-Ice",
    2: "Bmq3LGmYHqCZ8ClNMGd17-The-Ramparts-of-Ice-Season-2"
  }
};

// Same idea for series hosted on 123flmsfree. Each season has its own slug and
// every episode page carries a freshly signed mediaInfoList.
const SHOWS_123 = {
  "mashle": {
    1: "PUqcWB8crZEPWHSy5fcuN-Mashle-Magic-and-Muscles",
    2: "LrykOW7oA7nZ6HupYzMbS-Mashle-Magic-and-Muscles-Season-2"
  },
  "tokyo-ghoul": {
    1: "dar6nORSM7rDtwcSOUeSq-Tokyo-Ghoulzz-Season-1",
    2: "zTz3MoE9Ki9gzwBuoxt6n-Tokyo-Ghoul-Root-A-Season-2",
    3: "T23Uy26UE6ooHwU94HrSo-Tokyo-Ghoul-Season-3",
    4: "KmV1PE08kCdnp4zV5WXGS-Tokyo-Ghoul-Season-4"
  },
  "re-zero": {
    1: "5ZIPVy4ee52KntdwB2zzP-Re-Zero-Starting-Life-in-Another-World-Season-1",
    2: "Cf5bdkIyL3uNBc1S08t5N-Re-Zero-Starting-Life-in-Another-World-Season-2",
    3: "34NGFGFwI1QlkcZ1uKuMF-Re-Zero---Starting-Life-in-Another-World-Season-3",
    4: "NOnkn3d0cMj65VpKzQ8O3-ReZERO--Starting-Life-in-Another-World--Season-4"
  }
};

// Portuguese-dubbed catalog hosted by Solo Latino. The detail page has the
// same __NEXT_DATA__/mediaInfoList shape as the 123 providers.
const SHOWS_SOLO = {
  "kakegurui": {
    1: "2MRj0OBkKFa8qxL6hoHss-Kakegurui",
    2: "nT6iffVTTu1rbp6p63v09-Kakegurui-%C3%97%C3%97",
    3: "M5WQktJ6cHDp4Qq2tLp2T-Kakegurui-Twin"
  },
  "kamisama-hajimemashita": {
    1: "h5U5N3hWZJn7uSLhtZhZF-Kamisama-Kiss-Season-1",
    2: "fCdiQiUbiQ8uhOW9Dcil1-Kamisama-Kiss-Season-2"
  },
  "cyberpunk-edgerunners": {
    1: "uz3w95M25qjEPFjwLINT5-Cyberpunk-Edgerunners",
    2: "AdwGi7kRPTmnbib8GW9ps-Cyberpunk-Edgerunners-Season-2"
  },
  "mushoku-tensei": {
    1: "AuCMkZ1pTBMPfdSm3aFzK-Mushoku-Tensei-Jobless-Reincarnation-Season-1-Part",
    2: "lZfmlPHuNgV35ujUKwKmc-Mushoku-Tensei-Jobless-Reincarnation-Season-1-Part",
    3: "PHMNZXJIgChfewfnDWtWQ-Mushoku-Tensei-Jobless-Reincarnation-Season-2",
    4: "eKCTLEtHhIHRuiUyP51qq-Mushoku-Tensei-Jobless-Reincarnation-Season-2---Pa",
    5: "zeAjUeWZnYgWAi0Vu2wj3-Mushoku-Tensei-Jobless-Reincarnation-Season-3"
  }
};

// Playspelis also signs its HLS URLs for a few days. The detail page is
// server-rendered with a fresh mediaInfoList, same shape as 123/Solo.
const SHOWS_PLAYS = {
  "o-verao-em-que-hikaru-morreu": {
    1: "tDsGT5eIX4msChIuGnIAE-The-Summer-Hikaru-Died"
  },
  "given": {
    1: "8UlMybPDoM6whpJ7aOtGs-Given"
  }
};

// 321moviesfree serves the same server-rendered player as 123pelicula,
// with its own host and signed HLS URLs.
const SHOWS_321 = {
  "banana-fish": {
    1: "2gsJ6wbTPdquUGrTqTnxP-Banana-Fish"
  }
};

// 123pelicula uses its own delivery host, but the same server-rendered player.
const SHOWS_PELICULA = {
  "one-piece": {
    1: "hKQr7WDgMEBe4uEbU3CNU-One-Piece"
  },
  "tokyo-revengers": {
    1: "GwV9ANLggA1A2pX6jW6qd-Tokyo-Revengers",
    2: "ltlKYA6EFuXJsKVGJfiUL-Tokyo-Revengers-Christmas-Showdown",
    3: "q76GTesxqqGZ2TxbYfrHs-Tokyo-Revengers-3",
    4: "AcM5BXTMhLdhqA3aPV7Kd-Tokyo-Revengers-War-of-the-Three-Titan-Arc"
  },
  "attack-on-titan": {
    1: "dBKavOrgaDFmwENv8XcDc-Attack-on-Titan-Season-1",
    2: "h5HxJzTlpXyX9gzyeOtyV-Attack-on-Titan-Season-2",
    3: "g11qVIYvMhVF31tXiGiXV-Attack-on-Titan-Season-3",
    4: "100CHtwY6JRJgwLd7FAgE-Attack-on-Titan-Final-Season---The-Final-Chapters",
    5: "bilIGpodzCg6JwIZqaSqR-Attack-on-Titan-The-Fina-Season-Part2",
    6: "Hxd7CyXKajEfKcaTRqfX3-Attack-on-Titan-The-Final-Season-Part-3"
  }
};

// 123flmsfree also signs its HLS URLs. The detail page is server-rendered with
// a fresh `mediaUrl`, so resolve it on demand instead of storing a token that
// dies in a few days.
const MOVIES = {
  "tres-horas-para-viver": {
    pages: [
      "https://latino.solo-latino.com/pt/detail/movie/zwJPUMNsVreHJxP0FehTY-Runner"
    ],
    prefer: "GROOT_SD",
    referer: "https://latino.solo-latino.com/"
  },
  "flow": {
    pages: [
      "https://latino.solo-latino.com/pt/detail/movie/6Dp631HKHbVuYeOf3Y37h-Flow"
    ],
    prefer: "GROOT_SD",
    referer: "https://latino.solo-latino.com/"
  },
  "given-3-to-the-sea": {
    pages: [
      "https://video.playspelis.com/pt/detail/movie/6Mo4vEgWYl6M0sSC4RqmU-Given-3-To-the-Sea"
    ],
    prefer: "GROOT_SD",
    referer: "https://video.playspelis.com/"
  },
  "o-dia-depois-de-amanha": {
    pages: [
      "https://video.playspelis.com/pt/detail/movie/Sg40WBBxMG7UqTAkbScky-The-Day-After-Tomorrow"
    ],
    prefer: "GROOT_SD",
    referer: "https://video.playspelis.com/"
  },
  "o-estranho-mundo-de-jack": {
    pages: [
      "https://ww20.321moviesfree.com/pt/detail/movie/F2cyd8VnOqgrBADxpLUQ4-The-Nightmare-Before-Christmas"
    ],
    prefer: "GROOT_LD",
    referer: "https://ww20.321moviesfree.com/"
  },
  "a-visita-298312": {
    pages: [
      "https://peliculaplay.com/pt/detail/movie/NZg19svp438mheWvRbPpm-The-Visit"
    ],
    prefer: "GROOT_SD",
    referer: "https://peliculaplay.com/"
  },
  "one-piece-omatsuri-danshaku-to-himitsu-no-shima-44729": {
    pages: [
      "https://ver.123pelicula.com/pt/detail/movie/THE8AHO4Jzt0Tbaomc9JO-One-piece-Omatsuri-danshaku-to-himitsu-no-shima"
    ],
    prefer: "GROOT_SD",
    referer: "https://ver.123pelicula.com/"
  },
  "outra-mamae": {
    pages: [
      "https://ww1.123flmsfree.com/pt/detail/movie/ScFNBtkLXycDEjkgykG6f-Other-Mommy/0",
      "https://www.123flmsfree.com/pt/detail/movie/ScFNBtkLXycDEjkgykG6f-Other-Mommy/0"
    ],
    // GROOT_SD is the 720P variant on this provider; LD/FD are 540P/360P.
    prefer: "GROOT_SD"
  },
  "bird-box": {
    pages: [
      "https://video.playspelis.com/pt/detail/movie/zyTu0lMjaqZ1H3TAXH73a-Bird-Box"
    ],
    prefer: "GROOT_SD",
    referer: "https://video.playspelis.com/"
  },
  // DramasFree também assina o HLS por alguns dias. O parser abaixo lê
  // `mediaInfoList` da página e devolve a variante 720P renovada.
  "dinheiro-suspeito": {
    pages: [
      "https://www3.dramasfree.com/pt/detail/movie/2HzMCPfkCM1RIGhRKBIXH-The-Rip"
    ],
    prefer: "GROOT_SD",
    referer: "https://www3.dramasfree.com/"
  },
  "dia-ruim": {
    pages: [
      "https://ww1.123flmsfree.com/pt/detail/movie/1ooG3VkpB19yFNmGzbJm4-Bad-Day"
    ],
    prefer: "GROOT_SD",
    referer: "https://ww1.123flmsfree.com/"
  }
};

const PAGE_BASE = "https://es.cuevana4br.com/pt/detail/drama";
const UA = "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Mobile Safari/537.36";
const CACHE_TTL = 10 * 60 * 1000;
const cache = new Map();

function parseEpisode(file) {
  const match = String(file || "").match(/(\d+)(?:\.m3u8)?$/i);
  return match ? Number(match[1]) : 0;
}

async function resolveStream({ show, season, episode }) {
  const params = SHOWS[show];
  if (!params) throw Object.assign(new Error("show desconhecido"), { status: 404 });
  const websiteParam = params[Number(season)];
  if (!websiteParam) throw Object.assign(new Error("temporada não encontrada"), { status: 404 });
  if (!episode) throw Object.assign(new Error("episódio inválido"), { status: 400 });

  const key = `${show}:${season}:${episode}`;
  const hit = cache.get(key);
  if (hit && hit.expires > Date.now()) return hit.url;

  const pageUrl = `${PAGE_BASE}/${websiteParam}/${episode}`;
  const response = await fetch(pageUrl, {
    headers: {
      "user-agent": UA,
      accept: "text/html,application/xhtml+xml",
      referer: "https://es.cuevana4br.com/"
    },
    redirect: "follow"
  });
  if (!response.ok) throw Object.assign(new Error(`cuevana HTTP ${response.status}`), { status: 502 });

  const html = await response.text();
  const match = html.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/);
  if (!match) throw Object.assign(new Error("__NEXT_DATA__ ausente"), { status: 502 });

  let data;
  try { data = JSON.parse(match[1]); } catch {
    throw Object.assign(new Error("JSON inválido"), { status: 502 });
  }
  const page = data?.props?.pageProps;
  if (!page) throw Object.assign(new Error("pageProps ausente"), { status: 502 });
  if (page.currentEpisodeNumber != null && String(page.currentEpisodeNumber) !== String(episode)) {
    throw Object.assign(new Error("episódio divergente"), { status: 404 });
  }

  const media = Array.isArray(page.mediaInfoList)
    ? page.mediaInfoList.find((entry) => entry?.currentDefinition === "GROOT_SD") || page.mediaInfoList[0]
    : null;
  if (!media?.mediaUrl) throw Object.assign(new Error("stream indisponível"), { status: 404 });

  cache.set(key, { url: media.mediaUrl, expires: Date.now() + CACHE_TTL });
  return media.mediaUrl;
}

function decodeMediaUrl(value) {
  return String(value || "")
    .replace(/\\u0026/gi, "&")
    .replace(/\\\//g, "/")
    .replace(/&amp;/gi, "&");
}

function hlsExpiry(url) {
  const match = String(url || "").match(/[?&]hdnts=[^#]*?exp=(\d+)/i);
  return match ? Number(match[1]) * 1000 : 0;
}

function pick123Stream(html, prefer) {
  const entries = [];
  const re = /"currentDefinition"\s*:\s*"([^"]+)"\s*,\s*"mediaUrl"\s*:\s*"([^"]+)"/g;
  let match;
  while ((match = re.exec(html))) {
    entries.push({ definition: match[1], url: decodeMediaUrl(match[2]) });
  }
  if (entries.length) {
    const chosen = entries.find((entry) => entry.definition === prefer) || entries[0];
    return chosen.url;
  }
  const fallback = html.match(/https?:\/\/[^"'\\\s]+\.m3u8[^"'\\\s]*/);
  return fallback ? decodeMediaUrl(fallback[0]) : "";
}

function parse123PageProps(html) {
  const match = html.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/);
  if (!match) return null;
  try {
    return JSON.parse(match[1])?.props?.pageProps || null;
  } catch {
    return null;
  }
}

async function resolve123Show({ show, season, episode }) {
  const params = SHOWS_123[show];
  if (!params) throw Object.assign(new Error("show desconhecido"), { status: 404 });
  const websiteParam = params[Number(season)];
  if (!websiteParam) throw Object.assign(new Error("temporada não encontrada"), { status: 404 });
  if (!episode) throw Object.assign(new Error("episódio inválido"), { status: 400 });

  const key = `123show:${show}:${season}:${episode}`;
  const hit = cache.get(key);
  if (hit && hit.expires > Date.now()) return hit.url;

  let lastStatus = 0;
  for (const host of ["https://ww1.123flmsfree.com", "https://www.123flmsfree.com"]) {
    const pageUrl = `${host}/pt/detail/drama/${websiteParam}/${episode}?t=${Date.now()}`;
    let response;
    try {
      response = await fetch(pageUrl, {
        headers: {
          "user-agent": UA,
          accept: "text/html,application/xhtml+xml",
          "accept-language": "pt-BR,pt;q=0.9,en;q=0.8",
          referer: "https://ww1.123flmsfree.com/",
          "cache-control": "no-cache",
          pragma: "no-cache"
        },
        redirect: "follow",
        cache: "no-store"
      });
    } catch {
      continue;
    }
    lastStatus = response.status;
    if (!response.ok) continue;
    const html = await response.text();
    const page = parse123PageProps(html);
    if (!page) continue;
    if (page.currentEpisodeNumber != null && String(page.currentEpisodeNumber) !== String(episode)) continue;
    if (page.currentSeason?.seriesNo != null && String(page.currentSeason.seriesNo) !== String(season)) continue;
    const url = pick123Stream(html, "GROOT_SD");
    if (!url) continue;
    const expiresAt = hlsExpiry(url);
    if (expiresAt && expiresAt < Date.now() + 60000) continue;
    const ttl = expiresAt ? Math.min(CACHE_TTL, expiresAt - Date.now() - 60000) : CACHE_TTL;
    cache.set(key, { url, expires: Date.now() + Math.max(60000, ttl) });
    return url;
  }

  throw Object.assign(new Error(`123flmsfree HTTP ${lastStatus || "sem resposta"}`), { status: 502 });
}

async function resolveHostedShow({ show, season, episode, params, hosts, referer, keyPrefix }) {
  const seasons = params[show];
  if (!seasons) throw Object.assign(new Error("show desconhecido"), { status: 404 });
  const websiteParam = seasons[Number(season)];
  if (!websiteParam) throw Object.assign(new Error("temporada não encontrada"), { status: 404 });
  if (!episode) throw Object.assign(new Error("episódio inválido"), { status: 400 });

  const key = `${keyPrefix}:${show}:${season}:${episode}`;
  const hit = cache.get(key);
  if (hit && hit.expires > Date.now()) return hit.url;

  let lastStatus = 0;
  for (const host of hosts) {
    const pageUrl = `${host}/pt/detail/drama/${websiteParam}/${episode}?t=${Date.now()}`;
    let response;
    try {
      response = await fetch(pageUrl, {
        headers: {
          "user-agent": UA,
          accept: "text/html,application/xhtml+xml",
          "accept-language": "pt-BR,pt;q=0.9,en;q=0.8",
          referer,
          "cache-control": "no-cache",
          pragma: "no-cache"
        },
        redirect: "follow",
        cache: "no-store"
      });
    } catch {
      continue;
    }
    lastStatus = response.status;
    if (!response.ok) continue;
    const html = await response.text();
    const page = parse123PageProps(html);
    if (!page) continue;
    if (page.currentEpisodeNumber != null && String(page.currentEpisodeNumber) !== String(episode)) continue;
    if (page.currentSeason?.seriesNo != null && String(page.currentSeason.seriesNo) !== String(season)) continue;
    const url = pick123Stream(html, "GROOT_SD");
    if (!url) continue;
    const expiresAt = hlsExpiry(url);
    if (expiresAt && expiresAt < Date.now() + 60000) continue;
    const ttl = expiresAt ? Math.min(CACHE_TTL, expiresAt - Date.now() - 60000) : CACHE_TTL;
    cache.set(key, { url, expires: Date.now() + Math.max(60000, ttl) });
    return url;
  }

  throw Object.assign(new Error(`${keyPrefix} HTTP ${lastStatus || "sem resposta"}`), { status: 502 });
}

async function resolve123Movie({ movie }) {
  const params = MOVIES[movie];
  if (!params) throw Object.assign(new Error("filme desconhecido"), { status: 404 });

  const key = `123:${movie}`;
  const hit = cache.get(key);
  if (hit && hit.expires > Date.now()) return hit.url;

  let lastStatus = 0;
  for (const page of params.pages) {
    const pageUrl = `${page}${page.includes("?") ? "&" : "?"}t=${Date.now()}`;
    let response;
    try {
      response = await fetch(pageUrl, {
        headers: {
          "user-agent": UA,
          accept: "text/html,application/xhtml+xml",
          "accept-language": "pt-BR,pt;q=0.9,en;q=0.8",
          referer: params.referer || "https://ww1.123flmsfree.com/",
          "cache-control": "no-cache",
          pragma: "no-cache"
        },
        redirect: "follow",
        cache: "no-store"
      });
    } catch {
      continue;
    }
    lastStatus = response.status;
    if (!response.ok) continue;
    const html = await response.text();
    const url = pick123Stream(html, params.prefer);
    if (!url) continue;
    const expiresAt = hlsExpiry(url);
    if (expiresAt && expiresAt < Date.now() + 60000) continue;
    const ttl = expiresAt ? Math.min(CACHE_TTL, expiresAt - Date.now() - 60000) : CACHE_TTL;
    cache.set(key, { url, expires: Date.now() + Math.max(60000, ttl) });
    return url;
  }

  throw Object.assign(new Error(`123flmsfree HTTP ${lastStatus || "sem resposta"}`), { status: 502 });
}

module.exports = async function handler(req, res) {
  try {
    const movie = String(req.query?.movie || "").toLowerCase();
    const show = String(req.query?.show || "").toLowerCase();
    const season = Number(req.query?.season || 0);
    const episode = parseEpisode(req.query?.file || req.query?.ep || req.query?.episode);
    const url = movie
      ? await resolve123Movie({ movie })
      : SHOWS_123[show]
        ? await resolve123Show({ show, season, episode })
        : SHOWS_SOLO[show]
          ? await resolveHostedShow({
              show, season, episode,
              params: SHOWS_SOLO,
              hosts: ["https://latino.solo-latino.com"],
              referer: "https://latino.solo-latino.com/",
              keyPrefix: "solo"
            })
          : SHOWS_PLAYS[show]
            ? await resolveHostedShow({
                show, season, episode,
                params: SHOWS_PLAYS,
                hosts: ["https://video.playspelis.com"],
                referer: "https://video.playspelis.com/",
                keyPrefix: "plays"
              })
          : SHOWS_321[show]
            ? await resolveHostedShow({
                show, season, episode,
                params: SHOWS_321,
                hosts: ["https://ww20.321moviesfree.com"],
                referer: "https://ww20.321moviesfree.com/",
                keyPrefix: "321"
              })
          : SHOWS_PELICULA[show]
            ? await resolveHostedShow({
                show, season, episode,
                params: SHOWS_PELICULA,
                hosts: ["https://ver.123pelicula.com"],
                referer: "https://ver.123pelicula.com/",
                keyPrefix: "pelicula"
              })
            : await resolveStream({ show, season, episode });
    res.statusCode = 302;
    res.setHeader("Location", url);
    res.setHeader("Cache-Control", "no-store, max-age=0");
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.end();
  } catch (error) {
    const status = error.status || 502;
    res.statusCode = status;
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    res.end(JSON.stringify({ error: error.message || "stream indisponível" }));
  }
};
