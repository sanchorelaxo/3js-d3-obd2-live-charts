// Terrain: one displaced plane per recording session, stacked along Z.
//
// A slice is a ribbon: X is time (one column per sample), Z is the band the
// session owns, and Y is the selected signal normalized to the *fitted* value
// domain shared with the d3 view (domain.js), not the full sensor range. So a
// drive maps one set of numbers to the same heights and colors in both
// renderers. Slices stack newest-nearest (index 0 largest Z), matching the d3
// view's newest-at-the-bottom ordering.

import * as THREE from 'three';
import { fitDomain } from './domain.js';
import { hasData, meanColor, meanOf, normalizeValue, rgbString, sortNewestFirst } from './d3project.js';

const BAND_DEPTH = 12;
const BAND_GAP = 9;
const WIDTH = 80;
const SEGMENTS = 96;

// Fit the fitted domain the same way d3view.js does, so the two renderers land
// on identical bounds (see domain.js fitDomain).
const FIT_PADDING = 0.04;

// Blue (low) to red (high), the article's heightToColor.
export function heightToColor(t, target = { r: 0, g: 0, b: 0 }) {
  const clamped = Math.min(1, Math.max(0, t));
  target.r = clamped;
  target.g = 0.15 * (1 - clamped) + 0.1 * clamped;
  target.b = 1 - 0.9 * clamped;
  return target;
}

function makeLabel(text) {
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 64;
  const context = canvas.getContext('2d');
  context.fillStyle = 'rgba(4, 8, 16, 0.75)';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.font = '28px ui-monospace, monospace';
  context.fillStyle = '#cfe3ff';
  context.textBaseline = 'middle';
  context.fillText(text, 12, canvas.height / 2);

  const texture = new THREE.CanvasTexture(canvas);
  texture.minFilter = THREE.LinearFilter;
  const sprite = new THREE.Sprite(
    new THREE.SpriteMaterial({ map: texture, transparent: true, depthWrite: false })
  );
  sprite.scale.set(24, 3, 1);
  return sprite;
}

