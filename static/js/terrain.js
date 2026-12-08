// Terrain: one displaced plane per recording session, stacked along Z.
//
// A slice is a ribbon: X is time (one column per sample), Z is the band the
// session owns, and Y is the selected signal normalized to its own range. The
// newest session sits nearest the camera (largest Z).

import * as THREE from 'three';

const BAND_DEPTH = 12;
const BAND_GAP = 9;
const WIDTH = 80;
const SEGMENTS = 96;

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
      for (const id of this.order) this._applyHeights(id);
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
    this._applyHeights(id);
    return slice;
  }

  update(id, values) {
    const slice = this.slices.get(id);
    if (!slice) return this.build({ id, values });
    slice.values = [...values];
    this._applyHeights(id);
    return slice;
  }

  append(id, value) {
    const slice = this.slices.get(id);
    if (!slice) return null;
    slice.values.push(value);
    this._applyHeights(id);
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
    this.order.forEach((id, slot) => {
      const slice = this.slices.get(id);
      const z = -slot * (this.bandDepth + this.bandGap);
      slice.mesh.position.set(0, 0, z);
      slice.label.position.set(-this.width / 2 + 12, 2.4, z);
    });
  }

  _applyHeights(id) {
    const slice = this.slices.get(id);
    const geometry = slice.mesh.geometry;
    const position = geometry.attributes.position;
    const color = geometry.attributes.color;
    const { min, max } = this.range;
    const span = max - min || 1;
    const columns = this.columns + 1;
    const rgb = { r: 0, g: 0, b: 0 };

    for (let index = 0; index < position.count; index += 1) {
      const column = index % columns;
      const raw = sampleValue(slice.values, column, columns);
      const t = Math.min(1, Math.max(0, (raw - min) / span));
      position.setY(index, t * this.maxHeight);
      heightToColor(t, rgb);
      color.setXYZ(index, rgb.r, rgb.g, rgb.b);
    }

    position.needsUpdate = true;
    color.needsUpdate = true;
    geometry.computeVertexNormals();
    geometry.computeBoundingSphere();
  }
}
