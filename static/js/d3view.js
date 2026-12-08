// d3view.js: the D3 (SVG) renderer behind the ?render=d3 flag.
//
// This is the drop-in sibling of dashboard.js's TerrainVisualizer: it exposes
// the same surface DataManager already drives -- build/update/trim/setRange/
// invalidate -- and app.js picks one or the other from the renderer flag. The
// look borrows the "D3 Real-time Time Series Chart" pen (dark background, thin
// axes with inner gridlines, a thin white series line, cyan/yellow trailing
// averages, small delta bars), but instead of one flat series every recorded
// session is its own layer stacked back-to-front in an oblique/isometric
// projection, exactly like the three.js terrain stacks sessions along Z.
//
// Color and height are shared with three.js: heightToColor comes from
// terrain.js and setRange drives the same min/max normalisation, so a signal
// value renders at the same proportional height and the same blue-to-red color
// in both views.
//
// d3 is loaded as a global (a plain vendored <script> in index.html), so this
// module has no ESM import of it and tests/test_d3view.mjs can load the pure
// math in d3project.js without touching the DOM or three.js.

import { heightToColor } from './terrain.js';
import {
  MAX_HEIGHT,
  TRAILING_LONG,
  TRAILING_SHORT,
  heightForValue,
  labelFor,
  layerTransform,
  movingAverage,
  projectPoint,
} from './d3project.js';

const d3 = globalThis.d3;

const BG = '#070b12';
const AXIS = '#1b2942';
const GRID = '#121a29';
const TEXT = '#7f92ad';
const SERIES = '#e8f0fb';
const LABEL = '#cfe3ff';
const AVG_LONG = '#29d5e8'; // cyan, 50-sample
const AVG_SHORT = '#f0d24a'; // yellow, 25-sample
const TEXT_LABEL = '#8aa2c0';
const FRONT_SWATCH = '#e8f0fb';
const SWATCH = '#3a5878';

function rgb(t) {
  const c = heightToColor(t);
  return `rgb(${Math.round(c.r * 255)}, ${Math.round(c.g * 255)}, ${Math.round(c.b * 255)})`;
}

// One gradient per layer so its blue-to-red band tracks that layer's own
// baseline and foreshortened top, using the same heightToColor as three.js.
function makeGradient(defs, id, yTop, yBottom) {
  const grad = defs.append('linearGradient')
    .attr('id', id)
    .attr('gradientUnits', 'userSpaceOnUse')
    .attr('x1', 0)
    .attr('x2', 0)
    .attr('y1', yBottom)
    .attr('y2', yTop);
  const stops = 9;
  for (let k = 0; k < stops; k += 1) {
    grad.append('stop')
      .attr('offset', k / (stops - 1))
      .attr('stop-color', rgb(k / (stops - 1)));
  }
  return grad;
}

export class D3Visualizer {
  constructor(container, options = {}) {
    this.container = container;
    this.margin = { top: 16, right: 20, bottom: 26, left: 52 };
    this.range = options.range ?? { min: 0, max: 1 };
    this.maxHeight = options.maxHeight ?? MAX_HEIGHT;
    // id -> { id, startedAt, values: number[], gradId, group }
    this.slices = new Map();
    this.order = []; // ids, newest first
    this._svg = null;
    this._build();
    this._onResize = () => this._render();
    if (typeof window !== 'undefined') window.addEventListener('resize', this._onResize);
  }

  // The same hook TerrainVisualizer exposes so app.js and DataManager do not
  // special-case the renderer. D3 draws synchronously; invalidate() just
  // forwards the request for a repaint.
  invalidate() {
    if (typeof this.onInvalidate === 'function') this.onInvalidate();
  }

  setRange(range) {
    if (!range) return;
    const { min, max } = range;
    if (Number.isFinite(min) && Number.isFinite(max) && max > min) {
      this.range = { min, max };
      this._render();
    }
  }

  // newest first; slot 0 is nearest the viewer
  build({ id, startedAt, values = [] }, { front = true } = {}) {
    if (this.slices.has(id)) return this.update(id, values);
    const slice = {
      id,
      startedAt,
      values: values ? [...values] : [],
      gradId: `grad-${id}`,
    };
    this.slices.set(id, slice);
    if (front) this.order.unshift(id);
    else this.order.push(id);
    this._render();
    return slice;
  }

  update(id, values) {
    const slice = this.slices.get(id);
    if (!slice) return this.build({ id, values });
    slice.values = values ? [...values] : [];
    this._render();
    return slice;
  }

