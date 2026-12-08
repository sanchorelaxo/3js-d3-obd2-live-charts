// d3view.js: the D3 (SVG) renderer behind the ?render=d3 flag.
//
// A time series, drawn the same way the three.js terrain reads: one filled band
// per recorded session, where x is the position along that session's sample
// axis and y is the signal value normalized inside the band. Sessions stack
// newest-at-the-bottom, so the newest drive is the front band and older drives
// recede upward. This replaces the old KDE ridgeline/joyplot, which drew a
// completely different shape (value along x, density along y) for the same
// data and therefore disagreed with the terrain view.
//
// It is the drop-in sibling of terrain.js's Terrain class: the same surface the
// data layer drives (build/update/remove/setRange/invalidate/trim), and app.js
// picks one or the other from the ?render= flag. Both normalize a sample
// through d3project.js's normalizeValue against the same fitted domain
// (domain.js fitDomain), so one drive maps to the same height and the same
// blue-to-red color in either renderer.
//
// d3 is loaded as a global (a plain vendored <script> in index.html), so this
// module has no ESM import of it and tests/test_d3view.mjs can load the pure
// math in d3project.js without touching the DOM or three.js.

import {
  axisFor,
  bandLayout,
  disambiguateLabels,
  labelUnit,
  maxFraction,
  meanColor,
  meanOf,
  normalizeValue,
  offsetLabel,
  rgbString,
  ridgeOpacity,
  sessionLabel,
  sortNewestFirst,
  xPosition,
} from './d3project.js';
import { fitDomain } from './domain.js';

const d3 = globalThis.d3;

const AXIS = '#1b2942';
const GRID = '#121a29';
const TEXT = '#7f92ad';
const EDGE = '#e8f0fb'; // thin bright top edge of each filled band
const BASELINE = '#142230'; // faint per-band baseline
const LABEL = '#cfe3ff';
const LABEL_MUTED = '#8aa2c0';

// The value domain (shared with terrain.js) is fitted to the visible samples
// with this padding either side of the span, then rounded to nice ticks; the
// full sensor range is only an outer clamp.
const FIT_PADDING = 0.04;

// A thin gutter at the top (the top band clears the edge) and above the x axis.
const TOP_CLEAR = 12;
const BOTTOM_CLEAR = 10;

// The x axis is a position along the sample axis, not a value, so it is
// labelled in percent of the recording rather than in signal units.
const X_TICKS = [0, 0.25, 0.5, 0.75, 1];

export class D3Visualizer {
  constructor(container, options = {}) {
    this.container = container;
    // Left margin is wide enough for a "HH:MM 60 live #2" label at 11px mono.
    this.margin = { top: 16, right: 20, bottom: 26, left: 104 };
    this.range = options.range ?? { min: 0, max: 1 };
    // id -> { id, startedAt, times: number[], values: number[] }
    this.slices = new Map();
    this.liveId = null;
    // Seconds of history to draw, or null for the whole recording. The data
    // layer has already trimmed the series; this only decides the x mapping.
    this.windowSeconds = options.windowSeconds ?? null;
    this._svg = null;
    // The fitted value domain, recomputed only when the set of sessions changes
    // (build/remove/trim/setRange/clear) or a live slice grows.
    this._domain = null;
    this._domainDirty = true;
    this._build();
    this._onResize = () => this._render();
    if (typeof window !== 'undefined') window.addEventListener('resize', this._onResize);
  }

  // The same hook Terrain exposes so app.js and the data layer do not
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

  build({ id, startedAt, times = [], values = [] }) {
    if (this.slices.has(id)) return this.update(id, values, times);
    this.slices.set(id, {
      id,
      startedAt,
      times: times ? [...times] : [],
      values: values ? [...values] : [],
    });
    this._domainDirty = true;
    this._render();
    return this.slices.get(id);
  }

