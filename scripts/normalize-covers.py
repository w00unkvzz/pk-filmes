#!/usr/bin/env python3
"""Normaliza capas do catalog.json para o CDN do TMDB.

O IMDb ID e o TMDB ID sao a chave; a imagem vem do TMDB porque o IMDb nao
oferece uma CDN publica de imagens. Qualquer item com capa fora de
image.tmdb.org ou /assets/ e resolvido por IMDb ID ou por busca de titulo.

Uso:
  python3 scripts/normalize-covers.py            # dry-run
  python3 scripts/normalize-covers.py --write    # grava catalog.json
  TMDB_API_KEY=... python3 scripts/normalize-covers.py --write
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sys
import time
import urllib.parse
import urllib.request
from collections import defaultdict
from datetime import date
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CATALOG = ROOT / "catalog.json"
TMDB_JS = ROOT / "js" / "tmdb.js"
BASE = "https://api.themoviedb.org/3"
IMAGE = "https://image.tmdb.org/t/p"
BAD_HOSTS = ("img.123pelicula.com", "img.123flmsfree.com", "img.solo-latino.com", "img.dramasfree.com")


def api_key() -> str:
    key = os.environ.get("TMDB_API_KEY", "").strip()
    if key:
        return key
    match = re.search(r'API_KEY\s*=\s*"([^"]+)"', TMDB_JS.read_text(encoding="utf-8"))
    if not match:
        raise SystemExit("TMDB_API_KEY nao encontrado em js/tmdb.js")
    return match.group(1)


def get(path: str, key: str, **params) -> dict:
    params["api_key"] = key
    params.setdefault("language", "pt-BR")
    url = f"{BASE}{path}?{urllib.parse.urlencode(params)}"
    with urllib.request.urlopen(url, timeout=30) as response:
        return json.load(response)


def image(path: str, size: str) -> str:
    if not path:
        return ""
    return f"{IMAGE}/{size}{path}"


def host(item: dict) -> str:
    url = str(item.get("capa") or item.get("poster") or "")
    if not url:
        return "(vazio)"
    if url.startswith("/assets/"):
        return "/assets/"
    return urllib.parse.urlparse(url).netloc


def base_title(item: dict) -> str:
    title = str(item.get("nome") or item.get("title") or "").strip()
    return re.split(r"\s*[-–]\s*T\d+E\d+\b", title, maxsplit=1, flags=re.I)[0].strip() or title


def find_by_imdb(imdb: str, key: str) -> tuple[str, dict] | None:
    if not imdb:
        return None
    data = get(f"/find/{urllib.parse.quote(imdb)}", key, external_source="imdb_id")
    for kind, field in (("movie", "movie_results"), ("tv", "tv_results")):
        rows = data.get(field) or []
        if rows:
            return kind, rows[0]
    episodes = data.get("tv_episode_results") or []
    if episodes:
        show_id = episodes[0].get("show_id")
        if show_id:
            return "tv", get(f"/tv/{show_id}", key)
    return None


def search_title(item: dict, key: str) -> tuple[str, dict] | None:
    is_series = str(item.get("tipo") or item.get("type") or "").lower() in ("serie", "series")
    kind = "tv" if is_series else "movie"
    title = base_title(item)
    params = {"query": title, "page": 1}
    year = item.get("ano") or item.get("year")
    if not is_series and year:
        params["year"] = year
    rows = (get(f"/search/{kind}", key, **params).get("results") or [])
    for row in rows:
        if row.get("poster_path"):
            return kind, row
    return None


def resolve(item: dict, key: str) -> tuple[str, dict] | None:
    found = find_by_imdb(str(item.get("imdb") or "").strip(), key)
    return found or search_title(item, key)


def main() -> int:
    parser = argparse.ArgumentParser(description="Normaliza capas para o CDN do TMDB.")
    parser.add_argument("--write", action="store_true", help="grava catalog.json")
    args = parser.parse_args()

    payload = json.loads(CATALOG.read_text(encoding="utf-8"))
    items = payload.get("items") if isinstance(payload, dict) else payload
    if not isinstance(items, list):
        raise SystemExit("catalog.json sem lista items")

    bad = [item for item in items if host(item) not in ("image.tmdb.org", "/assets/")]
    if not bad:
        print("Nada a fazer: todas as capas ja estao em image.tmdb.org ou /assets/.")
        return 0

    key = api_key()
    groups: dict[tuple[str, str], list[dict]] = defaultdict(list)
    for item in bad:
        is_series = str(item.get("tipo") or item.get("type") or "").lower() in ("serie", "series")
        groups[("tv" if is_series else "movie", base_title(item).lower())].append(item)

    updated = 0
    failed = 0
    for (_, _), rows in groups.items():
        sample = rows[0]
        try:
            found = resolve(sample, key)
        except Exception as error:
            print(f"ERRO {base_title(sample)}: {error}")
            failed += len(rows)
            continue
        if not found:
            print(f"SEM MATCH {base_title(sample)} ({host(sample)})")
            failed += len(rows)
            continue
        kind, match = found
        tmdb_id = match.get("id")
        if not tmdb_id:
            print(f"SEM ID {base_title(sample)}")
            failed += len(rows)
            continue
        try:
            external = get(f"/{kind}/{tmdb_id}/external_ids", key)
        except Exception:
            external = {}
        imdb = external.get("imdb_id") or str(sample.get("imdb") or "").strip()
        poster = image(match.get("poster_path"), "w500")
        backdrop = image(match.get("backdrop_path"), "w1280")
        if not poster:
            print(f"SEM POSTER {base_title(sample)} tmdb={tmdb_id}")
            failed += len(rows)
            continue
        for item in rows:
            item["imdb"] = imdb
            item["tmdb_id"] = tmdb_id
            item["capa"] = poster
            if backdrop:
                item["backdrop"] = backdrop
            updated += 1
        print(f"OK {base_title(sample)} -> tmdb={tmdb_id} imdb={imdb or '-'} ({len(rows)} itens)")
        time.sleep(0.06)

    print(f"\n{updated} itens normalizados, {failed} sem match.")
    if args.write and updated:
        if isinstance(payload, dict):
            payload["updated"] = date.today().isoformat()
        CATALOG.write_text(json.dumps(payload, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
        print("catalog.json gravado.")
    elif updated:
        print("Dry-run: use --write para gravar.")
    return 0 if not failed else 1


if __name__ == "__main__":
    sys.exit(main())
