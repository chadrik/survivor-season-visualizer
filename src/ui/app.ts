/*
 * The dashboard page: season cards, cross-season links in the left gutter,
 * the season index, the player card rail, hover popovers and settings.
 */
import type { Appearance, Dataset, Season } from '../model.ts';
import { ORDERS, type Order } from '../layout.ts';
import { renderSeason } from '../render.ts';
import { backstorySeasons, buildIndex } from '../season.ts';
import { esc, wikiUrl } from '../format.ts';
import { LINK_STYLES, LinkSetting, OrderSetting, Watched, type LinkStyle } from '../storage.ts';
import { cardHtml } from './card.ts';

const WATCH_FIRST_SHOWN = 6;
const LINK_RADIUS = 16;  // corner radius where a gutter line turns

const $ = <T extends Element>(sel: string, root: ParentNode = document): T => root.querySelector<T>(sel)!;

export function mountApp(data: Dataset): void {
  const page = $<HTMLElement>('#page');
  const cardsEl = $<HTMLElement>('#cards');
  const gutter = $<SVGSVGElement>('#gutter');
  const gutterTop = $<SVGSVGElement>('#gutter-top');
  const linkSvg = new Map<string, string>();  // each returning player's link: path and dots
  const panel = $<HTMLElement>('#player');
  const index = $<HTMLElement>('#index');
  const ix = buildIndex(data);
  const seasonOf = (a: Appearance) => ix.seasonOf.get(a)!;
  const byId = new Map(data.seasons.map((s) => [s.id, s]));
  const maxDays = Math.max(...data.seasons.map((s) => s.days));
  const charts = new Map<Season, HTMLElement>();
  const backstory = new Map(data.seasons.map((s) => [s, backstorySeasons(s, ix)]));
  const expanded = new Set<string>();  // seasons whose Watch first list was expanded

  let order: Order = OrderSetting.get();
  let linkStyle: LinkStyle = LinkSetting.get();
  let pinned: string | null = null;
  let hovered: string | null = null;
  let activeId: string | null = null;
  let holdActiveUntil = 0;

  /* ---------- season cards ---------- */

  for (const s of data.seasons) {
    const sec = document.createElement('section');
    sec.className = 'card';
    sec.id = s.id;
    sec.innerHTML = `<header class="card-head">
        <div class="card-title">
          <a class="card-num" href="${wikiUrl(s.wikiTitle)}" target="_blank" rel="noopener" title="${esc(s.wikiTitle)} on Survivor Wiki">Season ${s.num}</a>
          <h2>${esc(s.name)}</h2>
          ${s.subtitle ? `<div class="card-subtitle">${esc(s.subtitle)}</div>` : ''}
          ${s.year ? `<div class="card-year">${s.year}</div>` : ''}
          ${s.ranking ? `<a class="card-rank" href="${esc(s.ranking.url)}" target="_blank" rel="noopener" title="Purple Rock Podcast season ranking, with a spoiler-free summary">Ranked ${s.ranking.rank} of ${s.ranking.of}</a>` : ''}
        </div>
        <div class="card-meta"><span class="prereq"></span></div>
        <label class="toggle"><input type="checkbox" ${Watched.get(s.id) ? 'checked' : ''}>
          <span class="track"><span class="thumb"></span></span><span>Reveal results</span></label>
      </header><div class="chart"></div>`;
    cardsEl.append(sec);
    charts.set(s, $<HTMLElement>('.chart', sec));
    $<HTMLInputElement>('input', sec).addEventListener('change', (e) => {
      Watched.set(s.id, (e.target as HTMLInputElement).checked);
      draw(s);
      drawGutter();
      renderCard();
      renderIndex();
      data.seasons.forEach(renderWatchFirst);
    });
  }

  function draw(s: Season): void {
    const el = charts.get(s)!;
    const old = el.querySelector('.scroller');
    const x = old ? old.scrollLeft : 0;
    el.innerHTML = renderSeason(s, Watched.get(s.id), el.clientWidth, { maxDays, order });
    const now = el.querySelector('.scroller');
    if (now) now.scrollLeft = x;
  }

  /* "Watch first": backstory seasons not yet Watched, in air order; long lists collapse. */
  function renderWatchFirst(s: Season): void {
    const el = $<HTMLElement>(`#${s.id} .prereq`);
    const all = backstory.get(s)!;
    if (!all.length) { el.innerHTML = ''; return; }
    const left = all.filter((n) => !Watched.get(`${s.version}${n}`));
    if (!left.length) { el.innerHTML = '<span class="prereq-done">✓ All backstories watched</span>'; return; }
    const shown = expanded.has(s.id) ? left : left.slice(0, WATCH_FIRST_SHOWN);
    const more = left.length - shown.length;
    el.innerHTML = `Watch first: ${shown.map((n) => `<a href="#${s.version}${n}">S${n}</a>`).join(' ')}` +
      (more ? ` <button class="prereq-more" data-season="${s.id}">+${more} more</button>` : '') +
      ` <em>(${left.length} of ${all.length} left)</em>`;
  }
  cardsEl.addEventListener('click', (e) => {
    const b = (e.target as Element).closest<HTMLElement>('.prereq-more');
    if (!b) return;
    expanded.add(b.dataset.season!);
    renderWatchFirst(byId.get(b.dataset.season!)!);
  });

  /* ---------- cross-season links ---------- */

  /*
   * One line per returning player, joining each of their appearances. The
   * Link style sets where each hop starts:
   *  - names: at the player's name; the line runs down the left side.
   *  - exits: at the end of the player's lifeline, so that it reads as one
   *    continuous line. In a season that is not revealed, the exit is hidden,
   *    so the line starts with a dot where the lifeline begins instead. It runs right to a track beside the cards, down the
   *    right side, through the gap below the card, then down the left side.
   * Both end at the player's name in the later season. All lines share these
   * tracks and may overlap: only one player is highlighted at a time, and the
   * highlighted line is drawn on top.
   */
  interface Stop {
    x: number; y: number;          // where the line meets the name
    ex: number; ey: number;        // where the line leaves the lifeline
    hidden: boolean;               // the season is not revealed, so there is no exit to leave from
    top: number; bottom: number;   // the season card
    gapAbove: number; gapBelow: number;  // middle of the gap above and below the card
  }
  function stopFor(key: string, pr: DOMRect): Stop | null {
    const name = page.querySelector(`.name[data-key="${key}"]`);
    const card = name?.closest<HTMLElement>('.card');
    if (!name || !card) return null;
    const b = name.getBoundingClientRect(), c = card.getBoundingClientRect();
    const view = card.querySelector('.scroller')!.getBoundingClientRect();
    const names = card.querySelector('.names-col')!.getBoundingClientRect();
    /* Only a revealed season has an exit to start from; in a hidden one, start where the lifeline begins. */
    const end = card.querySelector(`[data-end="${key}"]`)?.getBoundingClientRect();
    const y = b.top + b.height / 2;
    /* Keep the start inside the visible part of a timeline that scrolls sideways. */
    const ex = end ? Math.min(Math.max(end.right + 4, names.right), view.right) : names.right + 6;
    const prev = card.previousElementSibling?.getBoundingClientRect();
    const next = card.nextElementSibling?.getBoundingClientRect();
    return {
      /* Names are right-aligned and widen leftward when bold: leave room for that. */
      x: b.left - pr.left - 6 - b.width * 0.12, y: y - pr.top,
      ex: ex - pr.left, ey: (end ? end.top + end.height / 2 : y) - pr.top, hidden: !end,
      top: c.top - pr.top, bottom: c.bottom - pr.top,
      gapAbove: (prev ? (prev.bottom + c.top) / 2 : c.top - 10) - pr.top,
      gapBelow: (next ? (c.bottom + next.top) / 2 : c.bottom + 10) - pr.top,
    };
  }

  function drawGutter(): void {
    const pr = page.getBoundingClientRect();
    for (const g of [gutter, gutterTop]) {
      g.setAttribute('width', String(pr.width));
      g.setAttribute('height', String(pr.height));
    }
    const links: { pid: string; stops: Stop[] }[] = [];
    for (const [pid, apps] of ix.appearances) {
      if (apps.length < 2) continue;
      const stops = apps.map((a) => stopFor(`${seasonOf(a).id}:${pid}`, pr)).filter((p): p is Stop => p !== null);
      if (stops.length > 1) links.push({ pid, stops });
    }
    links.sort((a, b) => a.stops[0].y - b.stops[0].y);
    const cr = cardsEl.getBoundingClientRect();
    const lx = cr.left - pr.left - 12, rx = cr.right - pr.left + 9;
    /* Shrink a corner when the room for it is shorter than the full radius. */
    const fit = (...room: number[]) => Math.max(0, Math.min(LINK_RADIUS, ...room));
    linkSvg.clear();
    for (const l of links) {
      let d = '';
      for (let j = 1; j < l.stops.length; j++) {
        const a = l.stops[j - 1], b = l.stops[j];
        if (linkStyle === 'names') {
          const dir = Math.sign(b.y - a.y) || 1, sweep = dir > 0 ? 0 : 1;
          const r = fit(Math.abs(b.y - a.y) / 2, a.x - lx, b.x - lx);
          d += `M${a.x},${a.y} H${lx + r} A${r},${r} 0 0 ${sweep} ${lx},${a.y + dir * r} `
            + `V${b.y - dir * r} A${r},${r} 0 0 ${sweep} ${lx + r},${b.y} H${b.x} `;
          continue;
        }
        const dir = Math.sign(b.top - a.top) || 1;
        const yg = dir > 0 ? a.gapBelow : a.gapAbove;
        /* Right side turns clockwise going down; left side turns anticlockwise. */
        const cw = dir > 0 ? 1 : 0, ccw = 1 - cw;
        const r1 = fit(rx - a.ex, Math.abs(yg - a.ey) / 2), r2 = fit(Math.abs(b.y - yg) / 2, b.x - lx);
        d += `M${a.ex},${a.ey} H${rx - r1} A${r1},${r1} 0 0 ${cw} ${rx},${a.ey + dir * r1} `
          + `V${yg - dir * r1} A${r1},${r1} 0 0 ${cw} ${rx - r1},${yg} `
          + `H${lx + r2} A${r2},${r2} 0 0 ${ccw} ${lx},${yg + dir * r2} `
          + `V${b.y - dir * r2} A${r2},${r2} 0 0 ${ccw} ${lx + r2},${b.y} H${b.x} `;
      }
      /*
       * A dot marks each end of a line at a name. With exits, a line that
       * leaves a hidden season starts with a dot too, like one that arrives.
       */
      const at = (x: number, y: number) => `<circle cx="${x}" cy="${y}" r="2.5"/>`;
      const dots = linkStyle === 'names'
        ? l.stops.map((p) => at(p.x, p.y)).join('')
        : l.stops.slice(1).map((p) => at(p.x, p.y)).join('')
          + l.stops.slice(0, -1).filter((p) => p.hidden).map((p) => at(p.ex, p.ey)).join('');
      linkSvg.set(l.pid, `<path d="${d}"/>${dots}`);
    }
    gutter.innerHTML = [...linkSvg.values()].map((svg) => `<g class="link">${svg}</g>`).join('');
    applyHighlight();
  }

  function drawAll(): void {
    data.seasons.forEach(draw);
    drawGutter();
  }

  function applyHighlight(): void {
    page.classList.toggle('hovering', !!(hovered || pinned));
    page.querySelectorAll('.hl, .pin').forEach((e) => e.classList.remove('hl', 'pin'));
    if (hovered) page.querySelectorAll(`[data-pid="${hovered}"]`).forEach((e) => e.classList.add('hl'));
    if (pinned) page.querySelectorAll(`[data-pid="${pinned}"]`).forEach((e) => e.classList.add('hl', 'pin'));
    /* Copies of the highlighted links sit on top of the faded ones; the hovered player above the pinned one. */
    const top = (pid: string | null, cls: string) => (pid && linkSvg.has(pid) ? `<g class="link ${cls}">${linkSvg.get(pid)}</g>` : '');
    gutterTop.innerHTML = top(pinned, 'pin') + (hovered !== pinned ? top(hovered, '') : '');
    for (const sec of cardsEl.children) sec.classList.toggle('is-active', !!pinned && sec.id === activeId);
  }

  /* ---------- active season, index and player card ---------- */

  /* The Active season is the card under a reading line 35% down the viewport. */
  function seasonAtReadingLine(): string | null {
    const line = innerHeight * 0.35;
    let last: string | null = null;
    for (const sec of cardsEl.children) {
      const r = sec.getBoundingClientRect();
      if (r.top > line) return last ?? sec.id;
      last = sec.id;
      if (r.bottom > line) return last;
    }
    return last;
  }

  function renderIndex(): void {
    const watched = data.seasons.filter((s) => Watched.get(s.id)).length;
    index.innerHTML = `<div class="ix"><ol>${data.seasons.map((s) => {
      const w = Watched.get(s.id);
      return `<li><a href="#${s.id}" class="${w ? 'watched' : ''} ${s.id === activeId ? 'active' : ''}" ` +
        `title="Season ${s.num} · ${esc(s.name)}${w ? ' · watched' : ''}">${s.num}</a></li>`;
    }).join('')}</ol><div class="ix-count" title="Seasons watched">${watched}/${data.seasons.length}</div></div>`;
    index.querySelector('a.active')?.scrollIntoView({ block: 'nearest' });
  }

  function renderCard(): void {
    if (!pinned) return;
    const keep = panel.scrollTop;
    panel.innerHTML = cardHtml({
      person: data.people[pinned],
      appearances: ix.appearances.get(pinned)!,
      seasonOf,
      activeSeasonId: activeId,
      activeSeasonNum: data.seasons.find((s) => s.id === activeId)?.num ?? null,
      watched: (id) => Watched.get(id),
    });
    panel.scrollTop = keep;
    applyHighlight();
  }

  /* Keep the content under the viewport still when the rail changes the layout. */
  function keepStill(change: () => void): void {
    const anchor = [...cardsEl.children].find((el) => el.getBoundingClientRect().bottom > 0);
    const before = anchor ? anchor.getBoundingClientRect().top : 0;
    change();
    if (anchor) {
      const diff = anchor.getBoundingClientRect().top - before;
      if (diff) window.scrollBy({ top: diff, behavior: 'instant' });
    }
  }

  function openPlayer(a: Appearance, nameEl?: Element): void {
    pinned = a.pid;
    activeId = seasonOf(a).id;
    holdActiveUntil = performance.now() + 400;
    renderIndex();
    keepStill(() => {
      renderCard();
      panel.hidden = false;
      page.classList.add('with-rail');
    });
    /* On phones the card is a sheet over the bottom of the screen; keep the clicked name above it. */
    if (nameEl && getComputedStyle(panel).position === 'fixed') {
      const sheet = panel.getBoundingClientRect(), r = nameEl.getBoundingClientRect();
      if (r.bottom > sheet.top - 8) window.scrollBy({ top: r.bottom - sheet.top + 40, behavior: 'instant' });
    }
  }

  function closePlayer(): void {
    pinned = null;
    if (!panel.hidden) keepStill(() => { panel.hidden = true; page.classList.remove('with-rail'); });
    applyHighlight();
  }

  function appearanceOf(el: Element): Appearance {
    const [sid, pid] = (el as HTMLElement).dataset.key!.split(':');
    return byId.get(sid)!.cast.find((a) => a.pid === pid)!;
  }

  let ticking = false;
  addEventListener('scroll', () => {
    if (ticking) return;
    ticking = true;
    requestAnimationFrame(() => {
      ticking = false;
      if (performance.now() < holdActiveUntil) return;
      const id = seasonAtReadingLine();
      if (id === activeId) return;
      activeId = id;
      renderIndex();
      if (pinned) renderCard();
    });
  }, { passive: true });

  /* ---------- pointer and keyboard ---------- */

  const HOVER_TARGETS = '.name, .exit, .immunity, .reward, .voteout';
  page.addEventListener('mouseover', (e) => {
    const t = (e.target as Element).closest<HTMLElement | SVGElement>(HOVER_TARGETS);
    if (t) { hovered = t.dataset.pid ?? null; applyHighlight(); }
  });
  page.addEventListener('mouseout', (e) => {
    if ((e.target as Element).closest(HOVER_TARGETS)) { hovered = null; applyHighlight(); }
  });
  page.addEventListener('click', (e) => {
    const target = e.target as Element;
    if (target.closest('.reveal-hit, .veil')) {
      const input = $<HTMLInputElement>('.toggle input', target.closest('.card')!);
      input.checked = true;
      input.dispatchEvent(new Event('change'));
      return;
    }
    const n = target.closest('.name');
    if (!n) return;
    const a = appearanceOf(n);
    if (pinned === a.pid && activeId === seasonOf(a).id && !panel.hidden) closePlayer();
    else openPlayer(a, n);
  });
  page.addEventListener('keydown', (e) => {
    const n = (e.target as Element).closest?.('.name');
    if (n && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); openPlayer(appearanceOf(n), n); }
  });

  panel.addEventListener('click', (e) => {
    const target = e.target as Element;
    const go = target.closest<HTMLElement>('[data-goto]');
    if (go) {
      const sid = go.dataset.goto!.split(':')[0];
      activeId = sid;
      holdActiveUntil = performance.now() + 900;  // let the smooth scroll land
      renderCard();
      renderIndex();
      const row = page.querySelector(`.name[data-key="${go.dataset.goto}"]`);
      (row ?? document.getElementById(sid))?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      return;
    }
    if (target.closest('.pc-close')) closePlayer();
  });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closePlayer(); });

  /* Popover beside a hovered marker, with an arrow pointing at it; flips left when there is no room. */
  const tip = document.createElement('div');
  tip.id = 'tip';
  tip.hidden = true;
  document.body.append(tip);
  let tipFor: Element | null = null;
  const hideTip = () => { tipFor = null; tip.hidden = true; };
  page.addEventListener('mouseover', (e) => {
    const x = (e.target as Element).closest<SVGElement>('[data-tip]');
    if (!x || x === tipFor) return;
    tipFor = x;
    const [who, what] = x.dataset.tip!.split('|');
    tip.innerHTML = `<b>${who}</b><span>${what}</span>`;
    tip.hidden = false;
    const r = x.getBoundingClientRect(), w = tip.offsetWidth, h = tip.offsetHeight, gap = 10;
    let left = r.right + gap, side = 'right';
    if (left + w > innerWidth - 8) { left = r.left - gap - w; side = 'left'; }
    tip.dataset.side = side;
    tip.style.left = `${left}px`;
    tip.style.top = `${r.top + r.height / 2 - h / 2}px`;
  });
  page.addEventListener('mouseout', (e) => {
    const related = e.relatedTarget as Node | null;
    if (tipFor && !(related && tipFor.contains(related))) hideTip();
  });
  addEventListener('scroll', hideTip, { passive: true });

  /* ---------- order setting ---------- */

  const orderButtons = document.querySelectorAll<HTMLButtonElement>('.seg button[data-order]');
  const syncOrder = () => orderButtons.forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.order === order)));
  orderButtons.forEach((b) => b.addEventListener('click', () => {
    order = ORDERS.find((o) => o === b.dataset.order) ?? 'lanes';
    OrderSetting.set(order);
    syncOrder();
    drawAll();
  }));
  syncOrder();

  /* ---------- link style setting ---------- */

  const linkButtons = document.querySelectorAll<HTMLButtonElement>('.seg button[data-links]');
  const syncLinks = () => linkButtons.forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.links === linkStyle)));
  linkButtons.forEach((b) => b.addEventListener('click', () => {
    linkStyle = LINK_STYLES.find((l) => l === b.dataset.links) ?? 'exits';
    LinkSetting.set(linkStyle);
    syncLinks();
    drawGutter();
  }));
  syncLinks();

  /* ---------- start ---------- */

  data.seasons.forEach(renderWatchFirst);
  let lastW = cardsEl.clientWidth;
  drawAll();
  activeId = seasonAtReadingLine();
  renderIndex();
  /* A new width re-lays out the charts. A new height (e.g. a Watch first list
     that wraps onto another line) only moves the names, so redraw the links. */
  new ResizeObserver(() => {
    const w = cardsEl.clientWidth;
    if (w !== lastW) { lastW = w; drawAll(); } else drawGutter();
  }).observe(cardsEl);
  document.fonts?.ready.then(drawGutter);
  /* With exits, links start at the end of a lifeline, which moves when a timeline scrolls sideways. */
  let gutterFrame = 0;
  cardsEl.addEventListener('scroll', () => {
    if (linkStyle !== 'exits') return;
    gutterFrame ||= requestAnimationFrame(() => { gutterFrame = 0; drawGutter(); });
  }, { capture: true, passive: true });
}
