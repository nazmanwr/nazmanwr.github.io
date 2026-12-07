// ---------------------------------------------------------------------------
// walk.js — first-person walkthrough of an interior, in the browser.
//
// The model comes from the Unreal Engine scene (exported to glTF with its
// materials baked to textures, detailed furniture simplified to keep the file
// under 100 MB). Unreal's hundreds of ceiling lights are not exported: a room
// environment, a sky/ground fill and a sun light it instead.
//
// Controls: W A S D / arrow keys walk (Left/Right turn), drag to look.
// Phones: hold and slide up/down to walk, left/right to turn.
// Collision: a coarse grid of the model's triangles; the eye stays 1.6 m above
// the floor under it and stops short of walls.
// ---------------------------------------------------------------------------

import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

const EYE = 1.6;          // m above the floor
const RADIUS = 0.3;       // m, how close you can get to a wall
const STEP = 0.35;        // m, highest step you walk up
const SPEED = 1.6;        // m/s walking
const TURN = 1.6;         // rad/s with Left/Right or a sideways slide
const CELL = 1.0;         // m, collision grid cell

const stage = document.getElementById('stage');
const status = document.querySelector('#loader .status');
const loaderEl = document.getElementById('loader');
const viewsEl = document.getElementById('views');
const hint = document.getElementById('hint');
const touch = matchMedia('(pointer: coarse)').matches;
if (touch) hint.textContent = 'Hold and slide up/down to walk, left/right to turn';

/* --- Renderer, scene, light ---------------------------------------------- */

const renderer = new THREE.WebGLRenderer({ antialias: !touch, powerPreference: 'high-performance' });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, touch ? 1.5 : 2));
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 0.85;
stage.appendChild(renderer.domElement);

const scene = new THREE.Scene();
scene.background = new THREE.Color(0xdfe7ee);
const pmrem = new THREE.PMREMGenerator(renderer);
scene.environment = pmrem.fromScene(new RoomEnvironment(renderer), 0.04).texture;
scene.add(new THREE.HemisphereLight(0xfff4e6, 0x6b5a48, 0.55));
const sun = new THREE.DirectionalLight(0xfff1dc, 1.2);
sun.position.set(-30, 40, 20);
scene.add(sun);

const camera = new THREE.PerspectiveCamera(70, 1, 0.05, 500);
camera.rotation.order = 'YXZ';
let yaw = 0, pitch = 0;

function resize() {
  const w = stage.clientWidth || innerWidth, h = stage.clientHeight || innerHeight;
  renderer.setSize(w, h, false);
  renderer.domElement.style.width = '100%';
  renderer.domElement.style.height = '100%';
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
}
addEventListener('resize', resize);
resize();

/* --- Collision grid ------------------------------------------------------- */

let tris = null;            // Float32Array, 9 floats per triangle (world space)
const grid = new Map();     // "ix,iz" -> Int32Array of triangle indices

function buildGrid(meshes) {
  let count = 0;
  for (const m of meshes) count += (m.geometry.index ? m.geometry.index.count : m.geometry.attributes.position.count) / 3;
  tris = new Float32Array(count * 9);
  const lists = new Map();
  const v = new THREE.Vector3();
  let t = 0;
  for (const m of meshes) {
    const pos = m.geometry.attributes.position, idx = m.geometry.index;
    const n = idx ? idx.count : pos.count;
    for (let i = 0; i < n; i += 3) {
      let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
      for (let k = 0; k < 3; k++) {
        v.fromBufferAttribute(pos, idx ? idx.getX(i + k) : i + k).applyMatrix4(m.matrixWorld);
        tris[t * 9 + k * 3] = v.x; tris[t * 9 + k * 3 + 1] = v.y; tris[t * 9 + k * 3 + 2] = v.z;
        minX = Math.min(minX, v.x); maxX = Math.max(maxX, v.x); minZ = Math.min(minZ, v.z); maxZ = Math.max(maxZ, v.z);
      }
      for (let ix = Math.floor(minX / CELL); ix <= Math.floor(maxX / CELL); ix++)
        for (let iz = Math.floor(minZ / CELL); iz <= Math.floor(maxZ / CELL); iz++) {
          const key = ix + ',' + iz;
          let l = lists.get(key);
          if (!l) lists.set(key, l = []);
          l.push(t);
        }
      t++;
    }
  }
  for (const [k, l] of lists) grid.set(k, Int32Array.from(l));
}

