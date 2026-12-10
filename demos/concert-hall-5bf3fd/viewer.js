// ---------------------------------------------------------------------------
// Concert Hall viewer — textured 3D, structure-only 3D, level plans, sections
//
// Two GLBs exported from the Revit model (brick, concrete and asphalt carry
// their textures; positions are KHR_mesh_quantization int16, so no normals are
// stored and they are computed here), plus Revit plan and section drawings
// shown in a pan-and-zoom panel. Each 3D model is fetched only when its tab is
// first opened.
// ---------------------------------------------------------------------------

import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

const stage = document.getElementById('stage');
const loaderBox = document.getElementById('loader');
const status = loaderBox.querySelector('.status');
const errorBox = document.getElementById('error');
const drawingsBox = document.getElementById('drawings');
const drawingImg = document.getElementById('drawing-img');
const drawingList = document.getElementById('drawing-list');
const hint = document.querySelector('.hint');
const controlsBar = document.querySelector('.controls');

const DRAWINGS = {
  plans: [
    ['L1 — Ground', 'drawings/plan-l1.png'],
    ['L2 — Foyer mezzanine (+4.5)', 'drawings/plan-l2.png'],
    ['Loggia roof (+8.3)', 'drawings/plan-loggia-roof.png'],
    ['Top of steel — eave (+14.0)', 'drawings/plan-eave.png'],
    ['Roof crown (+22.0)', 'drawings/plan-roof.png']
  ],
  sections: [
    ['Section A-A — Longitudinal', 'drawings/section-aa.png'],
    ['Section B-B — Cross, auditorium', 'drawings/section-bb.png'],
    ['Section C-C — Cross, foyer', 'drawings/section-cc.png']
  ]
};
const MODELS = { model: 'model.glb?v=3', structure: 'structure.glb?v=3' };

/* --- 3D ------------------------------------------------------------------- */

const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.NoToneMapping;
stage.appendChild(renderer.domElement);

const scene = new THREE.Scene();
scene.background = new THREE.Color(0xe9eef2);
scene.add(new THREE.HemisphereLight(0xffffff, 0xd8d2c6, 0.62 * Math.PI));
const sun = new THREE.DirectionalLight(0xffffff, 0.55 * Math.PI);
sun.position.set(-0.55, 1, 0.7);
scene.add(sun);

const camera = new THREE.PerspectiveCamera(35, 1, 0.5, 4000);
const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;
controls.dampingFactor = 0.08;
controls.screenSpacePanning = true;
controls.maxPolarAngle = Math.PI / 2 - 0.02;
renderer.domElement.addEventListener('pointerdown', (e) => {
  controls.rotateSpeed = e.pointerType === 'touch' ? 0.5 : 1;
});

const gltfLoader = new GLTFLoader();
const loaded = {};     // key -> { root, home }
let active = null;     // current 3D key

function convert(root, anisotropy) {
  root.traverse((o) => {
    if (!o.isMesh) return;
    o.geometry.computeVertexNormals();
    const s = o.material;
    if (s.map) {
      s.map.anisotropy = anisotropy;
      s.map.colorSpace = THREE.SRGBColorSpace;
    }
    o.material = new THREE.MeshLambertMaterial({
      name: s.name,
      color: s.color.clone(),
      map: s.map || null,
      transparent: s.transparent,
      opacity: s.opacity,
      side: THREE.DoubleSide,
      depthWrite: !s.transparent
    });
    if (s.transparent) o.renderOrder = 2;
  });
}

function homeView(root) {
  const box = new THREE.Box3().setFromObject(root);
  const size = box.getSize(new THREE.Vector3());
  const centre = box.getCenter(new THREE.Vector3());
  const r = size.length() / 2;
  const dist = r / Math.sin(THREE.MathUtils.degToRad(camera.fov / 2)) * 0.7;
  const dir = new THREE.Vector3(-0.62, 0.55, 0.85).normalize();
  return { target: centre, position: centre.clone().addScaledVector(dir, dist), far: dist * 6 };
}

function applyHome(h) {
  controls.target.copy(h.target);
  camera.position.copy(h.position);
  camera.far = h.far;
  camera.updateProjectionMatrix();
  controls.update();
}

function show3D(key) {
  drawingsBox.hidden = true;
  stage.hidden = false;
  controlsBar.hidden = false;
  hint.textContent = 'Drag to orbit · scroll to zoom · right-drag to pan';
  for (const k in loaded) loaded[k].root.visible = k === key;
  const first = active === null;
  active = key;
  if (loaded[key]) {
    if (first) applyHome(loaded[key].home);
    return;
  }
  errorBox.hidden = true;
  loaderBox.hidden = false;
  status.textContent = 'Loading model…';
  gltfLoader.load(
    MODELS[key],
    (gltf) => {
      convert(gltf.scene, renderer.capabilities.getMaxAnisotropy());
      scene.add(gltf.scene);
      const home = homeView(gltf.scene);
      loaded[key] = { root: gltf.scene, home };
      gltf.scene.visible = active === key;
      if (active === key) applyHome(home);
      loaderBox.hidden = true;
    },
    (e) => {
      if (e.total) status.textContent = 'Loading model… ' + Math.round((e.loaded / e.total) * 100) + '%';
    },
    (err) => {
      loaderBox.hidden = true;
      errorBox.hidden = false;
      errorBox.querySelector('.message').textContent = String(err && err.message || err);
    }
  );
}

