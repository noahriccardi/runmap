// A small slippy map on a canvas: OpenStreetMap tiles with line layers on top.
// Written here so the site needs no outside libraries.

// Background picture sources. `max` is the closest zoom each one has tiles for.
const TILES = {
  street: { max: 19, url: (z, x, y) => `https://tile.openstreetmap.org/${z}/${x}/${y}.png` },
  satellite: { max: 16, url: (z, x, y) =>
    `https://basemap.nationalmap.gov/arcgis/rest/services/USGSImageryOnly/MapServer/tile/${z}/${y}/${x}` },
};

export class SlippyMap {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d");
    this.zoom = 3;
    this.center = this.project(39.8, -98.6);   // world coordinates, 0..1
    this.tiles = new Map();
    this.layers = [];                          // {lines, color, width, alpha}
    this.base = [["street", 0.55]];            // background pictures: [source, opacity]
    this.labels = [];                          // [{name, line}], drawn over everything
    this.onmove = () => {};
    this.onclick = null;
    this.pointers = new Map();
    this.bind();
    new ResizeObserver(() => this.resize()).observe(canvas);
  }

  project(lat, lon) {
    const s = Math.sin(lat * Math.PI / 180);
    return [(lon + 180) / 360, 0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)];
  }
  unproject([x, y]) {
    return [Math.atan(Math.sinh(Math.PI * (1 - 2 * y))) * 180 / Math.PI, x * 360 - 180];
  }
  scale() { return 256 * 2 ** this.zoom; }

  // Screen pixel <-> world coordinate
  toWorld(px, py) {
    const k = this.scale();
    return [this.center[0] + (px - this.width / 2) / k, this.center[1] + (py - this.height / 2) / k];
  }

  bounds() {
    const [n, w] = this.unproject(this.toWorld(0, 0));
    const [s, e] = this.unproject(this.toWorld(this.width, this.height));
    return { s, w, n, e };
  }

  fit([s, w, n, e]) {
    const a = this.project(n, w), b = this.project(s, e);
    const span = Math.max((b[0] - a[0]) / Math.max(this.width - 60, 100),
                          (b[1] - a[1]) / Math.max(this.height - 60, 100), 1e-9);
    this.zoom = Math.min(16, Math.max(2, Math.log2(1 / (256 * span))));
    this.center = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
    this.moved();
  }

  setZoom(z, px = this.width / 2, py = this.height / 2) {
    const before = this.toWorld(px, py);
    this.zoom = Math.min(19, Math.max(2, z));
    const after = this.toWorld(px, py);
    this.center = [this.center[0] + before[0] - after[0], this.center[1] + before[1] - after[1]];
    this.moved();
  }

  moved() {
    this.draw();
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.onmove(), 250);
  }

  resize() {
    const ratio = window.devicePixelRatio || 1;
    this.width = this.canvas.clientWidth;
    this.height = this.canvas.clientHeight;
    this.canvas.width = this.width * ratio;
    this.canvas.height = this.height * ratio;
    this.ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    this.moved();
  }

  tile(source, z, x, y) {
    const key = `${source}/${z}/${x}/${y}`;
    let img = this.tiles.get(key);
    if (!img) {
      img = new Image();
      img.onload = () => this.draw();
      img.src = TILES[source].url(z, x, y);
      this.tiles.set(key, img);
      if (this.tiles.size > 600) this.tiles.delete(this.tiles.keys().next().value);
    }
    return img;
  }

  paintTiles(source, alpha) {
    const z = Math.min(TILES[source].max, Math.round(this.zoom)), n = 2 ** z;
    const k = this.scale(), size = k / n;
    const [x0, y0] = this.toWorld(0, 0), [x1, y1] = this.toWorld(this.width, this.height);
    this.ctx.globalAlpha = alpha;
    for (let x = Math.floor(x0 * n); x <= Math.floor(x1 * n); x++) {
      for (let y = Math.max(0, Math.floor(y0 * n)); y <= Math.min(n - 1, Math.floor(y1 * n)); y++) {
        const img = this.tile(source, z, ((x % n) + n) % n, y);
        if (img.complete && img.naturalWidth) {
          this.ctx.drawImage(img, (x / n - x0) * k, (y / n - y0) * k, size + 0.5, size + 0.5);
        }
      }
    }
  }

  draw() {
    if (this.queued) return;
    this.queued = true;
    requestAnimationFrame(() => { this.queued = false; this.paint(); });
  }

  paint() {
    const { ctx } = this;
    ctx.clearRect(0, 0, this.width, this.height);
    for (const [source, alpha] of this.base) this.paintTiles(source, alpha);
    const [x0, y0] = this.toWorld(0, 0);
    const k = this.scale();
    const widen = Math.min(1.5, Math.max(0.45, (this.zoom - 9) / 6));
    ctx.lineCap = ctx.lineJoin = "round";
    for (const layer of this.layers) {
      ctx.globalAlpha = layer.alpha ?? 1;
      ctx.strokeStyle = layer.color;
      ctx.lineWidth = layer.width * widen;
      ctx.beginPath();
      for (const line of layer.lines) {
        line.forEach(([wx, wy], i) => {
          const px = (wx - x0) * k, py = (wy - y0) * k;
          if (i) ctx.lineTo(px, py); else ctx.moveTo(px, py);
        });
      }
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
    this.paintLabels(x0, y0, k);
  }

  // Street names along their streets, white with a dark edge, never overlapping.
  paintLabels(x0, y0, k) {
    const { ctx } = this;
    ctx.font = "600 12px system-ui, -apple-system, sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    const boxes = [], placed = [];
    for (const { name, line } of this.labels) {
      const pts = line.map(([wx, wy]) => [(wx - x0) * k, (wy - y0) * k]);
      const along = [0];
      for (let i = 1; i < pts.length; i++) {
        along.push(along[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
      }
      const length = along[along.length - 1], width = ctx.measureText(name).width;
      if (length < width + 8) continue;
      const at = d => {                          // the point d pixels along the street
        let i = 1;
        while (i < along.length - 1 && along[i] < d) i++;
        const f = (d - along[i - 1]) / (along[i] - along[i - 1] || 1);
        return [pts[i - 1][0] + (pts[i][0] - pts[i - 1][0]) * f, pts[i - 1][1] + (pts[i][1] - pts[i - 1][1]) * f];
      };
      for (let step = 0; step * 40 <= length; step++) {
        // try the middle first, then either side of it
        const d = length / 2 + (step % 2 ? 1 : -1) * Math.ceil(step / 2) * 40;
        if (d - width / 2 < 0 || d + width / 2 > length) continue;
        const a = at(d - width / 2), b = at(d + width / 2), m = at(d);
        const x = (a[0] + b[0]) / 2, y = (a[1] + b[1]) / 2;
        if (x < 0 || y < 0 || x > this.width || y > this.height) continue;
        if (Math.hypot(m[0] - x, m[1] - y) > 7) continue;                 // too bendy here
        if (placed.some(p => p.name === name && Math.hypot(p.x - x, p.y - y) < 350)) continue;
        let angle = Math.atan2(b[1] - a[1], b[0] - a[0]);
        if (angle > Math.PI / 2) angle -= Math.PI;                        // keep text upright
        else if (angle < -Math.PI / 2) angle += Math.PI;
        const cos = Math.abs(Math.cos(angle)), sin = Math.abs(Math.sin(angle));
        const box = { x, y, w: cos * width + sin * 14 + 6, h: sin * width + cos * 14 + 6 };
        if (boxes.some(o => Math.abs(o.x - x) < (o.w + box.w) / 2 && Math.abs(o.y - y) < (o.h + box.h) / 2)) continue;
        boxes.push(box);
        placed.push({ name, x, y });
        ctx.save();
        ctx.translate(x, y);
        ctx.rotate(angle);
        ctx.lineWidth = 3.5;
        ctx.strokeStyle = "rgba(0,0,0,.85)";
        ctx.strokeText(name, 0, 0);
        ctx.fillStyle = "#ffffff";
        ctx.fillText(name, 0, 0);
        ctx.restore();
      }
    }
  }

  // Convert [lat, lon] lines once, so redraws stay fast.
  prepare(lines) { return lines.map(line => line.map(p => this.project(p[0], p[1]))); }

  bind() {
    const c = this.canvas;
    const at = e => { const r = c.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
    let travelled = 0;
    c.addEventListener("pointerdown", e => {
      c.setPointerCapture(e.pointerId);
      this.pointers.set(e.pointerId, at(e));
      if (this.pointers.size === 1) travelled = 0;
    });
    c.addEventListener("pointermove", e => {
      if (!this.pointers.has(e.pointerId)) return;
      const old = [...this.pointers.values()];
      const prev = this.pointers.get(e.pointerId), now = at(e);
      this.pointers.set(e.pointerId, now);
      const cur = [...this.pointers.values()];
      travelled += Math.abs(now[0] - prev[0]) + Math.abs(now[1] - prev[1]);
      if (cur.length === 2) {                  // pinch
        const gap = p => Math.hypot(p[0][0] - p[1][0], p[0][1] - p[1][1]);
        this.setZoom(this.zoom + Math.log2(gap(cur) / gap(old)),
                     (cur[0][0] + cur[1][0]) / 2, (cur[0][1] + cur[1][1]) / 2);
      } else {
        const k = this.scale();
        this.center = [this.center[0] - (now[0] - prev[0]) / k, this.center[1] - (now[1] - prev[1]) / k];
        this.moved();
      }
    });
    const up = e => {
      if (this.pointers.delete(e.pointerId) && e.type === "pointerup" && travelled < 5 && this.onclick) {
        this.onclick(this.unproject(this.toWorld(...at(e))));
      }
    };
    c.addEventListener("pointerup", up);
    c.addEventListener("pointercancel", up);
    c.addEventListener("wheel", e => {
      e.preventDefault();
      this.setZoom(this.zoom - e.deltaY * (e.deltaMode ? 0.05 : 0.003), ...at(e));
    }, { passive: false });
    c.addEventListener("dblclick", e => { if (!this.onclick) this.setZoom(this.zoom + 1, ...at(e)); });
  }
}
