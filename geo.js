// Geometry: splitting roads into short pieces, matching GPS tracks to them, area tests.

export const M_PER_DEG = 111195;      // metres per degree of latitude
export const TILE = 0.02;             // road download tile size, degrees
export const PIECE_M = 12;            // roads are cut into pieces no longer than this
const CELL = 0.0005;                  // spatial index cell, degrees
const MATCH_M = 22;                   // a GPS point this close to a road counts
const MATCH_DEG = 40;                 // ...if the runner is heading along it (rejects cross streets)
const GAP_M = 30;                     // fill holes this short along a road (GPS noise, corners)
const BREAK_M = 150;                  // a jump this long in a track is a dropout, not running
export const MEDIAN_M = 15;           // two halves of a street this close (middle to middle) are one road
// Always drawn as two roads, however close the halves. Bump RULES in services.js after changing these.
export const KEEP_SPLIT = new Set(["Summit Avenue"]);
// A path running beside a road is counted as that road. Bump RULES after changing these.
const ALONGSIDE_M = 30;               // this close, middle to middle (half as far again for its bends)
const PAIRED_M = 12;                  // the same for a walking path beside a bike path
const ALONGSIDE_DEG = 30;             // ...running the same way
const ALONGSIDE_RUN_M = 60;           // ...for at least this far, or for most of the path
const LEFTOVER_M = 30;                // scraps this short next to a folded stretch go with it

const rad = d => d * Math.PI / 180;
const mod = (a, n) => ((a % n) + n) % n;

export function distM(a, b) {
  const k = Math.cos(rad((a[0] + b[0]) / 2));
  return Math.hypot((b[0] - a[0]) * M_PER_DEG, (b[1] - a[1]) * M_PER_DEG * k);
}

export function trackLength(points) {
  let total = 0;
  for (let i = 1; i < points.length; i++) {
    const d = distM(points[i - 1], points[i]);
    if (d <= BREAK_M) total += d;
  }
  return total;
}

export function bearing(a, b) {
  const k = Math.cos(rad(a[0]));
  return mod(Math.atan2((b[1] - a[1]) * k, b[0] - a[0]) * 180 / Math.PI, 360);
}

/** Angle between two headings, ignoring direction of travel (0..90). */
export function angleBetween(a, b) {
  const d = Math.abs(mod(a - b + 180, 360) - 180);
  return d > 90 ? 180 - d : d;
}

/** Split a track at dropouts into runs of evenly spaced points. */
export function resample(points, step = 5) {
  const out = [];
  let seg = [];
  for (const p of points) {
    if (!seg.length) { seg = [p]; continue; }
    const d = distM(seg[seg.length - 1], p);
    if (d > BREAK_M) {
      if (seg.length > 1) out.push(seg);
      seg = [p];
      continue;
    }
    if (d < step) continue;
    const a = seg[seg.length - 1], n = Math.floor(d / step);
    for (let i = 1; i <= n; i++) {
      const f = i * step / d;
      seg.push([a[0] + (p[0] - a[0]) * f, a[1] + (p[1] - a[1]) * f]);
    }
  }
  if (seg.length > 1) out.push(seg);
  return out;
}

export const tileOf = (lat, lon) => [Math.floor(lat / TILE), Math.floor(lon / TILE)];
export const tileKey = (lat, lon) => `${Math.floor(lat / TILE)},${Math.floor(lon / TILE)}`;

/** Tiles a track touches, including neighbours if it runs close to an edge. */
export function tilesForTrack(points, margin = 0.0005) {
  const out = new Set();
  for (const seg of resample(points, 25)) {
    for (const [lat, lon] of seg) {
      for (const dy of [-margin, margin]) for (const dx of [-margin, margin]) out.add(tileKey(lat + dy, lon + dx));
    }
  }
  return out;
}

/** Cut a road into pieces of at most PIECE_M. Returns boundary points. */
export function splitWay(coords) {
  const pts = [[coords[0][0], coords[0][1]]];
  for (let k = 1; k < coords.length; k++) {
    const a = coords[k - 1], b = coords[k];
    const n = Math.max(1, Math.ceil(distM(a, b) / PIECE_M));
    for (let i = 1; i <= n; i++) {
      const f = i / n;
      pts.push([a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f]);
    }
  }
  return pts;
}