  update(id, values, times = [], startedAt = null) {
    const slice = this.slices.get(id);
    // A slice the stack limit dropped is rebuilt here from nothing, so it needs
    // the session start again: without it the band comes back labelled "live"
    // and, worse, startedAtKey() sorts it as the newest, so the cap that just
    // republished every series ends up keeping the wrong ones. This is the same
    // contract terrain.js's update() honours.
    if (!slice) return this.build({ id, values, times, startedAt });
    // A start that turns up after the slice was built -- the page opened
    // mid-recording, so the first thing heard about the session was a sample
    // frame with no start, and the API answered a moment later -- has to be
    // taken, because the band is labelled from it at render time. A republish
    // that carries no start never erases one already known.
    if (startedAt && !slice.startedAt) slice.startedAt = startedAt;
    slice.values = values ? [...values] : [];
    if (times !== undefined) slice.times = times ? [...times] : [];
    // A live slice just grew, so the fitted domain may need to widen. It is
    // cheap to refit at these sizes, so recompute rather than settle on a
    // stale domain (no timer).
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

  // Drop the oldest sessions (smallest start time, i.e. the top bands) until
  // the stack fits. A missing start time is the open recording, so it is newest
  // and is never the first to go.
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

  // The recording the data layer currently has open; drives the "live" label.
  setLive(id) {
    this.liveId = id ?? null;
    this._render();
  }

  // Seconds of history to draw, or null for the whole recording. Only the x
  // mapping changes: the samples themselves were already trimmed by the data
  // layer, so both renderers stay on the same values.
  setWindow(seconds) {
    const next = Number.isFinite(Number(seconds)) && Number(seconds) > 0
      ? Number(seconds)
      : null;
    if (next === this.windowSeconds) return this.windowSeconds;
    this.windowSeconds = next;
    this._render();
    return this.windowSeconds;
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

  // How many filled bands are currently drawn (one per session). The class name
  // is kept from the ridgeline days because app.js and the browser checks read
  // it; a band and a ridge are the same one-per-session mark.
  get ridgeCount() {
    return this._svg ? this._svg.node().querySelectorAll('.ridge-area').length : 0;
  }

  // The parity hook both renderers expose so app.js can hand a browser check
  // one window.dashboard.debug() that answers the same questions in either
  // mode. Everything is read back from what this renderer actually drew: the
  // fitted domain it maps values through, the draw order, the per-session stats,
  // the fill color, and the largest normalized value (max t), which is exactly
  // what three.js reports as maxVertexHeight / maxHeight.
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
    const sampleLists = rows.map((slice) => slice.values || []);
    return {
      renderer: 'd3',
      domain,
      order: rows.map((slice) => slice.id),
      sessions,
      heights: { maxFraction: maxFraction(sampleLists, domain) },
    };
  }

  // -- rendering ----------------------------------------------------------

  _build() {
    this._svg = d3.select(this.container).append('svg')
      .attr('class', 'd3view')
      .attr('role', 'img')
      .attr('aria-label', 'OBD sessions over time');
    this._grid = this._svg.append('g').attr('class', 'grid');
    this._bands = this._svg.append('g').attr('class', 'ridges');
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

  // The plotted points (and mean/color) for one slice, cached so a live update
  // only rebuilds the slice whose values changed; a domain change (signal
  // switch, or a live slice widening the fitted window) invalidates every slice
  // at once. x is the sample's position across the recording in [0, 1]; y is the
  // raw value, normalized against the fitted domain at draw time. Non-finite
  // samples are dropped so a sensor gap does not draw a spike to zero.
  _points(slice, domainKey) {
    // The axis is part of the cache key: the same samples land on different
    // x positions when the window changes.
    const axis = axisFor(slice.times, this.windowSeconds);
    const key = `${domainKey}|${axis ? `${axis.start}:${axis.end}` : 'index'}`;
    if (
      slice._cache
      && slice._cache.for === slice.values
      && slice._cache.forTimes === slice.times
      && slice._cache.key === key
    ) {
      return slice._cache;
    }
    const values = slice.values || [];
    const kept = [];
    for (let i = 0; i < values.length; i += 1) {
      const value = values[i];
      if (typeof value !== 'number' || !Number.isFinite(value)) continue;
      const at = xPosition(i, values.length, slice.times, axis);
      if (at === null) continue;
      kept.push({ at, y: value });
    }
    const points = kept.map((row, i) => ({
      x: axis ? row.at : xPosition(i, kept.length, slice.times, axis),
      y: row.y,
    }));
    const color = rgbString(meanColor(slice.values, this._domain));
    slice._cache = { for: slice.values, forTimes: slice.times, key, points, color };
    return slice._cache;
  }

  _render() {
    const { width, height, innerW, innerH } = this._measure();
    this.innerW = innerW;
    this.innerH = innerH;
    this._svg.attr('width', width).attr('height', height);

    this._grid.selectAll('*').remove();
    this._bands.selectAll('*').remove();
    this._axes.selectAll('*').remove();
    this._labels.selectAll('*').remove();
    this._hint.text('').attr('display', 'none');

    // Fit the value domain to the data (min/max over every visible sample,
    // padded, with a minimum span, clamped to the sensor bounds) and round it to
    // nice ticks -- the same fitDomain three.js uses for height and color.
    if (this._domainDirty || !this._domain) {
      const lists = [];
      for (const slice of this.slices.values()) lists.push(slice.values);
      this._domain = fitDomain(lists, this.range, { padding: FIT_PADDING });
    }
    this._domainDirty = false;
    const domain = this._domain;

    // Reserve the top/bottom gutters, then split what remains into the bands.
    const area = Math.max(1, innerH - TOP_CLEAR - BOTTOM_CLEAR);

    const shift = `translate(${this.margin.left}, ${this.margin.top})`;
    const bandShift = `translate(${this.margin.left}, ${this.margin.top + TOP_CLEAR})`;
    this._grid.attr('transform', shift);
    this._axes.attr('transform', shift);
    this._bands.attr('transform', bandShift);
    this._labels.attr('transform', bandShift);

    // Newest first: rows[0] is the newest session (bottom band, painted last).
    const rows = sortNewestFirst([...this.slices.values()]);
    const bands = bandLayout(rows.length || 1, area);

    // x is the position along the sample axis, [0, 1] -> the full width. In
    // all-time mode this is the stretch of sample indexes, which is what
    // three.js does too; in a rolling window both views place a sample by its
    // timestamp on the shared window axis instead (see docs/specs).
    const x = d3.scaleLinear().domain([0, 1]).range([0, innerW]);
    const domainKey = `${domain.min}:${domain.max}`;

    this._drawAxes(x, innerW, innerH, TOP_CLEAR);

    if (rows.length === 0) {
      this._drawEmpty(innerW, innerH);
      return;
    }

    // Draw rows back-to-front (oldest first, newest last) so the newest/live
    // band paints over the ones behind it, and fade the back rows for depth.
    const caches = rows.map((slice) => this._points(slice, domainKey));
    for (let i = rows.length - 1; i >= 0; i -= 1) {
      this._drawBand(rows[i], bands[i], caches[i], x, domain, ridgeOpacity(i, rows.length));
    }
    this._drawLabels(rows, bands);
  }

  _drawBand(slice, band, cache, x, domain, opacity) {
    const { baseline, bandHeight } = band;
    const yOf = (d) => baseline - normalizeValue(d.y, domain) * bandHeight;
    const group = this._bands.append('g').attr('class', 'ridge').attr('data-id', slice.id);

    // faint per-band baseline across the full width
    group.append('line')
      .attr('class', 'ridge-baseline')
      .attr('x1', 0).attr('x2', x.range()[1])
      .attr('y1', baseline).attr('y2', baseline)
      .attr('stroke', BASELINE)
      .attr('stroke-width', 1);

    const area = d3.area()
      .curve(d3.curveMonotoneX)
      .x((d) => x(d.x))
      .y0(baseline)
      .y1(yOf);

    const line = d3.line()
      .curve(d3.curveMonotoneX)
      .x((d) => x(d.x))
      .y(yOf);

    // filled band, colored by the session mean (shared ramp), opacity ramped
    // front-to-back
    group.append('path')
      .attr('class', 'ridge-area')
      .attr('d', area(cache.points) || null)
      .attr('fill', cache.color)
      .attr('fill-opacity', opacity)
      .attr('stroke', 'none');

    // thin bright top edge along the value curve
    group.append('path')
      .attr('class', 'ridge-edge')
      .attr('d', line(cache.points) || null)
      .attr('fill', 'none')
      .attr('stroke', EDGE)
      .attr('stroke-width', 1);
  }

  _drawLabels(rows, bands) {
    // Rows top-to-bottom (oldest first) so the top duplicate keeps no suffix and
    // later same-minute sessions gain #2, #3, ...
    const display = [...rows].reverse();
    const suffixes = disambiguateLabels(display.map((s) => ({ startedAt: s.startedAt })));
    const idToSuffix = new Map();
    display.forEach((slice, idx) => idToSuffix.set(slice.id, suffixes[idx]));

    for (let i = 0; i < rows.length; i += 1) {
      const slice = rows[i];
      const baseline = bands[i].baseline;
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

  _drawAxes(x, innerW, innerH, topClear) {
    // vertical gridlines marking the sample position, from the top gutter down
    // to the axis line
    for (const tick of X_TICKS) {
      this._grid.append('line')
        .attr('x1', x(tick)).attr('x2', x(tick))
        .attr('y1', topClear).attr('y2', innerH)
        .attr('stroke', GRID)
        .attr('stroke-width', 1);
    }

    const xAxis = this._axes.append('g')
      .attr('class', 'x-axis')
      .attr('transform', `translate(0, ${innerH})`);
    // In a rolling window the ticks count back from each band's own newest
    // sample ("-60s" on the left, "now" on the right); otherwise they are the
    // position through the session, as before. The unit is chosen once for the
    // axis so no line mixes minutes and seconds.
    const seconds = this.windowSeconds;
    const unit = labelUnit(seconds);
    xAxis.call(
      d3.axisBottom(x)
        .tickValues(X_TICKS)
        .tickFormat((t) => (Number.isFinite(seconds)
          ? offsetLabel((1 - t) * seconds * 1000, unit)
          : `${Math.round(t * 100)}%`))
        .tickSize(6)
    );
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
