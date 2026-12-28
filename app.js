// The page: what you see and click. The data and the matching live in engine.js.
import { SlippyMap } from "./map.js";
import { Engine } from "./engine.js";
import { openStore } from "./store.js";
import * as services from "./services.js";

const $ = id => document.getElementById(id);
let engine = null;
const map = new SlippyMap($("map"));
const OPEN_ZOOM = 13;                 // untraveled roads are drawn from this zoom in
let state = null, roads = { covered: [], open: [], names: [] }, selected = null;
let aerial = false, hybrid = false;
let outlines = [], draft = null, shown = 25, fitted = false, settled = false, signature = "";
let checking = false, checked = "";
let units = "mi";
try { units = localStorage.getItem("units") || "mi"; } catch (e) { /* private window */ }

const perUnit = () => units === "mi" ? 1609.344 : 1000;
const fmt = (m, digits = 1) => m == null ? "…" :
  `${(m / perUnit()).toLocaleString(undefined, { maximumFractionDigits: digits })} ${units}`;
const el = (tag, text, cls) => {      // textContent only: run names are never treated as HTML
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (cls) node.className = cls;
  return node;
};

function report(message, isError) {
  $("status").hidden = !message;
  $("status").textContent = message;
  $("status").className = isError ? "error" : "";
}
const guard = fn => async (...args) => {
  try { await fn(...args); } catch (err) { report(err.message, true); }
};

// ---- data -------------------------------------------------------------------
let localError = 0, signInChecked = false;
async function refresh() {
  try {
    state = engine.state();
  } catch (err) {
    console.error(err);
    report("Something went wrong: " + err.message, true);
    return;
  }
  const s = state.status;
  if (Date.now() > localError) {
    if (s.error) {
      report(s.error + " ", true);
      const retry = el("button", "Retry");
      retry.onclick = guard(async () => {
        engine.status.error = "";
        engine.resume();
        if (state.connected) engine.submit("sync", false);
        await refresh();
      });
      $("status").append(retry);
    } else report(s.busy ? (s.message || "Working…") + " Keep this page open." : (s.message || s.notes.join(" ")));
  }
  const next = JSON.stringify([state.distance, state.unique, state.runs.length, state.areas.map(a => [a.id, a.covered, a.total]), state.connected, state.status.busy]);
  if (next !== signature) {
    signature = next;
    render();
    loadRoads();
    if (!fitted && state.runs.length) { fitted = true; fitRuns(); }
  }
}

function render() {
  const monthAgo = new Date(Date.now() - 30 * 864e5).toISOString();
  $("t-distance").textContent = fmt(state.distance);
  $("t-unique").textContent = fmt(state.unique);
  $("t-runs").textContent = state.runs.length;
  $("t-month").textContent = fmt(state.runs.filter(r => r.start > monthAgo).reduce((t, r) => t + (r.new || 0), 0));

  $("connected").hidden = !state.connected;
  $("keys").hidden = state.connected;
  $("who").textContent = `Linked to Strava${state.athlete ? " as " + state.athlete : ""}.` +
    (state.lastSync ? ` Last sync ${new Date(state.lastSync * 1000).toLocaleString()}.` : "");
  if (!$("client-id").value) $("client-id").value = state.clientId;
  if (!$("relay").value) $("relay").value = state.relay;
  if (!state.connected && !signInChecked) checkSignIn();
  $("walks").checked = state.walks;
  if (!settled) { settled = true; $("data").open = !state.runs.length; }

  $("areas").replaceChildren(...state.areas.map(areaCard));
  if (!state.areas.length) $("areas").append(el("p", "No areas yet. Add your city or neighborhood to see how much of it you have run."));
  outlines = map.prepare(state.areas.flatMap(a => {
    const g = a.geojson;
    const polys = g.type === "Polygon" ? [g.coordinates] : g.coordinates;
    return polys.flatMap(p => p.map(ring => ring.map(([lon, lat]) => [lat, lon])));
  }));

  const newest = [...state.runs].reverse();
  $("runs").replaceChildren(...newest.slice(0, shown).map(runRow));
  $("more").hidden = newest.length <= shown;
  drawLayers();
}