const middle = (a, b) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
const cellKey = (lat, lon) => `${Math.floor(lat / CELL)},${Math.floor(lon / CELL)}`;

/**
 * Turn the two halves of a narrow divided street into one line down the middle.
 *
 * sides: Map of way id -> points, for the one-way ways of one street name, each in its direction
 * of travel and already split. Returns Map of way id -> [points, Set of hidden piece numbers]:
 * where halves run close together, one is moved to the middle and the other's pieces hidden.
 */
export function mergeCarriageways(sides) {
  const grid = new Map();
  for (const [wayId, pts] of sides) {
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1], b = pts[i], m = middle(a, b), key = cellKey(m[0], m[1]);
      if (!grid.has(key)) grid.set(key, []);
      grid.get(key).push([wayId, a, b, bearing(a, b)]);
    }
  }

  // The nearest half running the other way beside this point, within 40 m.
  function opposite(wayId, [lat, lon], heading) {
    const kx = M_PER_DEG * Math.cos(rad(lat));
    const cy = Math.floor(lat / CELL), cx = Math.floor(lon / CELL);
    let best = null;
    for (let y = cy - 1; y <= cy + 1; y++) {
      for (let x = cx - 2; x <= cx + 2; x++) {
        for (const [other, a, b, brg] of grid.get(`${y},${x}`) || []) {
          if (other === wayId || Math.abs(mod(heading - brg + 180, 360) - 180) < 140) continue;
          const ax = (a[1] - lon) * kx, ay = (a[0] - lat) * M_PER_DEG;
          const vx = (b[1] - a[1]) * kx, vy = (b[0] - a[0]) * M_PER_DEG;
          const ll = vx * vx + vy * vy;
          if (ll === 0) continue;
          const t = Math.max(0, Math.min(1, -(ax * vx + ay * vy) / ll));
          const east = ax + t * vx, north = ay + t * vy;
          if (Math.abs(east * vx + north * vy) / Math.sqrt(ll) > 8) continue;   // ahead or behind, not beside
          const d = Math.hypot(east, north);
          if (d <= 40 && (!best || d < best.d)) best = { d, other, east, north, heading: brg };
        }
      }
    }
    return best;
  }

  const narrow = new Set();
  for (const [wayId, pts] of sides) {
    const gaps = [];
    for (let i = 1; i < pts.length; i++) {
      const found = opposite(wayId, middle(pts[i - 1], pts[i]), bearing(pts[i - 1], pts[i]));
      if (found) gaps.push(found.d);
    }
    gaps.sort((a, b) => a - b);
    if (gaps.length && gaps[Math.floor(gaps.length / 2)] <= MEDIAN_M) narrow.add(wayId);
  }

  // Does this half carry the line here? null if it stands alone.
  function beside(wayId, point, heading) {
    const found = opposite(wayId, point, heading);
    if (!found || found.d > MEDIAN_M + 3 || !narrow.has(found.other)) return null;
    const axis = mod(heading + (mod(found.heading + 180 - heading + 180, 360) - 180) / 2, 360);
    return { carries: axis >= 20 && axis < 200, ...found };     // true for exactly one of the two halves
  }

  const out = new Map();
  for (const [wayId, pts] of sides) {
    const moved = pts.slice(), hidden = new Set();
    if (narrow.has(wayId)) {
      const last = pts.length - 1;
      pts.forEach((p, k) => {
        const found = beside(wayId, p, bearing(pts[Math.max(0, k - 1)], pts[Math.min(last, k + 1)]));
        if (found && found.carries) {
          moved[k] = [p[0] + found.north / 2 / M_PER_DEG, p[1] + found.east / 2 / (M_PER_DEG * Math.cos(rad(p[0])))];
        }
      });
      for (let i = 0; i < last; i++) {
        const found = beside(wayId, middle(pts[i], pts[i + 1]), bearing(pts[i], pts[i + 1]));
        if (found && !found.carries) hidden.add(i);
      }
    }
    out.set(wayId, [moved, hidden]);
  }
  standIn(sides, out);
  return out;
}

/** A safety net, so merging can never wipe a street off the map: a piece stays hidden only if a
 *  visible piece going the other way really is right beside it. */
