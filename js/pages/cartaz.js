// Adicionados: do lote da Parede de Gelo até a adição mais recente.
import { recentAdditions } from "../data.js";
import { qs, posterCard, emptyState } from "../ui.js";

const PAGE_SIZE = 48;
let visible = PAGE_SIZE;

function addedDate(value) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat("pt-BR", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    timeZone: "UTC"
  }).format(date);
}

function gridMarkup(items) {
  return items.map((item) => posterCard(item, {
    added: addedDate(item.addedAt),
    eager: true
  })).join("");
}

export function renderCartaz() {
  const total = recentAdditions.length;
  visible = Math.min(PAGE_SIZE, total);
  const initial = recentAdditions.slice(0, visible);

  qs("#page-content").innerHTML = `
    <div class="cartaz-hero">
      <h1>Adicionados recentemente.</h1>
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
    const next = recentAdditions.slice(visible, visible + PAGE_SIZE);
    if (!next.length) {
      if (wrap) wrap.hidden = true;
      return;
    }
    paint(next);
  });
}
