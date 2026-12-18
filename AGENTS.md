# Regras do projeto

## Notas do catálogo

- `nota` é sempre a nota real do IMDb (`imdbRating`). Nunca usar `vote_average` do TMDB, nota do site de origem ou estimativa.
- Fonte: IMDb ID `tt...` do item + `title.ratings.tsv.gz` oficial do IMDb ou OMDb.
- TMDB serve para pôster, backdrop, sinopse, duração, gêneros e IDs; não para nota.
- Sem IMDb ou sem votos: não inventar nota; deixar `nota` ausente ou `0`.
- Antes de publicar, conferir `catalog.json` contra o dataset do IMDb e atualizar `ratings_checked_at`, `ratings_checked` e `ratings_total`.
- Alterou `catalog.json`? Subir o build `w00-vN`, o `CATALOG_CACHE` e o `CACHE_KEY` do `js/data.js`.