function standIn(sides, out) {
  const shown = new Map();
  const show = (a, b) => {
    const key = cellKey(...middle(a, b));
    if (!shown.has(key)) shown.set(key, []);
    shown.get(key).push([a, b, bearing(a, b)]);
  };
  for (const [pts, hidden] of out.values()) {
    for (let i = 0; i + 1 < pts.length; i++) if (!hidden.has(i)) show(pts[i], pts[i + 1]);
  }
  const covered = ([lat, lon], heading) => {
    const cy = Math.floor(lat / CELL), cx = Math.floor(lon / CELL);
    for (let y = cy - 1; y <= cy + 1; y++) {
      for (let x = cx - 2; x <= cx + 2; x++) {
        for (const [a, b, brg] of shown.get(`${y},${x}`) || []) {
          if (Math.abs(mod(heading - brg + 180, 360) - 180) < 135) continue;
          const { d, along } = offset([lat, lon], a, b);
          if (d <= MEDIAN_M + 3 && along <= 8) return true;
        }
      }
    }
    return false;
  };
  for (const [wayId, pts] of sides) {
    const [moved, hidden] = out.get(wayId);
    for (const i of [...hidden].sort((a, b) => a - b)) {
      if (covered(middle(pts[i], pts[i + 1]), bearing(pts[i], pts[i + 1]))) continue;
      hidden.delete(i);
      show(moved[i], moved[i + 1]);
    }
  }
}

/** How far a point is from the piece a-b, and how far past either end of it (metres).
 *  kx: metres per degree of longitude there, if already known. */
function offset([lat, lon], a, b, kx = M_PER_DEG * Math.cos(rad(lat))) {
  const ax = (a[1] - lon) * kx, ay = (a[0] - lat) * M_PER_DEG;
  const vx = (b[1] - a[1]) * kx, vy = (b[0] - a[0]) * M_PER_DEG;
  const ll = vx * vx + vy * vy;
  const free = ll === 0 ? 0 : -(ax * vx + ay * vy) / ll;
  const t = Math.max(0, Math.min(1, free));
  return { d: Math.hypot(ax + t * vx, ay + t * vy), along: Math.abs(free - t) * Math.sqrt(ll) };
}

/** [key, points] for each stretch of pieces sharing a key. Pieces keyed null are left out. */
export function runs(points, keys) {
  const out = [];
  let start = 0;
  for (let i = 1; i <= keys.length; i++) {
    if (i === keys.length || keys[i] !== keys[start]) {
      if (keys[start] !== null) out.push([keys[start], points.slice(start, i + 1)]);
      start = i;
    }
  }
  return out;
}

const sameRoad = (old, name, pts, lengths, alias) =>
  old.name === name && old.pts.length === pts.length &&
  old.lengths.every((v, i) => v === lengths[i]) &&
  old.pts.every((p, i) => p[0] === pts[i][0] && p[1] === pts[i][1]) &&
  old.alias.size === alias.size && [...alias].every(([i, to]) => String(old.alias.get(i)) === String(to));

/** All downloaded roads, cut into pieces, searchable by location.
 *  A piece of length 0 is not drawn or counted. It is either hidden outright (the other side of a
 *  street does its job) or folded: a path beside a road, where running it counts the road. */
export class RoadIndex {
  constructor() {
    this.ways = new Map();    // way id -> {name, kind, pts, lengths, alias, box: [south, west, north, east]}
    this.grid = new Map();    // cell -> [[way counted, piece counted, a, b, heading, way drawn here, others counted]]
  }

  add(wayId, name, coords, kind = "road") {
    if (this.ways.has(wayId) || coords.length < 2) return;
    this.put(wayId, name, splitWay(coords));
    this.ways.get(wayId).kind = kind;
  }