// Möller–Trumbore against the triangles in the cells a short ray passes through.
function rayHit(ox, oy, oz, dx, dy, dz, far) {
  let best = far;
  const cells = new Set();
  for (let s = 0; s <= far + CELL; s += CELL * 0.5) {
    const d = Math.min(s, far);
    cells.add(Math.floor((ox + dx * d) / CELL) + ',' + Math.floor((oz + dz * d) / CELL));
  }
  for (const key of cells) {
    const l = grid.get(key);
    if (!l) continue;
    for (let j = 0; j < l.length; j++) {
      const b = l[j] * 9;
      const ax = tris[b], ay = tris[b + 1], az = tris[b + 2];
      const e1x = tris[b + 3] - ax, e1y = tris[b + 4] - ay, e1z = tris[b + 5] - az;
      const e2x = tris[b + 6] - ax, e2y = tris[b + 7] - ay, e2z = tris[b + 8] - az;
      const px = dy * e2z - dz * e2y, py = dz * e2x - dx * e2z, pz = dx * e2y - dy * e2x;
      const det = e1x * px + e1y * py + e1z * pz;
      if (det > -1e-9 && det < 1e-9) continue;
      const inv = 1 / det;
      const tx = ox - ax, ty = oy - ay, tz = oz - az;
      const u = (tx * px + ty * py + tz * pz) * inv;
      if (u < 0 || u > 1) continue;
      const qx = ty * e1z - tz * e1y, qy = tz * e1x - tx * e1z, qz = tx * e1y - ty * e1x;
      const w = (dx * qx + dy * qy + dz * qz) * inv;
      if (w < 0 || u + w > 1) continue;
      const d = (e2x * qx + e2y * qy + e2z * qz) * inv;
      if (d > 1e-4 && d < best) best = d;
    }
  }
  return best < far ? best : null;
}

// Floor under (x, z): the highest surface below eye level plus a step.
function floorAt(x, z, eyeY) {
  const top = eyeY - EYE + STEP + 0.05;
  const d = rayHit(x, top, z, 0, -1, 0, 6);
  return d === null ? null : top - d;
}

function blocked(x, y, z, dx, dz, dist) {
  const len = Math.hypot(dx, dz);
  if (len < 1e-6) return false;
  dx /= len; dz /= len;
  for (const h of [STEP + 0.1, 1.0, EYE - 0.1]) {
    if (rayHit(x, y - EYE + h, z, dx, 0, dz, dist + RADIUS) !== null) return true;
  }
  return false;
}

/* --- Movement ------------------------------------------------------------- */

const keys = new Set();
addEventListener('keydown', (e) => { if (!e.metaKey && !e.ctrlKey) { keys.add(e.code); if (e.code.startsWith('Arrow')) e.preventDefault(); } });
addEventListener('keyup', (e) => keys.delete(e.code));
addEventListener('blur', () => keys.clear());

let drag = null, slide = { walk: 0, turn: 0 };
renderer.domElement.addEventListener('pointerdown', (e) => {
  renderer.domElement.setPointerCapture(e.pointerId);
  drag = { x: e.clientX, y: e.clientY, sx: e.clientX, sy: e.clientY, touch: e.pointerType !== 'mouse' };
});
renderer.domElement.addEventListener('pointermove', (e) => {
  if (!drag) return;
  if (drag.touch) {
    // Hold and slide: distance from where the finger went down sets the speed.
    const s = Math.min(innerWidth, innerHeight) * 0.25;
    slide.walk = THREE.MathUtils.clamp(-(e.clientY - drag.sy) / s, -1, 1);
    slide.turn = THREE.MathUtils.clamp(-(e.clientX - drag.sx) / s, -1, 1);
  } else {
    yaw -= (e.clientX - drag.x) * 0.004;
    pitch = THREE.MathUtils.clamp(pitch - (e.clientY - drag.y) * 0.004, -1.2, 1.2);
    drag.x = e.clientX; drag.y = e.clientY;
  }
});
const end = () => { drag = null; slide = { walk: 0, turn: 0 }; };
renderer.domElement.addEventListener('pointerup', end);
renderer.domElement.addEventListener('pointercancel', end);

function step(dt) {
  const k = (c) => keys.has(c);
  let fwd = (k('KeyW') || k('ArrowUp') ? 1 : 0) - (k('KeyS') || k('ArrowDown') ? 1 : 0) + slide.walk;
  let side = (k('KeyD') ? 1 : 0) - (k('KeyA') ? 1 : 0);
  yaw += ((k('ArrowLeft') ? 1 : 0) - (k('ArrowRight') ? 1 : 0) + slide.turn) * TURN * dt;
  if (slide.walk) pitch *= 0.9; // walking on a phone levels the view

  const p = camera.position;
  if (fwd || side) {
    const sp = SPEED * dt * (k('ShiftLeft') || k('ShiftRight') ? 2 : 1);
    const sin = Math.sin(yaw), cos = Math.cos(yaw);
    const dx = (-sin * fwd + cos * side) * sp, dz = (-cos * fwd - sin * side) * sp;
    // Try the whole move, then slide along a wall on either axis.
    for (const [mx, mz] of [[dx, dz], [dx, 0], [0, dz]]) {
      if ((mx || mz) && !blocked(p.x, p.y, p.z, mx, mz, Math.hypot(mx, mz))) {
        const f = floorAt(p.x + mx, p.z + mz, p.y);
        if (f !== null && f <= p.y - EYE + STEP + 0.01) { p.x += mx; p.z += mz; break; }
      }
    }
  }
  const f = floorAt(p.x, p.z, p.y);
  if (f !== null) p.y += (f + EYE - p.y) * Math.min(1, dt * 12);
  camera.rotation.set(pitch, yaw, 0);
}

