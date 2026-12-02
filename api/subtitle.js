// Fetches the provider's Portuguese SRT for one episode and serves it as
// WebVTT. The catalog stores a relative /api/subtitle?show=... URL and the
// player attaches it as a <track>. Only known shows are allowed here.
const SHOWS = {
  "banana-fish": {
    host: "https://ww20.321moviesfree.com",
    slug: "2gsJ6wbTPdquUGrTqTnxP-Banana-Fish",
    episodes: 24
  }
};

const UA = "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Mobile Safari/537.36";
const CACHE_TTL = 60 * 60 * 1000;
const cache = new Map();

function fail(res, status, message) {
  res.statusCode = status;
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(message);
}

function pageProps(html) {
  const match = String(html).match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/);
  if (!match) throw new Error("__NEXT_DATA__ não encontrado");
  return JSON.parse(match[1]).props.pageProps;
}

function srtToVtt(input) {
  const source = String(input).replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").trim();
  if (/^WEBVTT\b/i.test(source)) return source.endsWith("\n") ? source : `${source}\n`;
  const blocks = source.split(/\n{2,}/);
  const cues = [];
  for (const block of blocks) {
    const lines = block.split("\n");
    const cursor = /^\d+$/.test(lines[0]?.trim() || "") ? 1 : 0;
    const timing = lines[cursor]?.trim() || "";
    if (!timing.includes("-->")) continue;
    const vttTiming = timing
      .replace(/(\d{1,2}:\d{2}:\d{2}),(\d{3})/g, "$1.$2")
      .replace(/(\d{1,2}:\d{2}),(\d{3})/g, "00:$1.$2");
    const body = lines.slice(cursor + 1)
      .map((line) => line.replace(/\{[^}]*\}/g, "").trim())
      .filter(Boolean)
      .join("\n");
    if (body) cues.push(`${vttTiming}\n${body}`);
  }
  if (!cues.length) throw new Error("SRT sem cues");
  return `WEBVTT\n\n${cues.join("\n\n")}\n`;
}

function pickSubtitle(list, lang) {
  const wanted = lang === "pt-br" ? "pt" : lang;
  return (list || []).find((entry) => {
    const abbr = String(entry.languageAbbr || "").toLowerCase();
    if (abbr === wanted) return true;
    if (wanted === "pt" && (abbr === "pt-br" || /portugu/i.test(String(entry.language || "")))) return true;
    return false;
  });
}

async function loadSubtitle(config, episode, lang) {
  const pageUrl = `${config.host}/pt/detail/drama/${encodeURIComponent(config.slug)}/${episode}`;
  const pageResponse = await fetch(pageUrl, {
    headers: { "User-Agent": UA, "Referer": `${config.host}/` },
    signal: AbortSignal.timeout(10000)
  });
  if (!pageResponse.ok) throw new Error(`página ${pageResponse.status}`);
  const page = pageProps(await pageResponse.text());
  const rows = Array.isArray(page.episodeVo) ? page.episodeVo : [];
  const current = rows.find((entry) => Number(entry.seriesNo) === Number(episode)) || rows[0] || {};
  const subtitle = pickSubtitle(current.subtitlingList, lang);
  if (!subtitle?.subtitlingUrl) throw new Error("legenda não encontrada");
  const subtitleUrl = new URL(subtitle.subtitlingUrl).href;
  const subtitleResponse = await fetch(subtitleUrl, {
    headers: { "User-Agent": UA, "Referer": `${config.host}/` },
    signal: AbortSignal.timeout(10000)
  });
  if (!subtitleResponse.ok) throw new Error(`legenda ${subtitleResponse.status}`);
  const srt = await subtitleResponse.text();
  if (/^\s*<(!doctype|html)/i.test(srt)) throw new Error("resposta não é SRT");
  return srtToVtt(srt);
}

module.exports = async function handler(req, res) {
  const show = String(req.query?.show || "").trim().toLowerCase();
  const season = Number(req.query?.season || 1);
  const episode = Number(req.query?.episode || 1);
  const lang = String(req.query?.lang || "pt").trim().toLowerCase();
  const config = SHOWS[show];
  if (!config) return fail(res, 404, "Show sem legenda.");
  if (!Number.isInteger(season) || season !== 1) return fail(res, 404, "Temporada sem legenda.");
  if (!Number.isInteger(episode) || episode < 1 || episode > config.episodes) {
    return fail(res, 404, "Episódio inválido.");
  }

  const key = `${show}:${season}:${episode}:${lang}`;
  const cached = cache.get(key);
  if (cached && Date.now() - cached.at < CACHE_TTL) {
    res.setHeader("Content-Type", "text/vtt; charset=utf-8");
    res.setHeader("Cache-Control", "public, s-maxage=86400, stale-while-revalidate=604800");
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.statusCode = 200;
    return res.end(cached.vtt);
  }

  try {
    const vtt = await loadSubtitle(config, episode, lang);
    cache.set(key, { at: Date.now(), vtt });
    res.setHeader("Content-Type", "text/vtt; charset=utf-8");
    res.setHeader("Cache-Control", "public, s-maxage=86400, stale-while-revalidate=604800");
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.statusCode = 200;
    res.end(vtt);
  } catch (error) {
    fail(res, 502, `Falha ao carregar legenda: ${error.message}`);
  }
};