  /** Store or replace a road already cut into pieces. True if anything changed.
   *  alias: piece number -> [[way id, piece number], ...] that a folded piece counts as (maybe none). */
  put(wayId, name, pts, hidden = new Set(), alias = new Map()) {
    const lengths = [];
    for (let i = 1; i < pts.length; i++) {
      lengths.push(hidden.has(i - 1) || alias.has(i - 1) ? 0 : distM(pts[i - 1], pts[i]));
    }
    const old = this.ways.get(wayId);
    if (old) {
      if (sameRoad(old, name, pts, lengths, alias)) return false;
      const cells = new Set();
      for (let i = 1; i < old.pts.length; i++) cells.add(cellKey(...middle(old.pts[i - 1], old.pts[i])));
      for (const key of cells) {
        if (this.grid.has(key)) this.grid.set(key, this.grid.get(key).filter(item => item[5] !== wayId));
      }
    }
    let s = 90, w = 180, n = -90, e = -180;
    for (const [lat, lon] of pts) {
      s = Math.min(s, lat); n = Math.max(n, lat); w = Math.min(w, lon); e = Math.max(e, lon);
    }
    this.ways.set(wayId, { name, kind: old?.kind || "road", pts, lengths, alias, box: [s, w, n, e] });
    for (let i = 0; i < lengths.length; i++) {
      const to = alias.get(i)?.length ? alias.get(i) : null;
      if (!lengths[i] && !to) continue;
      const a = pts[i], b = pts[i + 1], key = cellKey(...middle(a, b));
      if (!this.grid.has(key)) this.grid.set(key, []);
      this.grid.get(key).push(to ? [to[0][0], to[0][1], a, b, bearing(a, b), wayId, to.slice(1)]
        : [wayId, i, a, b, bearing(a, b), wayId]);
    }
    return true;
  }

  /** The nearest visible piece of one of these kinds of way within reach of a point.
   *  heading null: any direction will do. */
  beside(point, heading, kinds, reach, skip) {
    const [lat, lon] = point;
    const kx = M_PER_DEG * Math.cos(rad(lat));
    const ny = Math.ceil((reach + PIECE_M / 2) / (CELL * M_PER_DEG));
    const nx = Math.ceil((reach + PIECE_M / 2) / (CELL * Math.max(kx, 1000)));
    const cy = Math.floor(lat / CELL), cx = Math.floor(lon / CELL);
    let best = null, bestD = reach;
    for (let y = cy - ny; y <= cy + ny; y++) {
      for (let x = cx - nx; x <= cx + nx; x++) {
        for (const [wayId, i, a, b, brg, owner] of this.grid.get(`${y},${x}`) || []) {
          if (wayId !== owner || !kinds.has(this.ways.get(wayId).kind)) continue;
          if (heading !== null && angleBetween(heading, brg) > ALONGSIDE_DEG) continue;
          const { d, along } = offset(point, a, b, kx);
          if (along <= 8 && d <= bestD && !skip?.(wayId, i)) { best = [wayId, i]; bestD = d; }
        }
      }
    }
    return best;
  }

  /** Fold paths that run beside a road (or a walking path beside a bikeway) into it, so the pair
   *  is drawn and counted once. Returns the ids of the ways that changed.
   *  fresh: the ways that are new or have moved, to look only near them; null looks everywhere. */
  consolidate(fresh = null) {
    const near = new Set();         // squares of about 100 m around anything fresh
    const square = ([lat, lon], dy = 0, dx = 0) => `${Math.floor(lat * 1000) + dy},${Math.floor(lon * 1000) + dx}`;
    const mark = id => {
      for (const p of this.ways.get(id)?.pts || []) {
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) near.add(square(p, dy, dx));
      }
    };
    for (const id of fresh || []) mark(id);
    const isPath = way => way.kind === "bike" || way.kind === "walk";
    const due = new Set();          // the paths to look at again
    const collect = () => {
      for (const [id, way] of this.ways) {
        if (isPath(way) && (!fresh || way.pts.some(p => near.has(square(p))))) due.add(id);
      }
    };
    collect();
    if (fresh) {                    // a bikeway looked at again may change what walks beside it
      for (const id of [...due]) if (this.ways.get(id).kind === "bike") mark(id);
      collect();
    }

