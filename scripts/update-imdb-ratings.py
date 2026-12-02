#!/usr/bin/env python3
"""Atualiza as notas do catálogo com o imdbRating do OMDb.

A key nunca fica no repositório: exporte OMDB_API_KEY antes de rodar.
O cache fica fora do repo, em ~/.cache/w00-omdb-cache.json, e permite
retomar uma rodada interrompida pelo limite diário do plano free.

Uso:
    OMDB_API_KEY=... python3 scripts/update-imdb-ratings.py --limit 900 --write
    OMDB_API_KEY=... python3 scripts/update-imdb-ratings.py --limit 500 --write

Sem --write o script só mostra o que mudaria.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import date
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CATALOG = ROOT / "catalog.json"
DEFAULT_CACHE = Path(tempfile.gettempdir()) / "w00-omdb-cache.json"
OMDB_URL = "https://www.omdbapi.com/"
USER_AGENT = "w00filmes-rating-refresh/1.0"


def load_json(path: Path, default):
    try:
        with path.open(encoding="utf-8") as handle:
            return json.load(handle)
    except FileNotFoundError:
        return default
    except json.JSONDecodeError as exc:
        raise SystemExit(f"JSON inválido em {path}: {exc}") from exc


def save_json(path: Path, data) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    with tmp.open("w", encoding="utf-8") as handle:
        json.dump(data, handle, ensure_ascii=False, separators=(",", ":"))
    tmp.replace(path)


def fetch_rating(api_key: str, imdb_id: str) -> dict:
    query = urllib.parse.urlencode(
        {"apikey": api_key, "i": imdb_id, "plot": "short", "r": "json"}
    )
    request = urllib.request.Request(
        f"{OMDB_URL}?{query}", headers={"User-Agent": USER_AGENT}
    )
    with urllib.request.urlopen(request, timeout=20) as response:
        payload = json.load(response)
    if payload.get("Response") == "False":
        return {"rating": None, "title": None, "error": payload.get("Error") or "erro"}
    raw = payload.get("imdbRating")
    try:
        rating = float(raw)
    except (TypeError, ValueError):
        rating = None
    return {"rating": rating, "title": payload.get("Title"), "error": None}


def main() -> int:
    parser = argparse.ArgumentParser(description="Atualiza notas IMDb do catálogo via OMDb.")
    parser.add_argument("--limit", type=int, default=900, help="máximo de IDs novos nesta rodada")
    parser.add_argument("--write", action="store_true", help="grava catalog.json")
    parser.add_argument("--cache", type=Path, default=DEFAULT_CACHE, help="arquivo de cache")
    parser.add_argument("--sleep", type=float, default=0.12, help="pausa entre requests")
    args = parser.parse_args()

    api_key = os.environ.get("OMDB_API_KEY", "").strip()
    if not api_key:
        print("Defina OMDB_API_KEY no ambiente.", file=sys.stderr)
        return 2

    raw = load_json(CATALOG, None)
    if not raw or not isinstance(raw.get("items"), list):
        print(f"Catálogo inválido: {CATALOG}", file=sys.stderr)
        return 2
    items = raw["items"]

    by_id: dict[str, list[dict]] = {}
    for item in items:
        imdb_id = str(item.get("imdb") or "").strip()
        if imdb_id:
            by_id.setdefault(imdb_id, []).append(item)

    cache = load_json(args.cache, {})
    if not isinstance(cache, dict):
        cache = {}

    ids = list(by_id)
    pending = [imdb_id for imdb_id in ids if imdb_id not in cache]
    print(
        f"IDs no catálogo: {len(ids)} | em cache: {len(ids) - len(pending)} | "
        f"pendentes: {len(pending)} | limite desta rodada: {args.limit}",
        flush=True,
    )

    checked_now = 0
    changed_items = 0
    skipped = 0
    stopped_by_limit = False

    for index, imdb_id in enumerate(pending, start=1):
        if checked_now >= args.limit:
            stopped_by_limit = True
            break
        try:
            result = fetch_rating(api_key, imdb_id)
        except urllib.error.HTTPError as exc:
            print(f"HTTP {exc.code} em {imdb_id}; parando.", flush=True)
            stopped_by_limit = True
            break
        except Exception as exc:  # noqa: BLE001 - falha de rede não deve perder o cache
            print(f"ERRO {imdb_id}: {type(exc).__name__}: {exc}", flush=True)
            skipped += 1
            continue

        cache[imdb_id] = {
            "rating": result["rating"],
            "title": result["title"],
            "error": result["error"],
            "at": date.today().isoformat(),
        }
        checked_now += 1

        rating = result["rating"]
        if rating is None:
            skipped += 1
            if result["error"]:
                print(f"[{checked_now}] {imdb_id} sem nota: {result['error']}", flush=True)
        else:
            for item in by_id[imdb_id]:
                current = item.get("nota")
                try:
                    current_value = float(current)
                except (TypeError, ValueError):
                    current_value = 0.0
                if abs(current_value - rating) >= 0.001:
                    item["nota"] = rating
                    changed_items += 1

        if checked_now % 25 == 0 or checked_now == args.limit:
            print(
                f"[{checked_now}] {imdb_id} | {result['title'] or '-'} | "
                f"{rating if rating is not None else 'N/A'} | itens alterados: {changed_items}",
                flush=True,
            )

        if checked_now % 50 == 0:
            save_json(args.cache, cache)
            if args.write:
                save_json(CATALOG, raw)

        time.sleep(args.sleep)

    cache_ids = set(cache)
    checked_total = len([imdb_id for imdb_id in ids if imdb_id in cache_ids])
    raw["ratings_source"] = "IMDb via OMDb"
    raw["ratings_checked_at"] = date.today().isoformat()
    raw["ratings_checked"] = checked_total
    raw["ratings_total"] = len(ids)

    if checked_now:
        save_json(args.cache, cache)
    if args.write:
        save_json(CATALOG, raw)

    remaining = len(ids) - checked_total
    print(
        f"Rodada: {checked_now} novos | cache: {checked_total}/{len(ids)} | "
        f"restantes: {remaining} | itens alterados: {changed_items} | "
        f"sem nota/erro: {skipped}",
        flush=True,
    )
    if stopped_by_limit and remaining:
        print("Limite da rodada atingido. Rode de novo depois para continuar do cache.", flush=True)
    if not args.write:
        print("Dry-run: nada foi gravado. Use --write para aplicar.", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