function sampleValue(values, column, columns) {
  if (!values.length) return 0;
  // Streaks are wider than the data: stretch the last value across the band.
  const index = Math.min(values.length - 1, Math.floor((column / columns) * values.length));
  const value = values[index];
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

export class TerrainVisualizer {
  constructor(scene, options = {}) {
    this.scene = scene;
    this.width = options.width ?? WIDTH;
    this.bandDepth = options.bandDepth ?? BAND_DEPTH;
    this.bandGap = options.bandGap ?? BAND_GAP;
    this.columns = options.columns ?? SEGMENTS;
    this.range = options.range ?? { min: 0, max: 1 };
    this.maxHeight = options.maxHeight ?? 14;
    this.slices = new Map(); // id -> { mesh, label, values, slot }
    this.order = []; // ids, newest first
    // The fitted value domain (domain.js fitDomain) shared with the d3 view;
    // height and per-vertex color map through this, not the sensor range.
    this._domain = { min: this.range.min, max: this.range.max };
    this.group = new THREE.Group();
    scene.add(this.group);
  }

  get vertexCount() {
    let total = 0;
    for (const slice of this.slices.values()) {
      total += slice.mesh.geometry.attributes.position.count;
    }
    return total;
  }

  // The data layer redraws on its own schedule; it only needs the owner of the
  // canvas to know a frame is now stale.
  invalidate() {
    if (typeof this.onInvalidate === 'function') this.onInvalidate();
  }

  setRange(range) {
    if (!range) return;
    const { min, max } = range;
    if (Number.isFinite(min) && Number.isFinite(max) && max > min) {
      this.range = { min, max };
      // The sensor range changed (signal switch): refit the shared domain and
      // re-map every slice's height and color against it.
      this._refresh();
    }
  }

  // newest first; index 0 gets the largest Z
  build({ id, startedAt, values = [] }, { front = true } = {}) {
    const geometry = new THREE.PlaneGeometry(
      this.width,
      this.bandDepth,
      this.columns,
      1
    );
    geometry.rotateX(-Math.PI / 2);

    const colors = new Float32Array(geometry.attributes.position.count * 3);
    geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));

    const material = new THREE.MeshPhongMaterial({
      vertexColors: true,
      side: THREE.DoubleSide,
      shininess: 18,
      flatShading: false,
    });

    const mesh = new THREE.Mesh(geometry, material);
    const label = makeLabel(startedAt ? new Date(startedAt).toLocaleString() : 'live');
    this.group.add(mesh);
    this.group.add(label);

    const slice = { id, mesh, label, values: [...values], startedAt };
    this.slices.set(id, slice);

    if (front) this.order.unshift(id);
    else this.order.push(id);

    this._layout();
    this._refresh();
    return slice;
  }

  update(id, values) {
    const slice = this.slices.get(id);
    if (!slice) return this.build({ id, values });
    slice.values = [...values];
    // A slice grew, so the fitted domain may have widened: refit and re-map.
    this._refresh();
    return slice;
  }

  append(id, value) {
    const slice = this.slices.get(id);
    if (!slice) return null;
    slice.values.push(value);
    this._refresh();
    return slice;
  }

  remove(id) {
    const slice = this.slices.get(id);
    if (!slice) return false;
    this.group.remove(slice.mesh, slice.label);
    slice.mesh.geometry.dispose();
    slice.mesh.material.dispose();
    slice.label.material.map.dispose();
    slice.label.material.dispose();
    this.slices.delete(id);
    this.order = this.order.filter((candidate) => candidate !== id);
    this._layout();
    this._refresh();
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

  _layout() {
    // Re-sort by session start so slot 0 (largest Z, nearest the camera) is
    // the newest session, matching the d3 view's newest-at-the-bottom order.
    const slices = sortNewestFirst(this.order.map((id) => this.slices.get(id)));
    this.order = slices.map((slice) => slice.id);
    this.order.forEach((id, slot) => {
      const slice = this.slices.get(id);
      const z = -slot * (this.bandDepth + this.bandGap);
      slice.mesh.position.set(0, 0, z);
      slice.label.position.set(-this.width / 2 + 12, 2.4, z);
    });
  }

  // Fit the value domain shared with the d3 view: the union of every visible
  // sample, padded ~4%, rounded to nice bounds, clamped to the sensor range.
  _computeDomain() {
    const lists = [];
    for (const slice of this.slices.values()) lists.push(slice.values);
    this._domain = fitDomain(lists, this.range, { padding: FIT_PADDING });
  }

  // Re-map every slice's vertex heights and colors against the refitted domain;
  // called from build/update/append/remove/setRange, never on a timer.
  _refresh() {
    this._computeDomain();
    for (const id of this.order) this._applyHeights(id);
  }

  _applyHeights(id) {
    const slice = this.slices.get(id);
    // No samples yet (a recording that just started, or a run of gaps) means no
    // layer: the plane is hidden rather than drawn flat at zero, matching the D3
    // view, and reappears on its own the moment the first sample lands.
    slice.mesh.visible = hasData(slice.values);
    const geometry = slice.mesh.geometry;
    const position = geometry.attributes.position;
    const color = geometry.attributes.color;
    // Height and per-vertex color map through the *fitted* domain, not the
    // sensor range, so the tallest visible sample lands near MAX_HEIGHT (the
    // relief comes back) and the color ramp spans the visible data. The clamp
    // itself is normalizeValue from d3project.js -- the same helper the D3 view
    // uses, so the two renderers cannot drift apart on the mapping.
    const columns = this.columns + 1;
    const rgb = { r: 0, g: 0, b: 0 };

    for (let index = 0; index < position.count; index += 1) {
      const column = index % columns;
      const raw = sampleValue(slice.values, column, columns);
      const t = normalizeValue(raw, this._domain);
      position.setY(index, t * this.maxHeight);
      heightToColor(t, rgb);
      color.setXYZ(index, rgb.r, rgb.g, rgb.b);
    }

    position.needsUpdate = true;
    color.needsUpdate = true;
    geometry.computeVertexNormals();
    geometry.computeBoundingSphere();
  }

  // The parity hook both renderers expose (the shape window.dashboard.debug()
  // returns in either mode). Values are read back from what is actually drawn:
  // the fitted domain, the draw order, per-session stats and the mean fill
  // color, and the largest vertex height as a fraction of MAX_HEIGHT.
  debug() {
    const domain = { min: this._domain.min, max: this._domain.max };
    const sessions = this.order.map((id) => {
      const slice = this.slices.get(id);
      const values = slice.values;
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
      return {
        id,
        n,
        min: n ? min : null,
        max: n ? max : null,
        mean: meanOf(values),
        color: rgbString(meanColor(values, domain)),
      };
    });

    let maxVertexHeight = 0;
    for (const slice of this.slices.values()) {
      const position = slice.mesh.geometry.attributes.position;
      for (let index = 0; index < position.count; index += 1) {
        const y = position.getY(index);
        if (y > maxVertexHeight) maxVertexHeight = y;
      }
    }
    const maxFraction = this.maxHeight > 0 ? maxVertexHeight / this.maxHeight : 0;

    return {
      renderer: 'three',
      domain,
      order: this.order.slice(),
      sessions,
      heights: { maxFraction },
    };
  }
}