/* --- Views (the SketchUp scenes, exported as glTF cameras) ----------------- */

const views = [];
function goTo(v) {
  camera.position.copy(v.position);
  yaw = v.yaw; pitch = 0;
  const f = floorAt(v.position.x, v.position.z, v.position.y + 1);
  if (f !== null) camera.position.y = f + EYE;
}
viewsEl.addEventListener('change', () => { goTo(views[+viewsEl.value]); viewsEl.blur(); });

/* --- Load ------------------------------------------------------------------ */

const url = document.body.dataset.model;
new GLTFLoader().load(url, (gltf) => {
  status.textContent = 'Preparing the walkthrough…';
  setTimeout(() => {
    const root = gltf.scene;
    root.updateMatrixWorld(true);

    // Cameras -> views. glTF cameras look down their local -Z.
    root.traverse((o) => {
      if (!o.isCamera) return;
      // Unreal names the camera node "CameraComponent"; the scene name is on its parent.
      let name = o.name, n = o;
      while ((!name || /^CameraComponent/.test(name)) && n.parent) { n = n.parent; name = n.name; }
      name = name || 'View';
      if (!/^Scene/i.test(name)) return; // only the SketchUp scenes, not the editor camera
      const pos = new THREE.Vector3(), q = new THREE.Quaternion();
      o.getWorldPosition(pos); o.getWorldQuaternion(q);
      const dir = new THREE.Vector3(0, 0, -1).applyQuaternion(q);
      views.push({ name: name.replace(/_/g, ' '), key: name, position: pos, yaw: Math.atan2(-dir.x, -dir.z) });
    });
    views.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));

    // Collision from every mesh; drawing from meshes merged per material.
    const meshes = [];
    root.traverse((o) => { if (o.isMesh) meshes.push(o); });
    buildGrid(meshes);

    const byMat = new Map();
    for (const m of meshes) {
      const g = m.geometry.clone().applyMatrix4(m.matrixWorld);
      for (const name of Object.keys(g.attributes)) if (!['position', 'normal', 'uv', 'tangent'].includes(name)) g.deleteAttribute(name);
      if (!g.attributes.normal) g.computeVertexNormals();
      if (!g.attributes.uv) g.setAttribute('uv', new THREE.Float32BufferAttribute(new Float32Array(g.attributes.position.count * 2), 2));
      if (g.attributes.tangent) g.deleteAttribute('tangent');
      const key = m.material.uuid;
      if (!byMat.has(key)) byMat.set(key, { material: m.material, geoms: [] });
      byMat.get(key).geoms.push(g.index ? g.toNonIndexed() : g);
    }
    for (const { material, geoms } of byMat.values()) {
      const merged = mergeGeometries(geoms, false);
      if (!merged) continue;
      if (material.map) material.map.anisotropy = renderer.capabilities.getMaxAnisotropy();
      if ("envMapIntensity" in material) material.envMapIntensity = 0.6;
      const mesh = new THREE.Mesh(merged, material);
      mesh.matrixAutoUpdate = false;
      scene.add(mesh);
    }

    views.forEach((v, i) => viewsEl.add(new Option(v.name, i)));
    const start = Math.max(0, views.findIndex((v) => v.key === document.body.dataset.start));
    viewsEl.value = start;
    if (views.length) goTo(views[start]);
    else { const b = new THREE.Box3().setFromObject(root); goTo({ position: b.getCenter(new THREE.Vector3()), yaw: 0 }); }
    if (!views.length) viewsEl.parentElement.hidden = true;

    loaderEl.hidden = true;
    window.__walk = { camera, views, goTo }; // for automated checks
    let last = performance.now();
    renderer.setAnimationLoop((now) => {
      step(Math.min(0.05, (now - last) / 1000));
      last = now;
      renderer.render(scene, camera);
    });
  }, 30);
}, (e) => {
  if (e.total) status.textContent = `Loading the apartment… ${Math.round(e.loaded / e.total * 100)}%`;
  else status.textContent = `Loading the apartment… ${(e.loaded / 1048576).toFixed(0)} MB`;
}, (err) => {
  loaderEl.hidden = true;
  const box = document.getElementById('error');
  box.hidden = false;
  box.querySelector('.message').textContent = String(err && err.message || err);
});