function areaCard(a) {
  const card = el("div", null, "area");
  const top = el("div", null, "top");
  const title = el("div");
  title.append(el("b", a.name), " ", el("small", a.kind));
  const remove = el("button", "✕");
  remove.setAttribute("aria-label", "Remove " + a.name);
  remove.onclick = guard(async e => { e.stopPropagation(); await engine.deleteArea(a.id); refresh(); });
  top.append(title, remove);
  const pct = a.total ? Math.min(100, 100 * a.covered / a.total) : null;
  const meter = el("div", null, "meter");
  const fill = el("i");
  fill.style.width = (pct || 0) + "%";
  meter.append(fill);
  const text = a.total ? `${pct.toFixed(pct < 10 ? 2 : 1)}% · ${fmt(a.covered)} of ${fmt(a.total, 0)}`
    : `${fmt(a.covered)} covered · ${state.status.busy ? "measuring the total…" : "total not measured yet"}`;
  card.append(top, meter, el("small", text));
  if (!a.total && !state.status.busy) {
    const again = el("button", "Measure again");
    again.onclick = act(async e => { e.stopPropagation(); engine.status.error = ""; engine.submit("area", a.id); });
    card.append(again);
  }
  card.onclick = () => map.fit(a.bbox);
  return card;
}

function runRow(r) {
  const tr = el("tr", null, r.id === selected?.id ? "on" : "");
  const date = new Date(r.start).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "2-digit" });
  const share = r.new != null && r.distance ? ` (${Math.min(100, Math.round(100 * r.new / r.distance))}%)` : "";
  tr.append(el("td", date), el("td", r.name), el("td", fmt(r.distance)), el("td", fmt(r.new, 2) + share));
  tr.tabIndex = 0;
  tr.onclick = guard(() => select(r.id));
  tr.onkeydown = e => { if (e.key === "Enter") tr.click(); };
  return tr;
}

async function select(id) {
  if (selected?.id === id) selected = null;
  else {
    const d = engine.runDetail(id);
    selected = { id, track: map.prepare([d.track]), fresh: map.prepare(d.fresh) };
    if (d.track.length) map.fit(boundsOf(d.track));
  }
  render();
}

function boundsOf(points) {
  let s = 90, w = 180, n = -90, e = -180;
  for (const [lat, lon] of points) {
    s = Math.min(s, lat); n = Math.max(n, lat); w = Math.min(w, lon); e = Math.max(e, lon);
  }
  return [s, w, n, e];
}

// Frame the place you run most: the latest run with GPS.
async function fitRuns() {
  for (const r of [...state.runs].reverse().slice(0, 10)) {
    const d = engine.runDetail(r.id);
    if (d.track.length) return map.fit(boundsOf(d.track));
  }
}

function loadRoads() {
  if (!engine) return;
  const b = map.bounds();
  const open = map.zoom >= OPEN_ZOOM;
  const names = hybrid && map.zoom >= 14;
  if (map.zoom < 9) roads = { covered: [], open: [], names: [] };
  else {
    const d = engine.lines(b.s, b.w, b.n, b.e, open);
    if (names) d.names = engine.streetNames(b.s, b.w, b.n, b.e);
    // longest streets first, so they get their names before side streets crowd them out
    const span = line => line.reduce((t, p, i) => i ? t + Math.hypot(p[0] - line[i - 1][0], p[1] - line[i - 1][1]) : 0, 0);
    roads = {
      covered: map.prepare(d.covered), open: map.prepare(d.open),
      names: (d.names || []).map(([name, points]) => ({ name, line: map.prepare([points])[0] }))
        .sort((a, b) => span(b.line) - span(a.line)),
      unnamed: names && !d.names.length,
    };
  }
  drawLayers();
}

const LINES = {      // line colours on the drawn map, and on aerial photos
  map: { outline: "#343a40", open: "#56708a", done: "#e8590c", track: "#1864ab", fresh: "#2b8a3e" },
  aerial: { outline: "#ffffff", open: "#ffffff", done: "#ff6b1a", track: "#4dabf7", fresh: "#51e06a" },
};

function drawLayers() {
  const c = aerial ? LINES.aerial : LINES.map;
  // on photos, a dark edge keeps the coloured lines readable
  const edge = (lines, width) => aerial ? [{ lines, color: "#000000", width: width + 2.5, alpha: 0.55 }] : [];
  map.layers = [
    { lines: outlines, color: c.outline, width: 1.5, alpha: 0.6 },
    { lines: roads.open, color: c.open, width: 2, alpha: aerial ? 0.85 : 0.75 },
    ...edge(roads.covered, 4),
    { lines: roads.covered, color: c.done, width: 4 },
    ...(selected ? [{ lines: selected.track, color: c.track, width: 4, alpha: 0.85 },
                    ...edge(selected.fresh, 5),
                    { lines: selected.fresh, color: c.fresh, width: 5 }] : []),
    ...(draft ? [{ lines: [map.prepare([draft])[0]], color: "#c2255c", width: 3 }] : []),
  ];
  map.labels = hybrid ? roads.names : [];
  if (!draft && !checking) {
    const unnamed = hybrid && map.zoom >= 14 && roads.unnamed;
    $("hint").hidden = map.zoom >= OPEN_ZOOM && !unnamed;
    $("hint").textContent = unnamed ? "Press Load roads here to get street names for this view." :
      map.zoom < 9 ? "Zoom in to see your roads." : "Zoom in to see roads you have not run.";
  }
  map.draw();
}
map.onmove = guard(async () => { drawLayers(); loadRoads(); });

