/**
 * The browser client, embedded as a string so it ships inside the compiled
 * binary with no asset files on disk.
 *
 * Deliberately dependency-free: a force layout and a canvas renderer are a
 * couple of hundred lines, and a visualiser inside a self-contained CLI should
 * not pull a graph library.
 */
export const PAGE = String.raw`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>saguri</title>
<style>
  :root {
    color-scheme: light dark;
    --bg: #ffffff; --panel: #f6f7f9; --line: #d9dde3;
    --ink: #12161c; --muted: #5b6472; --accent: #2563eb;
  }
  @media (prefers-color-scheme: dark) {
    :root { --bg:#0f1216; --panel:#161b22; --line:#262d36; --ink:#e6e9ee; --muted:#8b95a3; --accent:#60a5fa; }
  }
  * { box-sizing: border-box; }
  body { margin:0; height:100vh; display:flex; font:13px/1.5 ui-sans-serif,-apple-system,Segoe UI,Roboto,sans-serif;
         background:var(--bg); color:var(--ink); overflow:hidden; }
  #side { width:330px; flex:none; border-right:1px solid var(--line); background:var(--panel);
          display:flex; flex-direction:column; overflow:hidden; }
  #side header { padding:12px 14px; border-bottom:1px solid var(--line); }
  h1 { margin:0; font-size:14px; letter-spacing:.02em; }
  #status { color:var(--muted); font-size:11px; margin-top:3px; }
  .pad { padding:10px 14px; border-bottom:1px solid var(--line); }
  input, select, button {
    font: inherit; color: inherit; background: var(--bg);
    border:1px solid var(--line); border-radius:6px; padding:6px 8px;
  }
  input { width:100%; }
  button { cursor:pointer; }
  button:hover { border-color: var(--accent); }
  .row { display:flex; gap:6px; align-items:center; margin-top:6px; }
  .row label { color:var(--muted); font-size:11px; white-space:nowrap; }
  #results { overflow-y:auto; flex:1; }
  .hit { padding:7px 14px; border-bottom:1px solid var(--line); cursor:pointer; }
  .hit:hover { background:var(--bg); }
  .hit .q { font-weight:600; word-break:break-all; }
  .hit .m { color:var(--muted); font-size:11px; word-break:break-all; }
  .tag { display:inline-block; padding:0 5px; border-radius:4px; font-size:10px;
         background:var(--line); color:var(--muted); margin-right:4px; }
  #main { flex:1; position:relative; }
  canvas { display:block; width:100%; height:100%; }
  #detail { position:absolute; right:12px; top:12px; width:340px; max-height:calc(100% - 24px);
            overflow:auto; background:var(--panel); border:1px solid var(--line);
            border-radius:8px; padding:12px; display:none; }
  #detail h2 { margin:0 0 2px; font-size:13px; word-break:break-all; }
  #detail pre { white-space:pre-wrap; word-break:break-word; background:var(--bg);
                border:1px solid var(--line); border-radius:6px; padding:8px; font-size:11px; max-height:220px; overflow:auto; }
  #legend { position:absolute; left:12px; bottom:12px; background:var(--panel);
            border:1px solid var(--line); border-radius:8px; padding:8px 10px; font-size:11px; }
  #legend div { display:flex; align-items:center; gap:6px; }
  .sw { width:14px; height:3px; border-radius:2px; }
  #hint { position:absolute; left:12px; top:12px; color:var(--muted); font-size:11px; }
  .muted { color: var(--muted); }
</style>
</head>
<body>
<div id="side">
  <header>
    <h1>saguri</h1>
    <div id="status">loading…</div>
  </header>
  <div class="pad">
    <input id="q" placeholder="Search symbols, or a hook name…" autocomplete="off">
    <div class="row">
      <label>view</label>
      <select id="mode">
        <option value="symbols">symbols</option>
        <option value="hooks">hooks</option>
        <option value="blind">blind spots</option>
      </select>
      <label>depth</label>
      <select id="depth"><option>1</option><option selected>2</option><option>3</option></select>
    </div>
    <div class="row" id="tierrow" style="display:none">
      <label>tier</label>
      <select id="tier">
        <option value="unknown">unknown — real gaps</option>
        <option value="">all unresolved</option>
        <option value="undeclared">declared nowhere here</option>
        <option value="dependency">dependencies</option>
        <option value="builtin">language builtins</option>
        <option value="global">runtime / external</option>
        <option value="platform">platform it runs on</option>
      </select>
    </div>
    <div class="row">
      <label>min confidence</label>
      <input id="conf" type="range" min="0" max="1" step="0.05" value="0.5" style="flex:1">
      <span id="confv" class="muted">0.50</span>
    </div>
  </div>
  <div id="results"></div>
</div>

<div id="main">
  <canvas id="c"></canvas>
  <div id="hint">search on the left, then click a result to explore its neighbourhood</div>
  <div id="detail"></div>
  <div id="legend"></div>
</div>

<script>
const $ = (s) => document.querySelector(s);
const canvas = $('#c'), ctx = canvas.getContext('2d');
let KINDS = { edges: [], symbols: [] }, COLORS = {}, WEIGHTS = {};
let nodes = [], edges = [], depths = {}, rootId = null;
let view = { x: 0, y: 0, k: 1 }, hover = null, dragging = null;

const api = (p) => fetch(p).then((r) => r.json());

function resize() {
  const dpr = window.devicePixelRatio || 1;
  canvas.width = canvas.clientWidth * dpr;
  canvas.height = canvas.clientHeight * dpr;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  draw();
}
window.addEventListener('resize', resize);

async function boot() {
  KINDS = await api('/api/kinds');
  // Colours and weights come from the registry, so a pack-contributed edge
  // kind renders without touching this file.
  for (const k of KINDS.edges) { COLORS[k.id] = k.color; WEIGHTS[k.id] = k.weight; }
  $('#legend').innerHTML = KINDS.edges
    .map((k) => '<div><span class="sw" style="background:' + k.color + '"></span>' + k.label + '</div>')
    .join('');

  const s = await api('/api/status');
  $('#status').textContent =
    s.symbols.toLocaleString() + ' symbols · ' + s.edges.toLocaleString() + ' edges · ' +
    s.entities.toLocaleString() + ' entities' + (s.stale ? ' · STALE' : '');
  resize();
  runSearch();
}

let timer;
$('#q').addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(runSearch, 160); });
$('#mode').addEventListener('change', () => {
  $('#tierrow').style.display = $('#mode').value === 'blind' ? 'flex' : 'none';
  runSearch();
});
$('#tier').addEventListener('change', runSearch);
$('#conf').addEventListener('input', () => {
  $('#confv').textContent = Number($('#conf').value).toFixed(2);
  if (rootId) explore(rootId);
});
$('#depth').addEventListener('change', () => { if (rootId) explore(rootId); });

async function runSearch() {
  const mode = $('#mode').value, q = $('#q').value.trim();
  const box = $('#results');

  if (mode === 'hooks') {
    const rows = await api('/api/hooks?limit=200');
    const filtered = rows.filter((r) => !q || r.name.includes(q));
    box.innerHTML = filtered.map((r) =>
      '<div class="hit" data-id="' + r.id + '"><div class="q">' + esc(r.name) + '</div>' +
      '<div class="m"><span class="tag">' + r.kind + '</span>' + r.handlers + ' handlers · ' +
      r.fires + ' fire sites' + (r.pattern ? ' · pattern' : '') + '</div></div>').join('')
      || '<div class="pad muted">no hooks</div>';
  } else if (mode === 'blind') {
    const tier = $('#tier').value;
    const res = await api('/api/blind-spots?limit=60' + (tier ? '&category=' + tier : ''));
    const b = res.breakdown, c = res.confidence;
    // The split is the point: builtins and runtime globals have no definition
    // to find, so only the unknown tier measures how blind the packs still are.
    const pct = (n) => (b.total ? ((n / b.total) * 100).toFixed(0) : '0') + '%';
    const rows = res.items.filter((r) => !q || r.name.includes(q));
    box.innerHTML =
      '<div class="pad muted">' +
      Math.round(c.confident / c.total * 100) + '% of references resolve confidently; ' +
      c.ambiguous.toLocaleString() + ' more are an ambiguous best guess, which is where the ' +
      'remaining precision work is.</div>' +
      '<div class="pad muted">' + b.total + ' unresolved references · ' +
      pct(b.builtin) + ' builtins · ' + pct(b.global) + ' runtime/external · ' +
      pct(b.dependency) + ' dependencies · ' + pct(b.undeclared) + ' declared nowhere · ' +
      '<b>' + pct(b.unknown) + ' unknown</b>, the only tier that is a real gap.</div>' +
      rows.map((r) => '<div class="hit"><div class="q">' +
        (r.receiver ? esc(r.receiver) + '.' : '') + esc(r.name) + '</div>' +
        '<div class="m"><span class="tag">' + r.category + '</span>' +
        (r.lang ? '<span class="tag">' + esc(r.lang) + '</span>' : '') +
        (r.module ? '<span class="tag">' + esc(r.module) + '</span>' : '') +
        r.count + ' references · e.g. ' + esc(r.example) + '</div></div>').join('')
      || '<div class="pad muted">nothing in this tier</div>';
  } else {
    if (!q) { box.innerHTML = '<div class="pad muted">Type to search.</div>'; return; }
    const res = await api('/api/search?q=' + encodeURIComponent(q) + '&limit=50');
    box.innerHTML = res.items.map((h) =>
      '<div class="hit" data-id="' + h.id + '"><div class="q">' + esc(h.qname) + '</div>' +
      '<div class="m"><span class="tag">' + h.kind + '</span>' + esc(h.path) + ':' + h.line + '</div></div>').join('')
      || '<div class="pad muted">no matches</div>';
  }

  for (const el of box.querySelectorAll('.hit[data-id]')) {
    el.onclick = () => explore(el.dataset.id);
  }
}

async function explore(id) {
  rootId = id;
  $('#hint').style.display = 'none';
  const depth = $('#depth').value, conf = $('#conf').value;
  const g = await api('/api/subgraph/' + encodeURIComponent(id) + '?depth=' + depth + '&min_confidence=' + conf);
  depths = g.depths || {};
  const seen = new Map();
  for (const n of g.nodes) if (!seen.has(n.id)) seen.set(n.id, n);
  nodes = [...seen.values()].map((n, i) => ({
    ...n,
    x: canvas.clientWidth / 2 + Math.cos(i) * (40 + (depths[n.id] || 0) * 130),
    y: canvas.clientHeight / 2 + Math.sin(i) * (40 + (depths[n.id] || 0) * 130),
    vx: 0, vy: 0,
  }));
  const index = new Map(nodes.map((n) => [n.id, n]));
  edges = g.edges.filter((e) => index.has(e.src) && index.has(e.dst))
                 .map((e) => ({ ...e, a: index.get(e.src), b: index.get(e.dst) }));
  view = { x: 0, y: 0, k: 1 };
  layout();
  showDetail(id);
}

/** A small force layout: repulsion, spring edges, and a pull toward the root. */
function layout() {
  for (let step = 0; step < 220; step++) {
    for (const n of nodes) { n.vx *= 0.85; n.vy *= 0.85; }
    for (let i = 0; i < nodes.length; i++) {
      for (let j = i + 1; j < nodes.length; j++) {
        const a = nodes[i], b = nodes[j];
        let dx = b.x - a.x, dy = b.y - a.y;
        let d2 = dx * dx + dy * dy || 0.01;
        if (d2 > 90000) continue;
        const f = 2600 / d2;
        const d = Math.sqrt(d2);
        a.vx -= (dx / d) * f; a.vy -= (dy / d) * f;
        b.vx += (dx / d) * f; b.vy += (dy / d) * f;
      }
    }
    for (const e of edges) {
      const dx = e.b.x - e.a.x, dy = e.b.y - e.a.y;
      const d = Math.hypot(dx, dy) || 0.01;
      const target = 120;
      const f = (d - target) * 0.012 * Math.min(2, (WEIGHTS[e.type] || 3) / 3);
      e.a.vx += (dx / d) * f; e.a.vy += (dy / d) * f;
      e.b.vx -= (dx / d) * f; e.b.vy -= (dy / d) * f;
    }
    const cx = canvas.clientWidth / 2, cy = canvas.clientHeight / 2;
    for (const n of nodes) {
      n.vx += (cx - n.x) * 0.004; n.vy += (cy - n.y) * 0.004;
      n.x += n.vx; n.y += n.vy;
    }
  }
  draw();
}

const SHAPES = { class: 'square', interface: 'diamond', trait: 'diamond', file: 'square',
                 action: 'hexagon', filter: 'hexagon' };

function draw() {
  ctx.save();
  ctx.clearRect(0, 0, canvas.clientWidth, canvas.clientHeight);
  ctx.translate(view.x, view.y); ctx.scale(view.k, view.k);

  for (const e of edges) {
    ctx.globalAlpha = 0.25 + 0.7 * (e.confidence ?? 1);
    ctx.strokeStyle = COLORS[e.type] || '#888';
    ctx.lineWidth = Math.min(4, 0.8 + Math.log2(1 + (e.weight || 1)));
    // A dashed edge is a low-confidence guess, not a fact.
    ctx.setLineDash((e.confidence ?? 1) < 0.5 ? [4, 4] : []);
    ctx.beginPath(); ctx.moveTo(e.a.x, e.a.y); ctx.lineTo(e.b.x, e.b.y); ctx.stroke();
  }
  ctx.setLineDash([]); ctx.globalAlpha = 1;

  for (const n of nodes) {
    const r = n.id === rootId ? 11 : 7;
    const shape = SHAPES[n.kind] || 'circle';
    ctx.beginPath();
    if (shape === 'square') ctx.rect(n.x - r, n.y - r, r * 2, r * 2);
    else if (shape === 'diamond') {
      ctx.moveTo(n.x, n.y - r); ctx.lineTo(n.x + r, n.y);
      ctx.lineTo(n.x, n.y + r); ctx.lineTo(n.x - r, n.y); ctx.closePath();
    } else if (shape === 'hexagon') {
      for (let i = 0; i < 6; i++) {
        const a = (Math.PI / 3) * i;
        i ? ctx.lineTo(n.x + r * Math.cos(a), n.y + r * Math.sin(a))
          : ctx.moveTo(n.x + r * Math.cos(a), n.y + r * Math.sin(a));
      }
      ctx.closePath();
    } else ctx.arc(n.x, n.y, r, 0, Math.PI * 2);

    const d = depths[n.id] || 0;
    ctx.fillStyle = n.id === rootId ? '#2563eb' : ['#64748b', '#94a3b8', '#cbd5e1', '#e2e8f0'][Math.min(3, d)];
    ctx.fill();
    if (hover === n) { ctx.strokeStyle = '#2563eb'; ctx.lineWidth = 2; ctx.stroke(); }

    if (view.k > 0.55 || n.id === rootId) {
      ctx.fillStyle = getComputedStyle(document.body).color;
      ctx.font = '11px ui-sans-serif, sans-serif';
      ctx.fillText(n.name.length > 26 ? n.name.slice(0, 25) + '…' : n.name, n.x + r + 4, n.y + 4);
    }
  }
  ctx.restore();
}

function at(px, py) {
  const x = (px - view.x) / view.k, y = (py - view.y) / view.k;
  return nodes.find((n) => Math.hypot(n.x - x, n.y - y) < 12) || null;
}

canvas.addEventListener('mousemove', (ev) => {
  const rect = canvas.getBoundingClientRect();
  if (dragging) {
    view.x += ev.movementX; view.y += ev.movementY; draw(); return;
  }
  const h = at(ev.clientX - rect.left, ev.clientY - rect.top);
  if (h !== hover) { hover = h; canvas.style.cursor = h ? 'pointer' : 'grab'; draw(); }
});
canvas.addEventListener('mousedown', (ev) => {
  const rect = canvas.getBoundingClientRect();
  const n = at(ev.clientX - rect.left, ev.clientY - rect.top);
  if (n) { showDetail(n.id); } else { dragging = true; canvas.style.cursor = 'grabbing'; }
});
window.addEventListener('mouseup', () => { dragging = false; canvas.style.cursor = 'grab'; });
canvas.addEventListener('dblclick', (ev) => {
  const rect = canvas.getBoundingClientRect();
  const n = at(ev.clientX - rect.left, ev.clientY - rect.top);
  if (n) explore(n.id);
});
canvas.addEventListener('wheel', (ev) => {
  ev.preventDefault();
  const rect = canvas.getBoundingClientRect();
  const mx = ev.clientX - rect.left, my = ev.clientY - rect.top;
  const k = Math.max(0.2, Math.min(4, view.k * (ev.deltaY < 0 ? 1.12 : 0.89)));
  view.x = mx - (mx - view.x) * (k / view.k);
  view.y = my - (my - view.y) * (k / view.k);
  view.k = k; draw();
}, { passive: false });

async function showDetail(id) {
  const d = await api('/api/node/' + encodeURIComponent(id));
  const box = $('#detail');
  if (!d) { box.style.display = 'none'; return; }
  const s = d.symbol;
  const rel = (title, r) =>
    '<div class="m" style="margin-top:8px"><b>' + title + '</b> (' + r.total +
    (r.truncated ? ', truncated' : '') + ')</div>' +
    r.items.slice(0, 8).map((i) =>
      '<div class="m">· <a href="#" data-go="' + i.id + '">' + esc(i.qname) + '</a>' +
      (i.confidence < 0.5 ? ' <span class="tag">uncertain</span>' : '') + '</div>').join('');

  box.style.display = 'block';
  box.innerHTML =
    '<h2>' + esc(s.qname) + '</h2>' +
    '<div class="m"><span class="tag">' + s.kind + '</span>' + esc(s.path) + ':' + s.lineStart + '</div>' +
    (s.signature ? '<pre>' + esc(s.signature) + '</pre>' : '') +
    (s.doc ? '<div class="m">' + esc(s.doc) + '</div>' : '') +
    (s.inlineSource ? '<pre>' + esc(s.inlineSource) + '</pre>' : '') +
    rel('callers', d.callers) + rel('callees', d.callees);

  for (const a of box.querySelectorAll('[data-go]')) {
    a.onclick = (ev) => { ev.preventDefault(); explore(a.dataset.go); };
  }
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;' }[c]));
}

boot();
</script>
</body>
</html>`;