  remove(id) {
    if (!this.slices.has(id)) return false;
    this.slices.delete(id);
    this.order = this.order.filter((candidate) => candidate !== id);
    this._render();
    return true;
  }

  trim(max) {
    let dropped = 0;
    while (max > 0 && this.order.length > max) {
      const oldest = this.order[this.order.length - 1];
      this.remove(oldest);
      dropped += 1;
    }
    return dropped;
  }

  clear() {
    for (const id of [...this.order]) this.remove(id);
  }

  get layerCount() {
    return this.order.length;
  }

  // How many DOM nodes the current chart has, for the browser check to eyeball.
  get nodeCount() {
    return this._svg ? this._svg.node().querySelectorAll('*').length : 0;
  }

  // -- rendering ----------------------------------------------------------

  _build() {
    this._svg = d3.select(this.container).append('svg')
      .attr('class', 'd3view')
      .attr('role', 'img')
      .attr('aria-label', 'OBD sessions stacked as a D3 time-series chart');
    this._defs = this._svg.append('defs');
    this._grid = this._svg.append('g').attr('class', 'grid');
    this._layers = this._svg.append('g').attr('class', 'layers');
    this._axes = this._svg.append('g').attr('class', 'axes');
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

  // The oblique transform for a slot. The front baseline sits at the bottom of
  // the plot area (innerH); older layers step up-and-right and foreshorten.
  _transform(slot) {
    return layerTransform(slot, 0, this.innerH);
  }

  _render() {
    const { width, height, innerW, innerH } = this._measure();
    this.innerW = innerW;
    this.innerH = innerH;
    this._svg.attr('width', width).attr('height', height);

    this._defs.selectAll('*').remove();
    this._grid.selectAll('*').remove();
    this._layers.selectAll('*').remove();
    this._axes.selectAll('*').remove();
    this._hint.text('').attr('display', 'none');

    const shift = `translate(${this.margin.left}, ${this.margin.top})`;
    this._grid.attr('transform', shift);
    this._layers.attr('transform', shift);
    this._axes.attr('transform', shift);

    this._drawGrid(innerW, innerH);
    this._drawAxes(innerW, innerH);

    if (this.order.length === 0) {
      this._drawEmpty(innerW, innerH);
      return;
    }

    this.order.forEach((id, slot) => this._drawLayer(id, slot, innerW));
    this._drawLegend();
  }

  _drawGrid(innerW, innerH) {
    for (const f of [0, 0.2, 0.4, 0.6, 0.8, 1]) {
      const x = f * innerW;
      this._grid.append('line')
        .attr('x1', x).attr('x2', x)
        .attr('y1', 0).attr('y2', innerH)
        .attr('stroke', GRID).attr('stroke-width', 1);
    }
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

  _layerGeometry(slot, values, innerW) {
    const t = this._transform(slot);
    const n = values.length;
    const denom = n > 1 ? n - 1 : 1;
    const points = [];
    const heights = [];
    for (let i = 0; i < n; i += 1) {
      const x = (i / denom) * innerW;
      const h = heightForValue(values[i], this.range, this.maxHeight);
      heights.push(h);
      points.push(projectPoint(x, h, t));
    }
    return { t, points, heights, n };
  }

  _drawLayer(id, slot, innerW) {
    const slice = this.slices.get(id);
    const values = slice.values || [];
    const t = this._transform(slot);
    const bandBottom = t.y;
    const bandTop = t.y - this.maxHeight * t.scale;

    const group = this._layers.append('g').attr('class', 'layer').attr('data-id', id);

    // terrain fill gradient: blue (floor) to red (roof) over this layer's band
    makeGradient(this._defs, slice.gradId, bandTop, bandBottom);

    if (values.length === 0) {
      // Empty live slice: a flat baseline so the front layer is visible before
      // the first sample lands, and it grows into the terrain as samples arrive.
      group.append('line')
        .attr('x1', t.x).attr('x2', t.x + innerW * t.scale)
        .attr('y1', bandBottom).attr('y2', bandBottom)
        .attr('stroke', SERIES).attr('stroke-width', 1.2);
      return;
    }

    const { points, heights } = this._layerGeometry(slot, values, innerW);

    // continuous area: a missing value sits at the floor, exactly like three.js
    group.append('path')
      .attr('d', d3.area().x((d) => d.x).y0(bandBottom).y1((d) => d.y)(points))
      .attr('fill', `url(#${slice.gradId})`)
      .attr('stroke', 'none');

    // thin white series line
    group.append('path')
      .attr('d', d3.line().x((d) => d.x).y((d) => d.y)(points))
      .attr('fill', 'none')
      .attr('stroke', SERIES)
      .attr('stroke-width', 1.4);

    // trailing averages: cyan (50-sample) and yellow (25-sample)
    this._drawAverage(group, values, innerW, t, AVG_LONG, TRAILING_LONG);
    this._drawAverage(group, values, innerW, t, AVG_SHORT, TRAILING_SHORT);

    // small delta bars under the front layer's baseline
    if (slot === 0 && values.length > 1) {
      this._drawDeltas(group, heights, innerW, bandBottom);
    }
  }

  _drawAverage(group, values, innerW, t, color, windowSize) {
    const avg = movingAverage(values, windowSize);
    const n = avg.length;
    if (!n) return;
    const denom = n > 1 ? n - 1 : 1;
    const pts = [];
    for (let i = 0; i < n; i += 1) {
      const v = avg[i];
      if (typeof v !== 'number' || !Number.isFinite(v)) continue;
      const x = (i / denom) * innerW;
      const h = heightForValue(v, this.range, this.maxHeight);
      pts.push(projectPoint(x, h, t));
    }
    if (pts.length < 2) return;
    group.append('path')
      .attr('d', d3.line().x((d) => d.x).y((d) => d.y)(pts))
      .attr('fill', 'none')
      .attr('stroke', color)
      .attr('stroke-width', 1)
      .attr('opacity', 0.9);
  }

  _drawDeltas(group, heights, innerW, bandBottom) {
    const n = heights.length;
    const cap = this.maxHeight * 0.35;
    for (let i = 1; i < n; i += 1) {
      const delta = heights[i] - heights[i - 1];
      const barH = Math.min(cap, Math.abs(delta));
      group.append('rect')
        .attr('x', (i / (n - 1)) * innerW - 1)
        .attr('y', bandBottom + 4 - barH)
        .attr('width', 2)
        .attr('height', barH)
        .attr('fill', delta >= 0 ? '#49d98a' : '#f06a6a')
        .attr('opacity', 0.8);
    }
  }

  _drawLegend() {
    // One start-time row per layer, front (newest) first, anchored at the
    // top-right of the plot area where the HUD does not cover it. A legend is
    // used instead of per-layer text because the oblique offsets are only a few
    // pixels apart and the timestamps would overlap into an illegible smear.
    const legend = this._axes.append('g').attr('class', 'legend')
      .attr('transform', `translate(${this.innerW}, 6)`);

    this.order.forEach((id, slot) => {
      const slice = this.slices.get(id);
      const label = labelFor(slice.startedAt);
      const row = legend.append('g').attr('transform', `translate(0, ${slot * 15})`);

      row.append('rect')
        .attr('x', -8).attr('y', -9)
        .attr('width', 8).attr('height', 8)
        .attr('fill', slot === 0 ? FRONT_SWATCH : SWATCH)
        .attr('opacity', 0.9);

      row.append('text')
        .attr('x', -14)
        .attr('text-anchor', 'end')
        .attr('dy', '0.32em')
        .attr('fill', slot === 0 ? LABEL : TEXT_LABEL)
        .attr('font-family', 'ui-monospace, Menlo, monospace')
        .attr('font-size', 11)
        .text(slot === 0 ? `${label}  (front)` : label);
    });
  }

  _drawAxes(innerW, innerH) {
    const yScale = d3.scaleLinear()
      .domain([this.range.min, this.range.max])
      .range([innerH, innerH - this.maxHeight]);

    const yAxis = this._axes.append('g').attr('class', 'y-axis');
    yAxis.call(d3.axisLeft(yScale).ticks(5).tickSize(-innerW));
    yAxis.selectAll('.domain').attr('stroke', AXIS);
    yAxis.selectAll('.tick line').attr('stroke', GRID).attr('stroke-width', 1);
    yAxis.selectAll('.tick text').attr('fill', TEXT).attr('font-size', 10);

    // The X axis is normalized time: each session is stretched to the full
    // width, matching how the three.js terrain maps one slice onto one band.
    const xAxis = this._axes.append('g')
      .attr('class', 'x-axis')
      .attr('transform', `translate(0, ${innerH})`);
    xAxis.call(
      d3.axisBottom(d3.scaleLinear().domain([0, 1]).range([0, innerW]))
        .ticks(6)
        .tickSize(6)
    );
    xAxis.selectAll('.domain').attr('stroke', AXIS);
    xAxis.selectAll('.tick line').attr('stroke', AXIS);
    xAxis.selectAll('.tick text').attr('fill', TEXT).attr('font-size', 10);
  }
}