// ---- controls ---------------------------------------------------------------
const remember = (key, value) => { try { localStorage.setItem(key, value); } catch (e) { /* fine */ } };
function setBackground(name) {
  const choices = { map: [["street", 0.55]], satellite: [["satellite", 1]],
                    hybrid: [["satellite", 1]], none: [] };    // hybrid adds street names
  if (!choices[name]) name = "map";
  map.base = choices[name];
  aerial = name === "satellite" || name === "hybrid";
  $("base").value = name;
  hybrid = name === "hybrid";
  $("imagery").hidden = !aerial;
  document.body.classList.toggle("aerial", aerial);
  remember("base", name);
  drawLayers();
  if (map.width) guard(async () => loadRoads())();      // hybrid needs the street names
}
let savedBase = "map";
try {
  savedBase = localStorage.getItem("base") || (localStorage.getItem("bg") === "off" ? "none" : "map");
} catch (e) { /* private window */ }
$("base").onchange = () => setBackground($("base").value);
setBackground(savedBase);
function fail(message) { localError = Date.now() + 8000; report(message, true); }
const act = fn => async (...args) => {
  try { localError = 0; await fn(...args); await refresh(); } catch (err) { fail(err.message); }
};

$("units").value = units;
$("units").onchange = () => {
  units = $("units").value;
  try { localStorage.setItem("units", units); } catch (e) { /* fine */ }
  render();
};
$("zoom-in").onclick = () => map.setZoom(map.zoom + 1);
$("zoom-out").onclick = () => map.setZoom(map.zoom - 1);
$("fit").onclick = guard(async () => { if (state?.runs.length) await fitRuns(); });
$("load").onclick = act(async () => {
  if (map.zoom < 12) throw new Error("Zoom in further, then load roads.");
  const b = map.bounds();
  engine.submit("loadBox", b.s, b.w, b.n, b.e);
});
$("more").onclick = () => { shown += 50; render(); };
$("sync").onclick = act(async () => { engine.retryAt = 0; engine.submit("sync", false); });
$("rescan").onclick = act(async () => { engine.retryAt = 0; engine.submit("sync", true); });
$("disconnect").onclick = act(async () => {
  if (!confirm("Disconnect from Strava?")) return;
  const wipe = confirm("Also delete the runs synced from Strava?\nOK deletes them, Cancel keeps them.");
  await engine.disconnect(wipe);
});
$("walks").onchange = act(() => engine.setWalks($("walks").checked));

// Ask the browser not to clear the saved runs to free up space.
const keep = () => navigator.storage?.persist?.().catch(() => {});

async function checkSignIn() {
  signInChecked = true;
  const ok = await services.canSignIn($("relay").value.trim());
  $("blocked").hidden = ok || !navigator.onLine;
}
$("relay").onchange = () => checkSignIn();
$("keys").onsubmit = act(async e => {
  e.preventDefault();
  await engine.setKeys($("client-id").value.trim(), $("client-secret").value.trim(), $("relay").value.trim());
  const check = crypto.randomUUID();
  localStorage.setItem("oauth-state", check);      // proves the answer belongs to this request
  location.href = services.authorizeUrl(engine.get("keys").id, location.origin + location.pathname, check);
});
$("file").onchange = act(async () => {
  const file = $("file").files[0];
  if (!file) return;
  keep();
  engine.submit("import", file);
  $("file").value = "";
});
$("backup").onclick = act(async () => {
  const link = el("a");
  link.href = URL.createObjectURL(new Blob([JSON.stringify(engine.backup())], { type: "application/json" }));
  link.download = `runmap-backup-${new Date().toISOString().slice(0, 10)}.json`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 10000);
});