    const plans = new Map();        // way id -> alias
    const fold = (kinds, into, reach, taken) => {
      for (const id of due) {
        const way = this.ways.get(id);
        if (!kinds.has(way.kind)) continue;
        const alias = plans.get(id) || new Map();
        const { pts } = way, count = pts.length - 1;
        const long = pts.slice(1).map((b, i) => distM(pts[i], b));
        const total = long.reduce((t, v) => t + v, 0);
        const found = long.map((_, i) => {
          if (alias.has(i)) return null;
          const a = pts[i], b = pts[i + 1], heading = bearing(a, b);
          const main = this.beside(middle(a, b), heading, into, reach, taken);
          if (!main) return null;
          const ends = [a, b].map(p => this.beside(p, heading, into, reach, taken)).filter(Boolean);
          return [...new Map([main, ...ends].map(t => [String(t), t])).values()];
        });
        // keep only the stretches long enough to be a path running alongside, not one crossing over
        const most = found.reduce((t, to, i) => t + (to ? long[i] : 0), 0) >= 0.6 * total;
        if (most) {                     // a path that mostly follows the road may bend further out
          found.forEach((to, i) => {
            if (to || alias.has(i)) return;
            const far = this.beside(middle(pts[i], pts[i + 1]), bearing(pts[i], pts[i + 1]), into, reach * 1.5, taken);
            if (far) found[i] = [far];
          });
        }
        for (let i = 0, j; i < count; i = j) {
          let run = 0;
          for (j = i; j < count && !found[j] === !found[i]; j++) run += long[j];
          if (found[i] && (most || run >= ALONGSIDE_RUN_M)) for (let k = i; k < j; k++) alias.set(k, found[k]);
        }
        // short scraps (kinks in a folded path, little links to the road) are hidden and count nothing
        if (alias.size || total <= LEFTOVER_M) {
          for (let i = 0, j; i < count; i = j) {
            let run = 0;
            for (j = i; j < count && alias.has(j) === alias.has(i); j++) run += long[j];
            if (alias.has(i) || run > LEFTOVER_M) continue;
            const scrap = [];
            for (let k = i; k < j; k++) scrap.push(this.beside(middle(pts[k], pts[k + 1]), null, into, reach, taken));
            if (scrap.every(Boolean)) scrap.forEach((_, k) => alias.set(i + k, []));
          }
        }
        if (alias.size) plans.set(id, alias);
      }
    };
    fold(new Set(["bike", "walk"]), new Set(["road", "service"]), ALONGSIDE_M);
    fold(new Set(["walk"]), new Set(["bike"]), PAIRED_M, (id, i) => plans.get(id)?.has(i));

    const changed = new Set();
    for (const id of due) {
      const way = this.ways.get(id);
      if (this.put(id, way.name, way.pts, new Set(), plans.get(id) || new Map())) changed.add(id);
    }
    return changed;
  }

  nearest(lat, lon, heading) {
    const kx = M_PER_DEG * Math.cos(rad(lat));
    const reach = MATCH_M + PIECE_M / 2;
    const ny = Math.ceil(reach / (CELL * M_PER_DEG));
    const nx = Math.ceil(reach / (CELL * Math.max(kx, 1000)));
    const cy = Math.floor(lat / CELL), cx = Math.floor(lon / CELL);
    let best = null, bestScore = 1e9;
    for (let y = cy - ny; y <= cy + ny; y++) {
      for (let x = cx - nx; x <= cx + nx; x++) {
        for (const [wayId, i, a, b, brg, , more] of this.grid.get(`${y},${x}`) || []) {
          const turn = angleBetween(heading, brg);
          if (turn > MATCH_DEG) continue;
          const ax = (a[1] - lon) * kx, ay = (a[0] - lat) * M_PER_DEG;
          const vx = (b[1] - a[1]) * kx, vy = (b[0] - a[0]) * M_PER_DEG;
          const ll = vx * vx + vy * vy;
          const t = ll === 0 ? 0 : Math.max(0, Math.min(1, -(ax * vx + ay * vy) / ll));
          const d = Math.hypot(ax + t * vx, ay + t * vy);
          const score = d + turn * 0.1;
          if (d <= MATCH_M && score < bestScore) { best = more ? [[wayId, i], ...more] : [[wayId, i]]; bestScore = score; }
        }
      }
    }
    return best;
  }

  /** What this GPS track ran along: {way id: [piece numbers]}. */
  match(points) {
    const hits = new Map();
    for (const seg of resample(points)) {
      const last = seg.length - 1;
      seg.forEach(([lat, lon], i) => {
        const a = seg[Math.max(0, i - 2)], b = seg[Math.min(last, i + 2)];
        if (a[0] === b[0] && a[1] === b[1]) return;
        for (const [way, piece] of this.nearest(lat, lon, bearing(a, b)) || []) {
          if (!hits.has(way)) hits.set(way, new Set());
          hits.get(way).add(piece);
        }
      });
    }
    return Object.fromEntries([...hits].map(([way, pieces]) => [way, [...pieces].sort((a, b) => a - b)]));
  }

  /** Close short holes on the touched roads. covered: Map way id -> Set. Returns [way, piece] added. */
  fillGaps(covered, touched) {
    const added = [];
    for (const wayId of touched) {
      const have = covered.get(wayId), lengths = this.ways.get(wayId).lengths;
      const idxs = [...have].sort((a, b) => a - b);
      const sum = (from, to) => { let t = 0; for (let i = from; i < to; i++) t += lengths[i]; return t; };
      const extra = [];
      const range = (from, to) => { for (let i = from; i < to; i++) extra.push(i); };
      for (let k = 1; k < idxs.length; k++) {
        const a = idxs[k - 1], b = idxs[k];
        if (b - a > 1 && sum(a + 1, b) <= GAP_M) range(a + 1, b);
      }
      if (idxs.reduce((t, i) => t + lengths[i], 0) >= GAP_M) {    // finish off road ends
        if (sum(0, idxs[0]) <= GAP_M / 2) range(0, idxs[0]);
        if (sum(idxs[idxs.length - 1] + 1, lengths.length) <= GAP_M / 2) range(idxs[idxs.length - 1] + 1, lengths.length);
      }
      for (const i of extra) { have.add(i); added.push([wayId, i]); }
    }
    return added;
  }
}

