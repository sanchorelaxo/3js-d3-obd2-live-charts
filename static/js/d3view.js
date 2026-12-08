// d3view.js: the D3 (SVG) renderer behind the ?render=d3 flag.
//
// A ridgeline / joyplot: one filled ridge per recorded session, where x is the
// signal value in its own units (rpm, km/h, %), y is a kernel density estimate
// over that session's samples, and the rows are stacked with overlap so each
// ridge's peak intrudes into the row above. This replaces the old oblique
// fake-3D stack of polygons, which read as mud.
//
// It is the drop-in sibling of dashboard.js's TerrainVisualizer: the same
// surface DataManager drives (build/update/trim/setRange/invalidate), and
// app.js picks one or the other from the ?render= flag. Fill color comes from
// the session's mean value through the shared heightToColor ramp, so a drive
// maps to the same blue-to-red color family in both renderers.
//
// d3 is loaded as a global (a plain vendored <script> in index.html), so this
// module has no ESM import of it and tests/test_d3view.mjs can load the pure
// math in d3project.js without touching the DOM or three.js. The density
// estimate, the row layout and the label formatting all live in d3project.js.

import {
  GRID_POINTS,
  OVERLAP,
  bandwidthFor,
  densityGrid,
  disambiguateLabels,
  estimateDensity,
  meanColor,
  meanOf,
  normaliseHeight,
  rgbString,
  ridgeLayout,
  ridgeOpacity,
  sessionLabel,
  sharedDensityPeak,
  sortNewestFirst,
} from './d3project.js';
import { fitDomain } from './domain.js';

const d3 = globalThis.d3;

const BG = '#070b12';
const AXIS = '#1b2942';
const GRID = '#121a29';
const TEXT = '#7f92ad';
const EDGE = '#e8f0fb'; // thin bright top edge of each filled ridge
const BASELINE = '#142230'; // faint per-row baseline
const LABEL = '#cfe3ff';
const LABEL_MUTED = '#8aa2c0';

// The x domain is fitted to the visible samples by the shared fitDomain (see
// domain.js) with this padding either side of the span, then rounded to nice
// ticks; the full sensor range is only an outer clamp. three.js uses the very
// same fitDomain for height and color, so both renderers read one domain.
const FIT_PADDING = 0.04;

// A thin gutter at the top (the top ridge's peak clears the edge by its
// height) and above the x axis (the bottom ridge never touches the axis line).
const TOP_CLEAR = 12;
const BOTTOM_CLEAR = 10;

export class D3Visualizer {
  constructor(container, options = {}) {
    this.container = container;
    // Left margin is wide enough for a "HH:MM 60 live #2" label at 11px mono.
    this.margin = { top: 16, right: 20, bottom: 26, left: 104 };
    this.range = options.range ?? { min: 0, max: 1 };
    // id -> { id, startedAt, values: number[] }
    this.slices = new Map();
    this.liveId = null;
    this._svg = null;
    // The fitted x domain, recomputed only when the set of sessions changes
    // (build/remove/trim/setRange/clear), not on every live tick.
    this._domain = null;
    this._domainDirty = true;
    this._rowHeightPx = 0;
    this._maxRidgePx = 0;
    this._build();
    this._onResize = () => this._render();
    if (typeof window !== 'undefined') window.addEventListener('resize', this._onResize);
  }

  // The same hook TerrainVisualizer exposes so app.js and DataManager do not
  // special-case the renderer. D3 draws synchronously in build/update/trim/
  // setRange, so invalidate() just forwards the repaint request (a no-op here).
  invalidate() {
    if (typeof this.onInvalidate === 'function') this.onInvalidate();
  }

  setRange(range) {
    if (!range) return;
    const { min, max } = range;
    if (Number.isFinite(min) && Number.isFinite(max) && max > min) {
      this.range = { min, max };
      this._domainDirty = true;
      this._render();
    }
  }

  build({ id, startedAt, values = [] }) {
    if (this.slices.has(id)) return this.update(id, values);
    this.slices.set(id, { id, startedAt, values: values ? [...values] : [] });
    this._domainDirty = true;
    this._render();
    return this.slices.get(id);
  }

