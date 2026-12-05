// Proxy de mídia para os players antigos do catálogo.
// A maioria dos MP4 antigos só responde em HTTP; o site roda em HTTPS e o
// browser bloqueia mixed content. Este endpoint busca o arquivo no servidor,
// respeita Range e devolve os bytes por HTTPS.
const catalog = require("../catalog.json");

const UA = "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Mobile Safari/537.36";
const MAX_CHUNK = 2 * 1024 * 1024;
const NAMED_SOURCES = {
  "a-visita": "http://awnagk.gviudclrb.com/vod/CEE8955F952F4C21B6D32944CB06DD79_media.mp4"
};
const ALLOWED = new Set(Object.values(NAMED_SOURCES));

for (const item of catalog.items || []) {
  for (const key of ["player", "stream", "video", "rave", "subtitle", "subtitles"]) {
    const value = String(item?.[key] || "").trim();
    if (/^https?:\/\//i.test(value)) ALLOWED.add(value);
  }
}

function isPrivateHost(hostname) {
  const host = String(hostname || "").toLowerCase();
  if (!host) return true;
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host === "[::1]" || host === "::1") return true;
  if (/^f[cd][0-9a-f]{2}:/i.test(host) || /^fe80:/i.test(host)) return true;
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!ipv4) return false;
  const [a, b] = ipv4.slice(1).map(Number);
  return a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

function clampRange(value) {
  const match = String(value || "").match(/bytes=(\d*)-(\d*)/i);
  if (!match) return `bytes=0-${MAX_CHUNK - 1}`;
  const start = match[1] ? Number(match[1]) : 0;
  const requestedEnd = match[2] ? Number(match[2]) : start + MAX_CHUNK - 1;
  const end = Math.min(requestedEnd, start + MAX_CHUNK - 1);
  return `bytes=${start}-${end}`;
}

module.exports = async function handler(req, res) {
  try {
    const targetUrl = String(req.query?.url || NAMED_SOURCES[String(req.query?.id || "")] || "").trim();
    if (!targetUrl || !ALLOWED.has(targetUrl)) {
      res.statusCode = 403;
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.setHeader("Cache-Control", "no-store");
      res.end(JSON.stringify({ error: "mídia não autorizada" }));
      return;
    }

    let target;
    try {
      target = new URL(targetUrl);
    } catch {
      res.statusCode = 400;
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.end(JSON.stringify({ error: "url inválida" }));
      return;
    }

    if (!/^https?:$/.test(target.protocol) || isPrivateHost(target.hostname)) {
      res.statusCode = 403;
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.setHeader("Cache-Control", "no-store");
      res.end(JSON.stringify({ error: "destino não permitido" }));
      return;
    }

    const isHead = req.method === "HEAD";
    const headers = {
      "user-agent": UA,
      "accept": "*/*",
      "accept-language": "pt-BR,pt;q=0.9,en;q=0.8",
      "referer": `${target.origin}/`
    };
    if (!isHead) headers.range = clampRange(req.headers?.range);

    const upstream = await fetch(target.href, {
      method: isHead ? "HEAD" : "GET",
      headers,
      redirect: "follow",
      cache: "no-store"
    });

    const contentType = upstream.headers.get("content-type") || "application/octet-stream";
    const contentLength = upstream.headers.get("content-length");
    const contentRange = upstream.headers.get("content-range");

    res.statusCode = isHead ? 200 : upstream.status;
    res.setHeader("Content-Type", contentType);
    res.setHeader("Accept-Ranges", "bytes");
    res.setHeader("Cache-Control", "public, max-age=3600");
    res.setHeader("Vary", "Range");
    res.setHeader("Access-Control-Allow-Origin", "*");
    if (contentLength) res.setHeader("Content-Length", contentLength);
    if (!isHead && contentRange) res.setHeader("Content-Range", contentRange);
    if (isHead) {
      try { await upstream.body?.cancel(); } catch {}
      res.end();
      return;
    }

    if (!upstream.ok) {
      const body = await upstream.text().catch(() => "");
      res.statusCode = upstream.status;
      res.end(body || `upstream HTTP ${upstream.status}`);
      return;
    }

    if (!upstream.body) {
      res.end();
      return;
    }

    const reader = upstream.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!res.write(Buffer.from(value))) {
          await new Promise((resolve) => res.once("drain", resolve));
        }
      }
      res.end();
    } catch (error) {
      try { await reader.cancel(); } catch {}
      res.destroy(error);
    }
  } catch (error) {
    res.statusCode = 502;
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    res.end(JSON.stringify({ error: "falha ao buscar mídia", detail: error.message || "erro" }));
  }
};