/** Join lines that meet end to end (a street is often mapped one block at a time). */
export function chain(lines) {
  const key = p => `${p[0]},${p[1]}`;
  const ends = new Map();
  lines.forEach((line, i) => {
    for (const point of [line[0], line[line.length - 1]]) {
      if (!ends.has(key(point))) ends.set(key(point), []);
      ends.get(key(point)).push(i);
    }
  });
  const used = new Set(), out = [];
  lines.forEach((line, i) => {
    if (used.has(i)) return;
    used.add(i);
    let path = [...line];
    for (let turn = 0; turn < 2; turn++) {      // grow one end, turn round, grow the other
      for (;;) {
        const end = key(path[path.length - 1]);
        const j = (ends.get(end) || []).find(n => !used.has(n));
        if (j === undefined) break;
        used.add(j);
        const other = lines[j];
        const forward = key(other[0]) === end ? other : [...other].reverse();
        for (let n = 1; n < forward.length; n++) path.push(forward[n]);
      }
      path.reverse();
    }
    out.push(path);
  });
  return out;
}

/** Drop points that lie on a straight stretch. */
export function corners(line) {
  const out = [line[0]];
  for (let i = 1; i + 1 < line.length; i++) {
    const point = line[i], after = line[i + 1];
    if (angleBetween(bearing(out[out.length - 1], point), bearing(point, after)) > 2) out.push(point);
  }
  out.push(line[line.length - 1]);
  return out;
}

/** Many small outlines (lists of edges), indexed so that lookups stay fast. */
export class Outlines {
  static SQUARE = 0.002;      // index square, degrees

  constructor(outlines) {
    this.grid = new Map();
    const size = Outlines.SQUARE;
    for (const edges of outlines) {
      if (!edges.length) continue;
      let s = 90, w = 180, n = -90, e = -180;
      for (const edge of edges) {
        for (const [lat, lon] of edge) {
          s = Math.min(s, lat); n = Math.max(n, lat); w = Math.min(w, lon); e = Math.max(e, lon);
        }
      }
      const item = { s, w, n, e, edges };
      for (let y = Math.floor(s / size); y <= Math.floor(n / size); y++) {
        for (let x = Math.floor(w / size); x <= Math.floor(e / size); x++) {
          const key = `${y},${x}`;
          if (!this.grid.has(key)) this.grid.set(key, []);
          this.grid.get(key).push(item);
        }
      }
    }
  }