  update(id, values) {
    const slice = this.slices.get(id);
    if (!slice) return this.build({ id, values });
    slice.values = values ? [...values] : [];
    // A live slice just grew, so the fitted domain may need to widen. It is
    // cheap to refit at these sizes, so recompute rather than settle on a
    // stale axis (no timer).
    this._domainDirty = true;
    this._render();
    return slice;
  }

  remove(id) {
    if (!this.slices.has(id)) return false;
    this.slices.delete(id);
    this._domainDirty = true;
    this._render();
    return true;
  }

  // Drop the oldest sessions (smallest start time, i.e. the top rows) until the
  // stack fits. A missing start time is the open recording, so it is newest and
  // is never the first to go.
  trim(max) {
    const limit = Math.max(1, Math.floor(Number(max) || 0));
    let dropped = 0;
    while (this.slices.size > limit) {
      const rows = sortNewestFirst([...this.slices.values()]);
      const oldest = rows[rows.length - 1];
      if (!oldest) break;
      this.remove(oldest.id);
      dropped += 1;
    }
    return dropped;
  }

  // The recording the DataManager currently has open; drives the "live" label.
  setLive(id) {
    this.liveId = id ?? null;
    this._render();
  }

  clear() {
    this.slices.clear();
    this._domainDirty = true;
    this._render();
  }

  get layerCount() {
    return this.slices.size;
  }

  // How many DOM nodes the current chart has, for the browser check to eyeball.
  get nodeCount() {
    return this._svg ? this._svg.node().querySelectorAll('*').length : 0;
  }

  // How many filled ridges are currently drawn (one per session).
  get ridgeCount() {
    return this._svg ? this._svg.node().querySelectorAll('.ridge-area').length : 0;
  }

  // The parity hook both renderers expose so app.js can hand a browser check
  // one window.dashboard.debug() that answers the same questions in either
  // mode. Everything is read back from what this renderer actually drew: the
  // fitted domain it is mapping values through, the draw order, the per-session
  // stats and the fill color, and the largest ridge peak as a fraction of the
  // row height.
  debug() {
    const domain = this._domain
      ? { min: this._domain.min, max: this._domain.max }
      : { min: this.range.min, max: this.range.max };
    const rows = sortNewestFirst([...this.slices.values()]);
    const sessions = rows.map((slice) => {
      const values = slice.values || [];
      let n = 0;
      let min = Infinity;
      let max = -Infinity;
      for (const value of values) {
        if (typeof value === 'number' && Number.isFinite(value)) {
          n += 1;
          if (value < min) min = value;
          if (value > max) max = value;
        }
      }
      const mean = meanOf(values);
      const color = rgbString(meanColor(values, domain));
      return {
        id: slice.id,
        n,
        min: n ? min : null,
        max: n ? max : null,
        mean,
        color,
      };
    });
    const maxFraction = this._rowHeightPx > 0
      ? this._maxRidgePx / this._rowHeightPx
      : 0;
    return {
      renderer: 'd3',
      domain,
      order: rows.map((slice) => slice.id),
      sessions,
      heights: { maxFraction },
    };
  }

  // -- rendering ----------------------------------------------------------

  _build() {
    this._svg = d3.select(this.container).append('svg')
      .attr('class', 'd3view')
      .attr('role', 'img')
      .attr('aria-label', 'OBD sessions as a ridgeline density plot');
    this._grid = this._svg.append('g').attr('class', 'grid');
    this._ridges = this._svg.append('g').attr('class', 'ridges');
    this._axes = this._svg.append('g').attr('class', 'axes');
    this._labels = this._svg.append('g').attr('class', 'labels');
    this._hint = this._svg.append('text').attr('class', 'hint');
    this._render();
  }

  _measure() {
    const width = this.container.clientWidth || this.container.parentNode.clientWidth || 960;
    const height = this.container.clientHeight || this.container.parentNode.clientHeight || 540;
    return {
      width,
      height,
      innerW: width - this.margin.left - this.margin.right,
      innerH: height - this.margin.top - this.margin.bottom,
    };
  }

