// The scene: renderer, camera, lights, orbit controls, and a redraw-on-demand
// loop. Nothing here knows about OBD, HTTP or WebSockets -- app.js wires data
// in and asks for frames.

import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { TerrainVisualizer } from './terrain.js';

export class Dashboard3D {
  constructor(canvas, options = {}) {
    this.canvas = canvas;
    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x070b12);
    this.scene.fog = new THREE.Fog(0x070b12, 140, 260);

    this.camera = new THREE.PerspectiveCamera(
      options.fov ?? 45,
      canvas.clientWidth / Math.max(1, canvas.clientHeight),
      0.1,
      1000
    );
    this.camera.position.set(0, 48, 74);

    this.renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: true,
      powerPreference: 'high-performance',
    });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.target.set(0, 6, -12);
    this.controls.maxPolarAngle = Math.PI * 0.49;
    this.controls.update();

    const ambient = new THREE.AmbientLight(0xdde9ff, 0.55);
    this.scene.add(ambient);

    const key = new THREE.DirectionalLight(0xffffff, 1.15);
    key.position.set(38, 62, 46);
    this.scene.add(key);

    const rim = new THREE.DirectionalLight(0x4466ff, 0.35);
    rim.position.set(-40, 24, -60);
    this.scene.add(rim);

    const grid = new THREE.GridHelper(200, 40, 0x1b2942, 0x121a29);
    grid.position.y = -0.2;
    this.scene.add(grid);

    this.terrain = new TerrainVisualizer(this.scene);
    // Geometry changes do not draw themselves: the terrain asks here.
    this.terrain.onInvalidate = () => this.invalidate();

    this._dirty = true;
    this._running = false;
    this._onResize = () => this.resize();
    window.addEventListener('resize', this._onResize);
    this.resize();
    this.start();
  }

  invalidate() {
    this._dirty = true;
  }

  resize() {
    const width = this.canvas.clientWidth || window.innerWidth;
    const height = this.canvas.clientHeight || window.innerHeight;
    this.camera.aspect = width / Math.max(1, height);
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(width, height, false);
    this.invalidate();
  }

  start() {
    if (this._running) return;
    this._running = true;
    const tick = () => {
      if (!this._running) return;
      const moved = this.controls.update();
      if (this._dirty || moved) {
        this.renderer.render(this.scene, this.camera);
        this._dirty = false;
      }
      this._frame = requestAnimationFrame(tick);
    };
    this._frame = requestAnimationFrame(tick);
  }

  stop() {
    this._running = false;
    if (this._frame) cancelAnimationFrame(this._frame);
  }
}