  contains(lat, lon) {
    const key = `${Math.floor(lat / Outlines.SQUARE)},${Math.floor(lon / Outlines.SQUARE)}`;
    for (const { s, w, n, e, edges } of this.grid.get(key) || []) {
      if (lat < s || lat > n || lon < w || lon > e) continue;
      let inside = false;
      for (const [p, q] of edges) {
        if ((p[0] > lat) !== (q[0] > lat) && lon < p[1] + (lat - p[0]) / (q[0] - p[0]) * (q[1] - p[1])) inside = !inside;
      }
      if (inside) return true;
    }
    return false;
  }

  /** Is more than half of this line, by length, inside one of the outlines? */
  mostlyInside(coords) {
    let inside = 0, total = 0;
    for (let i = 1; i < coords.length; i++) {
      const a = coords[i - 1], b = coords[i], length = distM(a, b);
      total += length;
      if (this.contains((a[0] + b[0]) / 2, (a[1] + b[1]) / 2)) inside += length;
    }
    return inside > total / 2;
  }
}

/** A GeoJSON Polygon or MultiPolygon (coordinates are lon, lat). */
export class Area {
  constructor(geojson) {
    let polys;
    if (geojson.type === "Polygon") polys = [geojson.coordinates];
    else if (geojson.type === "MultiPolygon") polys = geojson.coordinates;
    else throw new Error("That place has no outline. Draw it on the map instead.");
    this.rings = polys.flatMap(poly => poly.map(ring => ring.map(p => [p[1], p[0]])));
    let s = 90, w = 180, n = -90, e = -180;
    for (const ring of this.rings) {
      for (const [lat, lon] of ring) {
        s = Math.min(s, lat); n = Math.max(n, lat); w = Math.min(w, lon); e = Math.max(e, lon);
      }
    }
    this.bbox = [s, w, n, e];
    this.band = Math.max((n - s) / 500, 1e-6);
    this.edges = new Map();
    for (const ring of this.rings) {
      ring.forEach((a, i) => {
        const b = ring[(i + 1) % ring.length];
        const lo = Math.min(a[0], b[0]), hi = Math.max(a[0], b[0]);
        for (let k = Math.floor(lo / this.band); k <= Math.floor(hi / this.band); k++) {
          if (!this.edges.has(k)) this.edges.set(k, []);
          this.edges.get(k).push([a, b]);
        }
      });
    }
  }

  contains(lat, lon) {
    const [s, w, n, e] = this.bbox;
    if (lat < s || lat > n || lon < w || lon > e) return false;
    let inside = false;
    for (const [a, b] of this.edges.get(Math.floor(lat / this.band)) || []) {
      if ((a[0] > lat) !== (b[0] > lat) && lon < a[1] + (lat - a[0]) / (b[0] - a[0]) * (b[1] - a[1])) inside = !inside;
    }
    return inside;
  }

  sizeKm2() {
    let total = 0;
    const k = Math.cos(rad((this.bbox[0] + this.bbox[2]) / 2));
    for (const ring of this.rings) {
      let a2 = 0;
      ring.forEach((p, i) => {
        const q = ring[(i + 1) % ring.length];
        a2 += p[1] * q[0] - q[1] * p[0];
      });
      total += Math.abs(a2) / 2 * M_PER_DEG * M_PER_DEG * k;
    }
    return total / 1e6;
  }

  tiles() {
    const [s, w, n, e] = this.bbox;
    const out = new Set();
    for (const ring of this.rings) {
      ring.forEach((a, i) => {
        const b = ring[(i + 1) % ring.length];
        const steps = Math.max(1, Math.ceil(Math.max(Math.abs(b[0] - a[0]), Math.abs(b[1] - a[1])) / (TILE / 2)));
        for (let j = 0; j <= steps; j++) {
          const f = j / steps;
          out.add(tileKey(a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f));
        }
      });
    }
    for (let y = Math.floor(s / TILE); y <= Math.floor(n / TILE); y++) {
      for (let x = Math.floor(w / TILE); x <= Math.floor(e / TILE); x++) {
        if (this.contains((y + 0.5) * TILE, (x + 0.5) * TILE)) out.add(`${y},${x}`);
      }
    }
    return out;
  }
}
