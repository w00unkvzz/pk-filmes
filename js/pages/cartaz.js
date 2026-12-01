// Adicionados: catálogo ordenado pela data em que cada título entrou.
import { latestAdditions } from "../data.js";
import { qs, posterCard, emptyState } from "../ui.js";

const PAGE_SIZE = 48;
let visible = PAGE_SIZE;

function dateLabel(value) {
  const match = String(value || "").match(/^(\d{4})-(\d{2})-(\d{2})/);
  return match ? `${match[3]}/${match[2]}/${match[1]}` : "";
}

function gridMarkup(items) {
  return items.map((item) => posterCard(item)).join("");
}

export function renderCartaz() {
  const total = latestAdditions.length;
  visible = Math.min(PAGE_SIZE, total);
  const newest = dateLabel(latestAdditions[0]?.addedAt);
  const initial = latestAdditions.slice(0, visible);

  qs("#page-content").innerHTML = `
    <div class="cartaz-hero">
      <div class="section-kicker"><i class="fa-solid fa-clock-rotate-left"></i> Catálogo atualizado</div>
      <h1>Adicionados recentemente.</h1>
      <p>Filmes, séries e animes que entraram no w00filmes, do mais novo para o mais antigo${newest ? ` · última adição em ${newest}` : ""}.</p>
      <div class="row-between" style="gap:12px;margin-top:18px">
        <span class="result-count">${total} ${total === 1 ? "título" : "títulos"}</span>
      </div>
    </div>
    ${total
      ? `<div class="catalog-results">
          <div class="card-grid catalog-grid" id="added-grid">${gridMarkup(initial)}</div>
          <div class="load-more-wrap" id="added-more-wrap"${visible >= total ? ' hidden' : ''}>
            <button class="btn btn-ghost" id="added-more" type="button"><i class="fa-solid fa-plus"></i> Carregar mais</button>
          </div>
        </div>`
      : `<div class="catalog-results">${emptyState("fa-layer-group", "Nada adicionado ainda", "Quando um filme, série ou anime entrar no catálogo, ele aparece aqui.")}</div>`}`;

  mountCartaz(total);
}

function mountCartaz(total) {
  const grid = qs("#added-grid");
  const more = qs("#added-more");
  const wrap = qs("#added-more-wrap");
  if (!grid || !more) return;

  const paint = (items) => {
    grid.insertAdjacentHTML("beforeend", gridMarkup(items));
    visible += items.length;
    if (visible >= total && wrap) wrap.hidden = true;
  };

  more.addEventListener("click", () => {
    const next = latestAdditions.slice(visible, visible + PAGE_SIZE);
    if (!next.length) {
      if (wrap) wrap.hidden = true;
      return;
    }
    paint(next);
  });
}
