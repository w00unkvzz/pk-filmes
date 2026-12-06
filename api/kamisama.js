// Proxy MP4 para o Rave. O GitHub Releases responde com 302 para uma URL
// assinada; o player do Rave não segue esse redirect de forma confiável.
// Esta Edge Function segue o redirect no servidor e devolve o MP4 direto,
// preservando HEAD, Range e Content-Range.
export const config = { runtime: "edge" };

const RELEASE = "https://github.com/w00unkvzz/pk-filmes/releases/download/kamisama-mp4-2026/";
const UA = "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Mobile Safari/537.36";
const SIZES = {
  "6i7mpz.mp4": 88117196,
  "rqeraa.mp4": 71465199,
  "75plek.mp4": 87301811,
  "9tg3oj.mp4": 79561834
};

export default async function handler(req) {
  const url = new URL(req.url);
  const file = String(url.searchParams.get("file") || "");
  if (!/^[a-z0-9]+\.mp4$/i.test(file)) {
    return new Response("arquivo inválido", { status: 400 });
  }

  const headers = new Headers();
  headers.set("user-agent", UA);
  headers.set("accept", "*/*");
  const range = req.headers.get("range");
  if (range) headers.set("range", range);

  let upstream;
  try {
    upstream = await fetch(RELEASE + file, {
      method: req.method === "HEAD" ? "HEAD" : "GET",
      headers,
      redirect: "follow",
      cache: "no-store"
    });
  } catch (error) {
    return new Response(`falha no upstream: ${error.message || "erro"}`, { status: 502 });
  }

  const out = new Headers();
  out.set("Content-Type", "video/mp4");
  out.set("Accept-Ranges", "bytes");
  out.set("Access-Control-Allow-Origin", "*");
  out.set("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
  out.set("Access-Control-Expose-Headers", "Content-Length, Content-Range, Accept-Ranges");
  out.set("Cache-Control", "no-store");
  out.set("Vary", "Range");
  const length = upstream.headers.get("content-length") || SIZES[file];
  const contentRange = upstream.headers.get("content-range");
  if (length) out.set("Content-Length", length);
  if (contentRange) out.set("Content-Range", contentRange);

  if (req.method === "HEAD") {
    try { await upstream.body?.cancel(); } catch {}
    return new Response(null, { status: upstream.status, headers: out });
  }

  if (!upstream.ok || !upstream.body) {
    return new Response(`upstream HTTP ${upstream.status}`, { status: upstream.status || 502, headers: out });
  }

  return new Response(upstream.body, { status: upstream.status, headers: out });
}
