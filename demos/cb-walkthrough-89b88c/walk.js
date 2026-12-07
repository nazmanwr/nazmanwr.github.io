// ---------------------------------------------------------------------------
// walk.js — first-person walkthrough of an interior, in the browser.
//
// The model comes from the Unreal Engine scene, exported to glTF at full
// detail. Textured materials are rebuilt here from materials.json: each one's
// own texture (tex/, original aspect ratio) at its real-world tiling, which a
// glTF material bake cannot keep. Unreal's hundreds of ceiling lights are not
// exported: a room environment, a sky/ground fill and a sun light it instead.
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

const NIGHT = 'night' in document.body.dataset;
const scene = new THREE.Scene();
const pmrem = new THREE.PMREMGenerator(renderer);
if (NIGHT) {
  // Night: a dark sky, a faint warm fill, and reflections of a dim room lit by warm spots. The light
  // itself comes from the model's fixtures (see the light pool below) and its glowing materials.
  scene.background = new THREE.Color(0x06080d);
  scene.environment = pmrem.fromScene(nightEnvironment(), 0.04).texture;
  scene.add(new THREE.HemisphereLight(0x9a6a42, 0x2a1a10, 0.7));
  scene.add(new THREE.AmbientLight(0x8a6040, 1.3)); // mild even fill, so shadowed corners and ceilings still read
} else {
  scene.background = new THREE.Color(0xdfe7ee);
  scene.environment = pmrem.fromScene(new RoomEnvironment(renderer), 0.04).texture;
  scene.add(new THREE.HemisphereLight(0xfff4e6, 0x6b5a48, 0.55));
  const sun = new THREE.DirectionalLight(0xfff1dc, 1.2);
  sun.position.set(-30, 40, 20);
  scene.add(sun);
}

// A dark warm room with a few bright amber patches, for metal and gloss to reflect at night.
function nightEnvironment() {
  const env = new THREE.Scene();
  const box = new THREE.Mesh(new THREE.BoxGeometry(12, 4, 12), new THREE.MeshBasicMaterial({ color: 0x120c08, side: THREE.BackSide }));
  box.position.y = 1.5;
  env.add(box);
  const warm = (w, h, x, y, z, rx, ry, strength) => {
    const m = new THREE.Mesh(new THREE.PlaneGeometry(w, h), new THREE.MeshBasicMaterial({ color: new THREE.Color(1, 0.62, 0.3).multiplyScalar(strength), side: THREE.DoubleSide }));
    m.position.set(x, y, z); m.rotation.set(rx, ry, 0); env.add(m);
  };
  for (const [x, z] of [[-3, -3], [3, -3], [-3, 3], [3, 3], [0, 0]]) warm(0.5, 0.5, x, 3.45, z, Math.PI / 2, 0, 12); // downlights
  warm(10, 0.15, 0, 0.1, -5.9, 0, 0, 6);  // LED strips low on the walls
  warm(10, 0.15, 0, 0.1, 5.9, 0, Math.PI, 6);
  warm(0.15, 10, 5.9, 0.1, 0, -Math.PI / 2, Math.PI / 2, 6);
  return env;
}

// Bloom: bright lamps and glowing materials bleed softly, as in a night photograph.
let composer = null;
if (NIGHT) {
  const [{ EffectComposer }, { RenderPass }, { UnrealBloomPass }, { OutputPass }] = await Promise.all([
    import('three/addons/postprocessing/EffectComposer.js'), import('three/addons/postprocessing/RenderPass.js'),
    import('three/addons/postprocessing/UnrealBloomPass.js'), import('three/addons/postprocessing/OutputPass.js')]);
  composer = { EffectComposer, RenderPass, UnrealBloomPass, OutputPass };
}

const camera = new THREE.PerspectiveCamera(70, 1, 0.05, 500);
camera.rotation.order = 'YXZ';
let yaw = 0, pitch = 0;

let bloom = null;
if (composer) {
  const c = new composer.EffectComposer(renderer);
  c.addPass(new composer.RenderPass(scene, camera));
  // strength, radius, threshold: only what is brighter than white after exposure blooms.
  bloom = new composer.UnrealBloomPass(new THREE.Vector2(256, 256), 0.35, 0.35, 0.95);
  c.addPass(bloom);
  c.addPass(new composer.OutputPass());
  composer = c;
}
renderer.toneMappingExposure = NIGHT ? 1.05 : 0.85;