  // The density (and mean/color) for one slice, cached so a live update only
  // recomputes the slice whose values changed; a domain change (signal switch,
  // or a live slice widening the fitted window) invalidates every slice at
  // once. The fill color comes from the session mean via the *fitted* domain,
  // not the sensor range, so a session's hue differs and matches three.js.
  _density(slice, grid, bandwidth, domainKey) {
    if (
      slice._cache
      && slice._cache.for === slice.values
      && slice._cache.key === domainKey
    ) {
      return slice._cache;
    }
    const points = estimateDensity(slice.values, grid, bandwidth);
    const color = rgbString(meanColor(slice.values, this._domain));
    slice._cache = { for: slice.values, key: domainKey, points, color };
    return slice._cache;
  }

  _render() {
    const { width, height, innerW, innerH } = this._measure();
    this.innerW = innerW;
    this.innerH = innerH;
    this._svg.attr('width', width).attr('height', height);

    this._grid.selectAll('*').remove();
    this._ridges.selectAll('*').remove();
    this._axes.selectAll('*').remove();
    this._labels.selectAll('*').remove();
    this._hint.text('').attr('display', 'none');

    // Fit the x domain to the data (min/max over every visible sample, padded,
    // with a minimum span, clamped to the sensor bounds) and round it to nice
    // ticks -- the same fitDomain three.js uses for height and color.
    if (this._domainDirty || !this._domain) {
      const lists = [];
      for (const slice of this.slices.values()) lists.push(slice.values);
      this._domain = fitDomain(lists, this.range, { padding: FIT_PADDING });
    }
    this._domainDirty = false;
    const domain = this._domain;

    // Reserve the top/bottom gutters, then stack the rows in what remains.
    const topClear = TOP_CLEAR;
    const bottomClear = BOTTOM_CLEAR;
    const area = Math.max(1, innerH - topClear - bottomClear);

    const shift = `translate(${this.margin.left}, ${this.margin.top})`;
    const ridgeShift = `translate(${this.margin.left}, ${this.margin.top + topClear})`;
    this._grid.attr('transform', shift);
    this._axes.attr('transform', shift);
    this._ridges.attr('transform', ridgeShift);
    this._labels.attr('transform', ridgeShift);

    // Newest first: rows[0] is the newest session (bottom, painted last).
    const rows = sortNewestFirst([...this.slices.values()]);
    const layout = ridgeLayout(rows.length || 1, area, OVERLAP);
    const ridgeHeight = layout[0].ridgeHeight;

    const x = d3.scaleLinear().domain([domain.min, domain.max]).range([0, innerW]);
    const grid = densityGrid({ min: domain.min, max: domain.max }, GRID_POINTS);
    const bandwidth = bandwidthFor({ min: domain.min, max: domain.max });
    const domainKey = `${domain.min}:${domain.max}`;

    this._drawAxes(x, domain.ticks, innerW, innerH, topClear);

    if (rows.length === 0) {
      this._drawEmpty(innerW, innerH);
      return;
    }

    // A shared density max keeps every ridge on the same y-scale (the gallery's
    // look): the tallest ridge fills the band, the rest stay proportional.
    const caches = rows.map((slice) => this._density(slice, grid, bandwidth, domainKey));
    const peak = sharedDensityPeak(caches.map((cache) => cache.points));

    // Remember the drawn vertical scale so debug() can report the largest
    // ridge peak as a fraction of the row height, computed from the render.
    this._rowHeightPx = ridgeHeight;
    this._maxRidgePx = peak > 0 && rows.length ? ridgeHeight : 0;

    // Draw rows back-to-front (oldest first, newest last) so the newest/live
    // ridge paints over the ones behind it, and fade the back rows for depth.
    for (let i = rows.length - 1; i >= 0; i -= 1) {
      this._drawRidge(rows[i], layout[i], caches[i], x, peak, ridgeHeight, ridgeOpacity(i, rows.length));
    }
    this._drawLabels(rows, layout);
  }