// ---- areas ------------------------------------------------------------------
function offer(places, kind) {
  $("results").replaceChildren(...places.map(p => {
    const li = el("li");
    const button = el("button", `Add ${p.kind || kind}: ${p.label}`);
    button.onclick = act(async () => {
      await engine.addArea(p.name, p.kind || kind, p.geojson, p.osm_type, p.osm_id);
      li.remove();
      const points = p.geojson.coordinates.flat(p.geojson.type === "Polygon" ? 1 : 2);
      map.fit(boundsOf(points.map(([x, y]) => [y, x])));
    });
    li.append(button);
    return li;
  }));
  if (!places.length) $("results").append(el("li", "No outline found. Try another name, or draw the area."));
}
$("search").onsubmit = guard(async e => {
  e.preventDefault();
  if (!$("q").value.trim()) return;
  $("results").replaceChildren(el("li", "Searching…"));
  offer(await services.searchPlaces($("q").value), "area");
});
$("suggest").onclick = guard(async () => {
  const point = engine.mostCommonStart();
  if (!point) throw new Error("Add some runs first, then suggestions can use them.");
  $("results").replaceChildren(el("li", "Looking up where you run…"));
  offer(await services.placesAt(...point), "area");
});
$("draw").onclick = act(async () => {
  if (checking) stopChecking();
  if (!draft) {
    draft = [];
    map.onclick = point => { draft.push(point); drawLayers(); };
    $("draw").textContent = "Finish area";
    $("hint").hidden = false;
    $("hint").textContent = "Click the map to place corners, then press Finish area.";
    return;
  }
  const corners = draft;
  draft = null;
  map.onclick = null;
  $("draw").textContent = "Draw an area";
  drawLayers();
  if (corners.length < 3) return;
  const name = prompt("Name this area:", "My neighborhood");
  if (!name) return;
  const ring = [...corners, corners[0]].map(([lat, lon]) => [lon, lat]);
  await engine.addArea(name, "neighborhood", { type: "Polygon", coordinates: [ring] });
});

// ---- "why is that road missing?" --------------------------------------------
function stopChecking() {
  checking = false;
  map.onclick = null;
  $("why").textContent = "Check a road";
  drawLayers();
}
$("why").onclick = guard(async () => {
  if (checking) return stopChecking();
  if (draft) throw new Error("Finish the area you are drawing first.");
  checking = true;
  $("why").textContent = "Cancel check";
  $("check").hidden = true;
  $("hint").hidden = false;
  $("hint").textContent = "Click the road or path you want to check.";
  map.onclick = guard(showSpot);
});
async function showSpot([lat, lon]) {
  stopChecking();
  $("check").hidden = false;
  $("copy").hidden = true;
  $("found").replaceChildren(el("p", "Looking up this spot…"));
  let found;
  try {
    found = await engine.check(lat, lon);
  } catch (err) {
    $("found").replaceChildren(el("p", err.message));
    return;
  }
  const spot = `${lat.toFixed(5)}, ${lon.toFixed(5)}`;
  $("found").replaceChildren(...found.map(w => {
    const item = el("p");
    item.append(el("b", w.name), ` (${w.type.replaceAll("_", " ")}) `, el("br"), w.result);
    return item;
  }));
  if (!found.length) $("found").append(el("p", "OpenStreetMap has no road or path within 30 metres of that spot."));
  checked = [`RunMap road check at ${spot}`,
    ...found.map(w => `way ${w.id}: ${w.name} | ${w.result} | ${w.tags}`)].join("\n");
  $("copy").hidden = false;
  $("copy").textContent = "Copy details";
}
$("copy").onclick = guard(async () => {
  await navigator.clipboard.writeText(checked);
  $("copy").textContent = "Copied";
});
$("close").onclick = () => { $("check").hidden = true; };

// Only one tab may work with the saved data at a time.
function onlyTab() {
  if (!navigator.locks) return Promise.resolve(true);
  return new Promise(answer => {
    navigator.locks.request("runmap", { ifAvailable: true }, lock => {
      answer(!!lock);
      return lock ? new Promise(() => {}) : null;     // held until the tab closes
    });
  });
}

// Strava sends you back here with a one-time code in the address.
async function returnFromStrava() {
  const params = new URLSearchParams(location.search);
  if (!params.has("code") && !params.has("error")) return;
  history.replaceState(null, "", location.pathname);
  const expected = localStorage.getItem("oauth-state");
  localStorage.removeItem("oauth-state");
  if (params.has("error")) throw new Error("Strava connection was cancelled.");
  if (!expected || params.get("state") !== expected) throw new Error("That sign-in link was stale. Connect again.");
  keep();
  await engine.finishSignIn(params.get("code"), params.get("scope"));
}

(async function boot() {
  $("domain").textContent = location.hostname;
  report("Loading your runs…");
  if (!await onlyTab()) return report("RunMap is already open in another tab. Use that one, or close it and reload this page.", true);
  try {
    engine = await Engine.open(await openStore());
  } catch (err) {
    console.error(err);
    return report("Could not open the saved data: " + err.message, true);
  }
  window.runmap = { engine, map };       // for tests and troubleshooting
  report("");
  try { await returnFromStrava(); } catch (err) { fail(err.message); }
  engine.start();
  for (;;) {                             // quick while working, relaxed when idle
    await refresh();
    await services.sleep(state?.status.busy ? 1500 : 5000);
  }
})();