document.getElementById('reset-view').addEventListener('click', () => {
  if (active && loaded[active]) applyHome(loaded[active].home);
});

function resize() {
  const w = window.innerWidth, h = window.innerHeight;
  renderer.setSize(w, h);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
}
window.addEventListener('resize', resize);
resize();
renderer.setAnimationLoop(() => {
  if (stage.hidden) return;
  controls.update();
  renderer.render(scene, camera);
});

/* --- Drawings: pan and zoom ---------------------------------------------- */

const view = { s: 1, x: 0, y: 0 };
const pointers = new Map();
let pinch = null;

function applyView() {
  drawingImg.style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.s})`;
}

function fitDrawing() {
  const W = drawingsBox.clientWidth, H = drawingsBox.clientHeight;
  const iw = drawingImg.naturalWidth || 1, ih = drawingImg.naturalHeight || 1;
  const s = Math.min((W - 24) / iw, (H - 150) / ih);
  view.s = s;
  view.x = (W - iw * s) / 2;
  view.y = Math.max(70, (H - ih * s) / 2);
  applyView();
}

function zoomAt(px, py, f) {
  const ns = Math.min(Math.max(view.s * f, 0.05), 8);
  f = ns / view.s;
  view.x = px - (px - view.x) * f;
  view.y = py - (py - view.y) * f;
  view.s = ns;
  applyView();
}

drawingImg.addEventListener('load', fitDrawing);
drawingsBox.addEventListener('wheel', (e) => {
  e.preventDefault();
  zoomAt(e.clientX, e.clientY, Math.exp(-e.deltaY * 0.0015));
}, { passive: false });
drawingsBox.addEventListener('pointerdown', (e) => {
  if (e.target.closest('button')) return;
  drawingsBox.setPointerCapture(e.pointerId);
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (pointers.size === 2) {
    const [a, b] = [...pointers.values()];
    pinch = { d: Math.hypot(a.x - b.x, a.y - b.y) };
  }
});
drawingsBox.addEventListener('pointermove', (e) => {
  const p = pointers.get(e.pointerId);
  if (!p) return;
  if (pointers.size === 2 && pinch) {
    p.x = e.clientX; p.y = e.clientY;
    const [a, b] = [...pointers.values()];
    const d = Math.hypot(a.x - b.x, a.y - b.y);
    zoomAt((a.x + b.x) / 2, (a.y + b.y) / 2, d / pinch.d);
    pinch.d = d;
    return;
  }
  view.x += e.clientX - p.x;
  view.y += e.clientY - p.y;
  p.x = e.clientX; p.y = e.clientY;
  applyView();
});
const release = (e) => { pointers.delete(e.pointerId); if (pointers.size < 2) pinch = null; };
drawingsBox.addEventListener('pointerup', release);
drawingsBox.addEventListener('pointercancel', release);
drawingsBox.addEventListener('dblclick', fitDrawing);

function showDrawings(kind) {
  stage.hidden = true;
  controlsBar.hidden = true;
  loaderBox.hidden = true;
  errorBox.hidden = true;
  drawingsBox.hidden = false;
  hint.textContent = 'Drag to pan · scroll or pinch to zoom · double-click to fit';
  drawingList.textContent = '';
  DRAWINGS[kind].forEach(([label, src], i) => {
    const b = document.createElement('button');
    b.className = 'pill';
    b.type = 'button';
    b.textContent = label;
    b.setAttribute('aria-pressed', i === 0 ? 'true' : 'false');
    b.addEventListener('click', () => {
      drawingList.querySelectorAll('button').forEach((x) => x.setAttribute('aria-pressed', x === b ? 'true' : 'false'));
      drawingImg.alt = label;
      drawingImg.src = src;
    });
    drawingList.appendChild(b);
  });
  drawingImg.alt = DRAWINGS[kind][0][0];
  drawingImg.src = DRAWINGS[kind][0][1];
  if (drawingImg.complete) fitDrawing();
}

/* --- Tabs ----------------------------------------------------------------- */

const tabs = document.querySelectorAll('.options .pill');
function openTab(k) {
  tabs.forEach((x) => x.setAttribute('aria-pressed', x.dataset.tab === k ? 'true' : 'false'));
  if (k === 'plans' || k === 'sections') showDrawings(k);
  else show3D(k);
}
tabs.forEach((t) => t.addEventListener('click', () => {
  history.replaceState(null, '', '#' + t.dataset.tab);
  openTab(t.dataset.tab);
}));

// #structure, #plans or #sections opens that tab directly.
const start = location.hash.slice(1);
openTab(['model', 'structure', 'plans', 'sections'].includes(start) ? start : 'model');