  _drawRidge(slice, slot, cache, x, peak, ridgeHeight, opacity) {
    const baseline = slot.baseline;
    const group = this._ridges.append('g').attr('class', 'ridge').attr('data-id', slice.id);

    // faint per-row baseline across the full width
    group.append('line')
      .attr('class', 'ridge-baseline')
      .attr('x1', 0).attr('x2', x.range()[1])
      .attr('y1', baseline).attr('y2', baseline)
      .attr('stroke', BASELINE)
      .attr('stroke-width', 1);

    const area = d3.area()
      .curve(d3.curveBasis)
      .x((d) => x(d.x))
      .y0(baseline)
      .y1((d) => baseline - normaliseHeight(d.y, peak, ridgeHeight));

    const line = d3.line()
      .curve(d3.curveBasis)
      .x((d) => x(d.x))
      .y((d) => baseline - normaliseHeight(d.y, peak, ridgeHeight));

    // filled ridge, colored by the session's mean value (shared heightToColor),
    // opacity ramped front-to-back
    group.append('path')
      .attr('class', 'ridge-area')
      .attr('d', area(cache.points))
      .attr('fill', cache.color)
      .attr('fill-opacity', opacity)
      .attr('stroke', 'none');

    // thin bright top edge: only over the bump, so the flat zero-density tail
    // does not read as a bright baseline. The faint baseline line above is the
    // only mark across the empty span.
    const edgePoints = cache.points.filter((d) => d.y > 1e-6);
    group.append('path')
      .attr('class', 'ridge-edge')
      .attr('d', line(edgePoints))
      .attr('fill', 'none')
      .attr('stroke', EDGE)
      .attr('stroke-width', 1);
  }

  _drawLabels(rows, layout) {
    // Rows top-to-bottom (oldest first) so the top duplicate keeps no suffix and
    // later same-minute sessions gain #2, #3, ...
    const display = [...rows].reverse();
    const suffixes = disambiguateLabels(display.map((s) => ({ startedAt: s.startedAt })));
    const idToSuffix = new Map();
    display.forEach((slice, idx) => idToSuffix.set(slice.id, suffixes[idx]));

    for (let i = 0; i < rows.length; i += 1) {
      const slice = rows[i];
      const baseline = layout[i].baseline;
      const isLive = slice.id === this.liveId;
      const count = slice.values.length;
      const label = sessionLabel(slice.startedAt, count, isLive)
        + (idToSuffix.get(slice.id) || '');

      this._labels.append('text')
        .attr('x', -8)
        .attr('y', baseline)
        .attr('text-anchor', 'end')
        .attr('dy', '0.32em')
        .attr('fill', isLive ? LABEL : LABEL_MUTED)
        .attr('font-family', 'ui-monospace, Menlo, monospace')
        .attr('font-size', 11)
        .text(label);
    }
  }

  _drawAxes(x, ticks, innerW, innerH, topClear) {
    // vertical gridlines from the x axis, from the top gutter to the axis line
    for (const tick of ticks) {
      this._grid.append('line')
        .attr('x1', x(tick)).attr('x2', x(tick))
        .attr('y1', topClear).attr('y2', innerH)
        .attr('stroke', GRID)
        .attr('stroke-width', 1);
    }

    const xAxis = this._axes.append('g')
      .attr('class', 'x-axis')
      .attr('transform', `translate(0, ${innerH})`);
    xAxis.call(d3.axisBottom(x).tickValues(ticks).tickSize(6));
    xAxis.selectAll('.domain').attr('stroke', AXIS);
    xAxis.selectAll('.tick line').attr('stroke', AXIS);
    xAxis.selectAll('.tick text').attr('fill', TEXT).attr('font-size', 10);
  }

  _drawEmpty(innerW, innerH) {
    this._hint.attr('display', null)
      .attr('x', innerW / 2)
      .attr('y', innerH / 2)
      .attr('text-anchor', 'middle')
      .attr('fill', TEXT)
      .attr('font-size', 14)
      .text('no recordings yet');
  }
}