function resize() {
  const w = stage.clientWidth || innerWidth, h = stage.clientHeight || innerHeight;
  renderer.setSize(w, h, false);
  if (composer) {
    composer.setPixelRatio(renderer.getPixelRatio());
    composer.setSize(w, h);
  }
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

// Only triangles that start below yMax are kept: the rays never go above eye level, so ceilings,
// lights and fans would only cost memory. A very dense small object (a vase, a plant, a sculpture) collides
// as its bounding box: walking only needs to stop short of it, not trace its every curve.
const UNIT_BOX = new THREE.BoxGeometry(1, 1, 1);
// area: [minX, minZ, maxX, maxZ] the grid covers (around the views), so the ground and the
// neighbouring buildings' huge triangles are not listed in thousands of cells each.
function buildGrid(meshes, yMax = Infinity, area = [-Infinity, -Infinity, Infinity, Infinity]) {
  let cap = 1 << 16;
  tris = new Float32Array(cap * 9);
  const lists = new Map();
  const v = new THREE.Vector3(), box = new THREE.Box3();
  let t = 0;
  for (const m of meshes) {
    if (!m.geometry.boundingBox) m.geometry.computeBoundingBox();
    if (box.copy(m.geometry.boundingBox).applyMatrix4(m.matrixWorld).min.y > yMax) continue;
    if (box.max.x < area[0] || box.max.z < area[1] || box.min.x > area[2] || box.min.z > area[3]) continue;
    let geo = m.geometry, mw = m.matrixWorld;
    const triCount = (geo.index ? geo.index.count : geo.attributes.position.count) / 3;
    const size = box.getSize(new THREE.Vector3());
    if (triCount > 2000 && Math.max(size.x, size.z) < 1.5 && size.y < 2.5) {
      geo = UNIT_BOX;
      mw = new THREE.Matrix4().compose(box.getCenter(new THREE.Vector3()), new THREE.Quaternion(), size.max(new THREE.Vector3(1e-3, 1e-3, 1e-3)));
    }
    const pos = geo.attributes.position, idx = geo.index;
    const n = idx ? idx.count : pos.count;
    for (let i = 0; i < n; i += 3) {
      if (t === cap) { const bigger = new Float32Array(cap * 2 * 9); bigger.set(tris); tris = bigger; cap *= 2; }
      let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity, minY = Infinity;
      for (let k = 0; k < 3; k++) {
        v.fromBufferAttribute(pos, idx ? idx.getX(i + k) : i + k).applyMatrix4(mw);
        tris[t * 9 + k * 3] = v.x; tris[t * 9 + k * 3 + 1] = v.y; tris[t * 9 + k * 3 + 2] = v.z;
        minX = Math.min(minX, v.x); maxX = Math.max(maxX, v.x); minZ = Math.min(minZ, v.z); maxZ = Math.max(maxZ, v.z);
        minY = Math.min(minY, v.y);
      }
      if (minY > yMax) continue; // not counted: the next triangle overwrites it
      if (maxX < area[0] || maxZ < area[1] || minX > area[2] || minZ > area[3]) continue;
      minX = Math.max(minX, area[0]); minZ = Math.max(minZ, area[1]); maxX = Math.min(maxX, area[2]); maxZ = Math.min(maxZ, area[3]);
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
  tris = tris.slice(0, t * 9);
  return t;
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

// Geometry as plain float attributes (position, normal, uv), non-indexed, so every mesh merges.
function plainGeometry(src) {
  const g = new THREE.BufferGeometry();
  for (const name of ['position', 'normal', 'uv']) {
    const a = src.attributes[name];
    if (!a) continue;
    const out = new Float32Array(a.count * a.itemSize), get = [a.getX, a.getY, a.getZ, a.getW];
    for (let i = 0; i < a.count; i++) for (let c = 0; c < a.itemSize; c++) out[i * a.itemSize + c] = get[c].call(a, i); // un-quantizes
    g.setAttribute(name, new THREE.BufferAttribute(out, a.itemSize));
  }
  if (src.index) g.setIndex(src.index.clone());
  const flat = g.index ? g.toNonIndexed() : g;
  if (!flat.attributes.normal) flat.computeVertexNormals();
  if (!flat.attributes.uv) flat.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(flat.attributes.position.count * 2), 2));
  return flat;
}

function flipWinding(g) {
  for (const a of Object.values(g.attributes)) {
    const s = a.itemSize, arr = a.array;
    for (let t = 0; t < a.count; t += 3) for (let c = 0; c < s; c++) {
      const i1 = (t + 1) * s + c, i2 = (t + 2) * s + c, tmp = arr[i1];
      arr[i1] = arr[i2]; arr[i2] = tmp;
    }
  }
}

// The Unreal material scales (and for some, swaps) the model's UVs: do the same here.
// uv drives the colour texture, uv1 the detail normal map (which has its own scale).
function tileUVs(g, def) {
  const uv = g.attributes.uv.array, n = uv.length / 2;
  const make = (sc) => {
    const out = new Float32Array(uv.length);
    for (let i = 0; i < n; i++) {
      const u = uv[2 * i], v = uv[2 * i + 1];
      out[2 * i] = (def.rot ? v : u) * sc[0];
      out[2 * i + 1] = (def.rot ? u : v) * sc[1];
    }
    return new THREE.BufferAttribute(out, 2);
  };
  if (def.uv1) g.setAttribute('uv1', make(def.uv1));
  g.setAttribute('uv', make(def.uv || [1, 1]));
}

const texCache = new Map();
// One 0-100% counter: the model download is 0-90 (GitHub Pages gzips it, so the browser often gets
// no Content-Length: the page's data-size, the uncompressed bytes, stands in), building the scene
// 90-92, textures 92-100. The loader goes away at 100%.
const modelSize = +document.body.dataset.size || 0;
let shownPct = -1;
function progress(p) {
  const pct = Math.max(shownPct, Math.min(100, Math.floor(p)));
  if (pct !== shownPct) { shownPct = pct; status.textContent = `Loading… ${pct}%`; }
}
progress(0);
let texDone = 0, texTotal = 0, sceneReady = false;
function finishIfReady() {
  if (!sceneReady || texDone < texTotal) return;
  progress(100);
  setTimeout(() => { loaderEl.hidden = true; }, 150);
}
const texManager = new THREE.LoadingManager();
texManager.onProgress = (url, loaded, total) => {
  texDone = loaded; texTotal = total;
  if (sceneReady) progress(92 + 8 * loaded / total);
  finishIfReady();
};
texManager.onError = () => { texDone++; finishIfReady(); };
const texLoader = new THREE.TextureLoader(texManager);
function tex(file, srgb) {
  const key = file + (srgb ? ':s' : ':l');
  if (!texCache.has(key)) {
    const t = texLoader.load('tex/' + file);
    t.flipY = false; // glTF / Unreal UV origin is the top left
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
    t.anisotropy = renderer.capabilities.getMaxAnisotropy();
    texCache.set(key, t);
  }
  return texCache.get(key);
}

function makeMaterial(def) {
  const m = new THREE.MeshStandardMaterial({
    color: new THREE.Color(...def.color),
    roughness: def.rough ?? 0.8,
    metalness: def.metal ?? 0,
    side: THREE.DoubleSide, // Unreal's surfaces are two-sided
  });
  if (def.map) m.map = tex(def.map, true);
  if (def.normal) {
    m.normalMap = tex(def.normal, false);
    m.normalMap.channel = 1;
    m.normalScale.set(def.normalScale, -def.normalScale); // Unreal normal maps are DirectX style (green down)
  }
  if (def.height) reliefMaterial(m, def);
  if (def.glass) { m.transparent = true; m.opacity = Math.max(def.opacity, 0.15); m.depthWrite = false; }
  // Glow (materials.json "glow": strength): the surface lights up in its own colours, texture included.
  if (def.glow) {
    m.emissive.copy(m.map ? new THREE.Color(1, 1, 1) : m.color);
    if (m.map) m.emissiveMap = m.map;
    m.emissiveIntensity = def.glow;
  }
  return m;
}

// Relief (displacement): the height map shifts the texture as it would be seen on the real
// raised tiles and recessed grout (parallax occlusion: the grout hides behind the tile edges as you
// walk past), and its normal map makes every tile edge catch the lamps. Real geometry for 3 mm grout
// would need millions of triangles; this gives the same look at a few texture reads per pixel.
const RELIEF_GLSL = /* glsl */ `
uniform sampler2D reliefMap;
uniform float reliefDepth; // metres
vec2 reliefUv(vec2 uv) {
  vec3 p = -vViewPosition;
  vec3 q0 = dFdx(p), q1 = dFdy(p);
  vec2 st0 = dFdx(uv), st1 = dFdy(uv);
  vec3 N = normalize(cross(q0, q1));
  vec3 V = normalize(vViewPosition);
  if (dot(N, V) < 0.0) N = -N;
  vec3 q1perp = cross(q1, N), q0perp = cross(N, q0);
  float det = dot(q0, q1perp);
  float fade = 1.0 - smoothstep(4.0, 9.0, length(p));
  if (abs(det) < 1e-14 || fade <= 0.0) return uv;
  vec3 gu = (q1perp * st0.x + q0perp * st1.x) / det; // how u and v change per metre on the surface
  vec3 gv = (q1perp * st0.y + q0perp * st1.y) / det;
  vec2 dir = -vec2(dot(gu, V), dot(gv, V)) / max(dot(N, V), 0.3) * reliefDepth * fade;
  const int STEPS = 10;
  float layer = 1.0 / float(STEPS), d = 0.0, gap = 0.0, prevGap = 0.0;
  vec2 cur = uv, prev = uv;
  for (int i = 0; i <= STEPS; i++) {
    gap = (1.0 - textureGrad(reliefMap, cur, st0, st1).r) - d; // surface depth below the ray here
    if (gap <= 0.0) break;
    prev = cur; prevGap = gap; d += layer; cur = uv + dir * d;
  }
  return gap <= 0.0 && prevGap > 0.0 ? mix(prev, cur, prevGap / (prevGap - gap)) : cur;
}
`;
function reliefMaterial(m, def) {
  m.normalMap = tex(def.reliefNormal, false); // OpenGL style, same UVs as the colour map
  m.normalScale.set(1, 1);
  const height = tex(def.height, false);
  m.customProgramCacheKey = () => 'relief';
  m.onBeforeCompile = (sh) => {
    sh.uniforms.reliefMap = { value: height };
    sh.uniforms.reliefDepth = { value: def.depth };
    sh.fragmentShader = sh.fragmentShader
      .replace('void main() {', RELIEF_GLSL + 'void main() {\n\tvec2 reliefUvP = reliefUv( vMapUv );')
      .replace('#include <map_fragment>', THREE.ShaderChunk.map_fragment.replaceAll('vMapUv', 'reliefUvP'))
      .replace('#include <normal_fragment_maps>', THREE.ShaderChunk.normal_fragment_maps.replaceAll('vNormalMapUv', 'reliefUvP'));
  };
}

// A clear coat over the unchanged texture and colour (ceramic glaze, lacquer).
function coatedMaterial(def, coat, coatRough, rough) {
  const base = makeMaterial(def);
  const m = new THREE.MeshPhysicalMaterial();
  THREE.MeshStandardMaterial.prototype.copy.call(m, base);
  m.defines = { STANDARD: '', PHYSICAL: '' }; // the standard copy resets these
  m.clearcoat = coat; m.clearcoatRoughness = coatRough;
  if (rough !== undefined) m.roughness = rough;
  return m;
}
// Ceramic: matt glaze, only a soft sheen.
const ceramicMaterial = (def) => coatedMaterial(def, 0.2, 0.6, Math.max(def.rough ?? 0.7, 0.7));
// Lacquer: def.lacquer is the sheen (0.2 = 20% matt lacquer): a thin satin coat, mostly matt.
const lacquerMaterial = (def) => coatedMaterial(def, 0.35 + def.lacquer, 0.75 - def.lacquer);

/* --- Night lights ----------------------------------------------------------- */
// Every lamp in the model (Unreal's downlights and table spots, pendants, glowing materials) is a
// fixture. A phone cannot shade hundreds of lights, so a fixed pool of real lights follows you:
// the fixtures nearest the eye (ahead counts more than behind) get one, fading in and out.

const fixtures = []; // { pos, down, colour, power }
const LAMP = /Downlight|TableSpot|Spot_LED|Pendant|Bulb|LED|Glow|Lamp|Tube_Light|Diffuser/i;
function findFixtures(meshes) {
  const seen = new Set();
  const box = new THREE.Box3();
  for (const m of meshes) {
    const name = m.material.name || '';
    const def = mats[name];
    const glowing = def ? def.glow : (m.material.emissiveIntensity > 0 && m.material.emissive.getHSL({}).l > 0.05 && LAMP.test(name));
    if (!glowing) continue;
    m.geometry.computeBoundingBox();
    box.copy(m.geometry.boundingBox).applyMatrix4(m.matrixWorld);
    const size = box.getSize(new THREE.Vector3());
    const pos = box.getCenter(new THREE.Vector3());
    const key = [pos.x, pos.y, pos.z].map((v) => Math.round(v / 0.4)).join(',');
    if (seen.has(key)) continue;
    seen.add(key);
    const down = /Downlight|TableSpot|Spot/i.test(name + m.name);
    const colour = def ? (def.map ? new THREE.Color(1, 0.72, 0.45) : new THREE.Color(...def.color)) : m.material.emissive.clone();
    // A small lamp is a point of light; a glowing panel lights in proportion to its size.
    const area = Math.max(size.x * size.y, size.y * size.z, size.x * size.z);
    const power = down ? 1 : Math.min(3, 0.6 + area * 2) * (def ? Math.min(1.5, def.glow / 2) : 1);
    if (down) pos.y = box.min.y - 0.02;
    fixtures.push({ pos, down, colour: colour.lerp(new THREE.Color(1, 0.6, 0.32), 0.75), power });
  }
  // Lights the page adds by hand (data-lights): [{ pos: [x,y,z], aim: [x,y,z] for a spot, power }].
  for (const x of JSON.parse(document.body.dataset.lights || '[]')) {
    fixtures.push({ pos: new THREE.Vector3(...x.pos), down: !!x.aim, aim: x.aim && new THREE.Vector3(...x.aim),
      colour: new THREE.Color(1, 0.66, 0.4), power: x.power ?? 1, placed: true });
  }
  // Rooms the page dims (data-dim): [{ box: [xMin, xMax, zMin, zMax], scale }] multiplies the lights inside.
  for (const z of JSON.parse(document.body.dataset.dim || '[]')) for (const f of fixtures) {
    const [x0, x1, z0, z1] = z.box;
    if (f.pos.x >= x0 && f.pos.x <= x1 && f.pos.z >= z0 && f.pos.z <= z1) f.power *= z.scale;
  }
  // The pool, created once so shaders compile once.
  const nSpot = touch ? 6 : 14, nPoint = touch ? 4 : 10;
  for (let i = 0; i < nSpot + nPoint; i++) {
    const spot = i < nSpot;
    const l = spot ? new THREE.SpotLight(0xffb070, 0, 9, 0.95, 1, 2) : new THREE.PointLight(0xffb070, 0, 7, 2);
    if (spot) scene.add(l.target);
    l.userData = { fixture: null, level: 0 };
    scene.add(l);
    lights.push(l);
  }
  window.__fixtures = fixtures.length;
}
const lights = [];
const SPOT_CANDELA = 12, POINT_CANDELA = 6;
let pickTimer = 0;
const ahead = new THREE.Vector3();
function updateLights(dt) {
  pickTimer -= dt;
  if (pickTimer <= 0) {
    pickTimer = 0.3;
    camera.getWorldDirection(ahead);
    const score = (f) => {
      const dx = f.pos.x - camera.position.x, dy = f.pos.y - camera.position.y, dz = f.pos.z - camera.position.z;
      const d = Math.hypot(dx, dy * 2, dz); // other floors count as far
      const w = f.placed ? 0.45 : 1; // hand-placed accent lights win over plain downlights nearby
      return ((dx * ahead.x + dz * ahead.z) < 0 ? d * 1.6 : d) * w;
    };
    for (const spot of [true, false]) {
      const pool = lights.filter((l) => l.isSpotLight === spot);
      const wanted = fixtures.filter((f) => f.down === spot).map((f) => [score(f), f]).sort((a, b) => a[0] - b[0]).slice(0, pool.length).map((x) => x[1]);
      const keep = new Set(wanted);
      for (const l of pool) if (l.userData.fixture) l.userData.leaving = !keep.has(l.userData.fixture);
      const taken = new Set(pool.filter((l) => !l.userData.leaving).map((l) => l.userData.fixture));
      const free = pool.filter((l) => !l.userData.fixture);
      for (const f of wanted) if (!taken.has(f) && free.length) {
        const l = free.pop();
        l.userData.fixture = f; l.userData.level = 0; l.userData.leaving = false;
        l.position.copy(f.pos); l.color.copy(f.colour);
        if (l.isSpotLight) { if (f.aim) l.target.position.copy(f.aim); else l.target.position.set(f.pos.x, f.pos.y - 3, f.pos.z); l.target.updateMatrixWorld(); }
      }
    }
  }
  for (const l of lights) {
    const u = l.userData;
    if (!u.fixture) { l.intensity = 0; continue; }
    u.level = Math.max(0, Math.min(1, u.level + (u.leaving ? -dt : dt) / 0.4));
    if (u.leaving && u.level === 0) { u.fixture = null; u.leaving = false; l.intensity = 0; continue; }
    l.intensity = u.level * u.fixture.power * (l.isSpotLight ? SPOT_CANDELA : POINT_CANDELA);
  }
}

const url = document.body.dataset.model;
let mats = {}, stats = null;
const mem = (label) => { if (performance.memory) (window.__mem ??= []).push(label + ' ' + Math.round(performance.memory.usedJSHeapSize / 1048576)); };
const matsReady = fetch(document.body.dataset.materials).then((r) => r.json()).then((j) => { mats = j; }).catch(() => {});
new GLTFLoader().load(url, async (gltf) => {
  await matsReady;
  progress(90);
  setTimeout(() => { try { build(); } catch (err) { showError(err); } }, 30);
  function build() {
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
    const yMax = views.length ? Math.max(...views.map((v) => v.position.y)) + 0.8 : Infinity;
    mem('loaded');
    const PAD = 25; // m around the views
    const area = views.length ? [Math.min(...views.map((v) => v.position.x)) - PAD, Math.min(...views.map((v) => v.position.z)) - PAD,
      Math.max(...views.map((v) => v.position.x)) + PAD, Math.max(...views.map((v) => v.position.z)) + PAD] : undefined;
    const collisionTris = buildGrid(meshes, yMax, area);
    mem('grid');
    if (NIGHT) findFixtures(meshes);

    // Drawing: a shape repeated INSTANCE_MIN times or more (chairs, glass blocks, rods...) is drawn as
    // one GPU instanced mesh, stored once; everything else is merged per material. Copying every
    // repeat out in full would take hundreds of MB and crash phones.
    const INSTANCE_MIN = 3;
    const uses = new Map();
    for (const m of meshes) uses.set(m.geometry, (uses.get(m.geometry) || 0) + 1);
    const materials = new Map();
    const materialFor = (src) => {
      const def = mats[src.name];
      const key = def ? 'n:' + src.name : src.uuid;
      if (!materials.has(key)) {
        const material = def ? (def.ceramic ? ceramicMaterial(def) : def.lacquer ? lacquerMaterial(def) : makeMaterial(def)) : src;
        // Unreal's lamp materials carry physical strengths (thousands of nits); on screen a few
        // times white is enough to read as a lamp and bloom.
        if (!def && material.emissiveIntensity > 4) {
          material.emissiveIntensity = NIGHT ? 5 : 1;
          if (NIGHT) material.emissive.lerp(new THREE.Color(1, 0.62, 0.34), 0.6); // warm 2700 K lamps
        }
        if (material.map) material.map.anisotropy = renderer.capabilities.getMaxAnisotropy();
        if ('envMapIntensity' in material) material.envMapIntensity = 0.6;
        materials.set(key, { key, material, def });
      }
      return materials.get(key);
    };
    const byMat = new Map(), instanced = new Map();
    for (const m of meshes) {
      const mat = materialFor(m.material);
      // A mirrored copy (negative scale) comes out inside out: its triangles are put back the right way round.
      const mirrored = m.matrixWorld.determinant() < 0;
      if (uses.get(m.geometry) >= INSTANCE_MIN) {
        const key = m.geometry.uuid + '|' + mat.key + (mirrored ? '|m' : '');
        if (!instanced.has(key)) instanced.set(key, { geometry: m.geometry, mat, mirrored, matrices: [] });
        instanced.get(key).matrices.push(m.matrixWorld.clone());
        continue;
      }
      const g = plainGeometry(m.geometry).applyMatrix4(m.matrixWorld);
      if (mirrored) flipWinding(g);
      if (!byMat.has(mat.key)) byMat.set(mat.key, { mat, geoms: [] });
      byMat.get(mat.key).geoms.push(g);
    }
    // Once a buffer is on the GPU its JavaScript copy is dropped: nothing reads it again (collision has
    // its own triangles), and on a phone that copy is the difference between loading and crashing.
    function dropAfterUpload() { this.array = null; }
    const add = (mesh, material) => {
      mesh.geometry.computeBoundingSphere();
      if (mesh.isInstancedMesh) mesh.computeBoundingSphere();
      for (const a of Object.values(mesh.geometry.attributes)) a.onUpload(dropAfterUpload);
      mesh.matrixAutoUpdate = false;
      if (material.transparent) mesh.renderOrder = 1;
      scene.add(mesh);
    };
    let dropped = 0;
    for (const { mat, geoms } of byMat.values()) {
      const merged = mergeGeometries(geoms, false);
      if (!merged) { dropped += geoms.length; continue; }
      if (mat.def) tileUVs(merged, mat.def);
      add(new THREE.Mesh(merged, mat.material), mat.material);
    }
    for (const { geometry, mat, mirrored, matrices } of instanced.values()) {
      const g = plainGeometry(geometry);
      if (mirrored) flipWinding(g);
      if (mat.def) tileUVs(g, mat.def);
      const im = new THREE.InstancedMesh(g, mat.material, matrices.length);
      matrices.forEach((mx, i) => im.setMatrixAt(i, mx));
      add(im, mat.material);
    }
    if (dropped) console.warn('walkthrough: could not merge', dropped, 'meshes');
    mem('drawn');
    stats = { merged: byMat.size, instancedMeshes: instanced.size, collisionTris };

    views.forEach((v, i) => viewsEl.add(new Option(v.name, i)));
    const start = Math.max(0, views.findIndex((v) => v.key === document.body.dataset.start));
    viewsEl.value = start;
    if (views.length) goTo(views[start]);
    else { const b = new THREE.Box3().setFromObject(root); goTo({ position: b.getCenter(new THREE.Vector3()), yaw: 0 }); }
    if (!views.length) viewsEl.parentElement.hidden = true;

    sceneReady = true;
    progress(texTotal ? 92 + 8 * texDone / texTotal : 92);
    finishIfReady();
    window.__walk = { camera, views, goTo, fixtures, look: (y, p) => { yaw = y; pitch = p; }, scene, meshCount: meshes.length, dropped, stats }; // for automated checks
    let last = performance.now();
    renderer.setAnimationLoop((now) => {
      const dt = Math.min(0.05, (now - last) / 1000);
      step(dt);
      last = now;
      if (NIGHT) updateLights(dt);
      if (composer) composer.render(); else renderer.render(scene, camera);
    });
  }
}, (e) => {
  // The loader counts unpacked bytes; a gzipped response's Content-Length is the packed size
  // (22 of 49 MB for C&B), so the page's own uncompressed size comes first.
  const total = modelSize || e.total;
  if (total) progress(Math.min(89, 90 * e.loaded / total));
}, showError);

function showError(err) {
  loaderEl.hidden = true;
  const box = document.getElementById('error');
  box.hidden = false;
  box.querySelector('.message').textContent = String(err && err.message || err);
}
addEventListener('unhandledrejection', (e) => { if (!window.__walk) showError(e.reason); });
addEventListener('error', (e) => { if (!window.__walk) showError(e.error || e.message); });
renderer.domElement.addEventListener('webglcontextlost', (e) => {
  e.preventDefault();
  showError('The phone’s graphics memory ran out. Close other apps and reload the page.');
});
