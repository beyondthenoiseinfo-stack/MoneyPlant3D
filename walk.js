// Shared first-person walkthrough engine for the shops.
// Plan coordinates come from Blender (x, y); glTF is Y-up, so plan (x, y) -> three (x, -y).
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import { Reflector } from 'three/addons/objects/Reflector.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';

const EYE = 1.62, RADIUS = 0.32, WALK = 1.7, RUN = 3.4;
// every corner-wing shop shares this outline (clockwise)
const ROOM = [[0, 0], [26.6, 0], [28.6, -15.8], [-3.35, -8.1]];

function insideRoom(x, y, m, R = ROOM) {
  for (let i = 0; i < R.length; i++) {
    const [ax, ay] = R[i], [bx, by] = R[(i + 1) % R.length];
    let tx = bx - ax, ty = by - ay; const L = Math.hypot(tx, ty); tx /= L; ty /= L;
    if ((x - ax) * -ty + (y - ay) * tx > -m) return false;
  }
  return true;
}
function inPoly(x, y, p) {
  let c = false;
  for (let i = 0, j = p.length - 1; i < p.length; j = i++) {
    const [xi, yi] = p[i], [xj, yj] = p[j];
    if (((yi > y) !== (yj > y)) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) c = !c;
  }
  return c;
}
function distToPoly(x, y, p) {
  let d = Infinity;
  for (let i = 0, j = p.length - 1; i < p.length; j = i++) {
    const [ax, ay] = p[j], [bx, by] = p[i]; const vx = bx - ax, vy = by - ay;
    const t = Math.max(0, Math.min(1, ((x - ax) * vx + (y - ay) * vy) / (vx * vx + vy * vy || 1)));
    d = Math.min(d, Math.hypot(x - (ax + t * vx), y - (ay + t * vy)));
  }
  return d;
}

// The models are glTF JSON with the geometry inlined as base64 (the host serves .json, not .glb).
// Rebuild a binary GLB in memory so nothing is fetched from a data: URL.
async function fetchModel(url, sizeHint, onProgress, blobs) {
  const r = await fetch(url);
  if (!r.ok) throw new Error('model ' + r.status);
  const total = sizeHint || +r.headers.get('content-length') || 0;
  const reader = r.body.getReader(); const parts = []; let got = 0;
  for (;;) { const { done, value } = await reader.read(); if (done) break; parts.push(value); got += value.length; onProgress && onProgress(Math.min(got, total), total); }
  const all = new Uint8Array(got); let o = 0; for (const p of parts) { all.set(p, o); o += p.length; }
  const json = JSON.parse(new TextDecoder().decode(all));
  // Pictures sit beside the model as ordinary .jpg files: load them together and hand them over as blobs.
  const dir = url.slice(0, url.lastIndexOf('/') + 1);
  await Promise.all((json.images || []).map(async (im) => {
    if (!im.uri || /^(data|blob):/.test(im.uri)) return;
    const q = await fetch(dir + im.uri); if (!q.ok) throw new Error('picture ' + q.status);
    const b = await q.blob(); got += b.size; onProgress && onProgress(Math.min(got, total), total);
    im.uri = URL.createObjectURL(b); blobs.push(im.uri);
  }));
  const uri = json.buffers[0].uri; delete json.buffers[0].uri;
  const bin = atob(uri.slice(uri.indexOf(',') + 1));
  const binLen = bin.length, binPad = (4 - binLen % 4) % 4;
  const jsonBytes = new TextEncoder().encode(JSON.stringify(json)); const jPad = (4 - jsonBytes.length % 4) % 4;
  const totalLen = 12 + 8 + jsonBytes.length + jPad + 8 + binLen + binPad;
  const buf = new ArrayBuffer(totalLen), dv = new DataView(buf), u8 = new Uint8Array(buf);
  dv.setUint32(0, 0x46546C67, true); dv.setUint32(4, 2, true); dv.setUint32(8, totalLen, true);
  dv.setUint32(12, jsonBytes.length + jPad, true); dv.setUint32(16, 0x4E4F534A, true);
  u8.set(jsonBytes, 20); for (let i = 0; i < jPad; i++) u8[20 + jsonBytes.length + i] = 0x20;
  let p = 20 + jsonBytes.length + jPad;
  dv.setUint32(p, binLen + binPad, true); dv.setUint32(p + 4, 0x004E4942, true); p += 8;
  for (let i = 0; i < binLen; i++) u8[p + i] = bin.charCodeAt(i);
  return buf;
}

export async function start(host, cfg, { onProgress, onReady, onError }) {
  const blocked = (x, y) => {
    const R = cfg.radius || RADIUS;
    if (!insideRoom(x, y, R + (cfg.wallMargin || 0.25), cfg.room || ROOM)) return true;
    for (const [cx, cy, r] of cfg.circles) if (Math.hypot(x - cx, y - cy) < r + R) return true;
    for (const p of cfg.polys) if (inPoly(x, y, p) || distToPoly(x, y, p) < R) return true;
    return false;
  };

  const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.75));
  renderer.setSize(host.clientWidth, host.clientHeight);
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  host.appendChild(renderer.domElement);

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(70, host.clientWidth / host.clientHeight, 0.05, 2000);
  camera.rotation.order = 'YXZ';
  const pmrem = new THREE.PMREMGenerator(renderer);
  scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;

  scene.background = new THREE.Color(0xe8e2d8);   // no outside view: windows read as soft frosted glass

  scene.add(new THREE.HemisphereLight(0xfff1de, 0x6d5f50, cfg.hemi));
  for (const [x, y, z, i] of cfg.lights) { const l = new THREE.PointLight(0xffd9a8, i, 14, 2); l.position.set(x, z, -y); scene.add(l); }
  for (const [x, y, z, tx, ty, tz, i] of cfg.spots) {
    const s = new THREE.SpotLight(0xffd9a8, i, 16, Math.PI / 5, 0.6, 2); s.position.set(x, z, -y); s.target.position.set(tx, tz, -ty); scene.add(s, s.target);
  }
  for (const wp of (cfg.wallPlanes || [])) {
    const [[ax, ay], [bx, by], col, rough] = wp; const L = Math.hypot(bx - ax, by - ay);
    const m = new THREE.Mesh(new THREE.PlaneGeometry(L, 4.2), new THREE.MeshStandardMaterial({ color: col, roughness: rough, metalness: 0, side: THREE.DoubleSide }));
    m.position.set((ax + bx) / 2, 2.1, -(ay + by) / 2); m.rotation.y = Math.atan2(by - ay, bx - ax);
    scene.add(m);
  }
  for (const [x, y, z, w, h, d, col] of cfg.boxes) {
    const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), new THREE.MeshBasicMaterial({ color: col })); m.position.set(x, z, -y); scene.add(m);
  }

  const loader = new GLTFLoader(); loader.setMeshoptDecoder(MeshoptDecoder);
  let gltf; const blobs = [];
  try {
    const glb = await fetchModel(cfg.model, cfg.size, onProgress, blobs);
    gltf = await new Promise((res, rej) => loader.parse(glb, '', res, rej)); blobs.forEach((u) => URL.revokeObjectURL(u));
  } catch (e) { onError && onError(e); renderer.dispose(); renderer.domElement.remove(); return null; }

  gltf.scene.traverse((o) => {
    if (!o.isMesh) return;
    const mats = Array.isArray(o.material) ? o.material : [o.material];
    const out = mats.map((m) => {
      const n = m.name || '';
      if (m.sheen) m.sheen = 0;
      if ((cfg.hideMats || []).includes(n)) return new THREE.MeshBasicMaterial({ visible: false });
      if (n.startsWith('BAKED_')) {
        if (m.map) m.map.anisotropy = 8;
        if (n.includes('Floor') || n.includes('Dance')) {
          const dance = n.includes('Dance');
          const fm = new THREE.MeshStandardMaterial({ color: 0x000000, emissive: dance ? 0xffe2c4 : 0xffffff, emissiveMap: m.map,
            emissiveIntensity: dance ? 2.8 : (cfg.floorGain || 1.0), roughness: 0.4, metalness: 0.0, envMapIntensity: dance ? 0.04 : cfg.floorEnv });
          if (cfg.floorEnvStrict) fm.envMap = scene.environment;
          return fm;
        }
        const bm = new THREE.MeshBasicMaterial({ map: m.map, side: cfg.bakeDouble ? THREE.DoubleSide : THREE.FrontSide });
        if (cfg.bakeGain && !n.includes('Scr_')) bm.color.setScalar(cfg.bakeGain);
        return bm;
      }
      if (n.startsWith('VCOL_')) { const vm = new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.DoubleSide }); vm.color.setScalar(cfg.plantGain || 1); if (cfg.vcolPow) vm.onBeforeCompile = (sh) => { sh.fragmentShader = sh.fragmentShader.replace('#include <color_fragment>', 'diffuseColor.rgb *= pow(vColor.rgb, vec3(' + cfg.vcolPow.toFixed(2) + '));'); }; if (cfg.vcolTint && cfg.vcolTint[n]) vm.color.setRGB(...cfg.vcolTint[n]); return vm; }
      if (cfg.ledColors && n.startsWith('LED_')) return new THREE.MeshBasicMaterial({ side: THREE.DoubleSide, color: new THREE.Color(...(cfg.ledColors[n] || [1.6, 1.7, 1.9])) });
      if (cfg.metalEnv && n.startsWith('Steel_Dark')) { m.envMap = scene.environment; m.envMapIntensity = cfg.metalEnv; return m; }
      if (n.startsWith('Crystal')) return new THREE.MeshPhysicalMaterial({ color: 0xfff6ea, roughness: 0, transparent: true, opacity: 0.32,
        ior: 1.6, envMapIntensity: 4.0, iridescence: 0.6, depthWrite: false });
      if (n.startsWith('Mirror')) return new THREE.MeshStandardMaterial({ color: 0x8a7350, roughness: 0.18, metalness: 1.0, envMapIntensity: 0.9, side: cfg.bakeDouble ? THREE.DoubleSide : THREE.FrontSide });
      if (n.startsWith('Glass_Clear')) return new THREE.MeshBasicMaterial({ color: 0xefe9df, transparent: true, opacity: 0.92 });
      if (n.startsWith('Glass') || n.startsWith('Votive') || n.startsWith('Bottle')) {
        const reeded = n.startsWith('Glass_Reeded'), tint = n.startsWith('Bottle_Green') ? 0x2f6b3a : n.startsWith('Bottle_Amber') ? 0x9a5a1c : n.startsWith('Votive') ? 0xffe3bf : 0xffffff;
        return new THREE.MeshPhysicalMaterial({ color: tint, roughness: reeded ? 0.3 : 0.02, transparent: true,
          opacity: reeded ? 0.75 : n.startsWith('Bottle') ? 0.8 : 0.28, envMapIntensity: 2.0, depthWrite: false });
      }
      if (m.transmission) { m.transmission = 0; m.transparent = true; m.opacity = Math.min(m.opacity, 0.35); }
      if (m.envMapIntensity !== undefined) m.envMapIntensity = m.metalness > 0.5 ? 1.2 : 0.5;
      return m;
    });
    o.material = Array.isArray(o.material) ? out : out[0];
  });
  scene.add(gltf.scene);
  // real mirrors: [x, y, z, width, height, facing] or a round one when height is 0 (width = radius)
  for (const [x, y, z, w, h, f] of (cfg.mirrors || [])) {
    const mr = new Reflector(h ? new THREE.PlaneGeometry(w, h) : new THREE.CircleGeometry(w, 72), { textureWidth: 1280, textureHeight: 800, multisample: 2, color: cfg.mirrorTint || 0x7f7f7f });
    mr.position.set(x, z, -y); mr.rotation.set(f === 'down' ? Math.PI / 2 : 0, f === '-x' ? -Math.PI / 2 : f === '+x' ? Math.PI / 2 : f === '-y' ? 0 : 0, 0); scene.add(mr);
  }

  // reflecting water: rectangles [x, y, z, w, d] or round pools [x, y, z, r]
  const waters = [];
  for (const wt of (cfg.water || [])) {
    const [x, y, z, w, d] = wt.at;
    const shader = { name: 'Water', uniforms: { color: { value: null }, tDiffuse: { value: null }, textureMatrix: { value: null }, tm: { value: 0 }, deep: { value: new THREE.Color(...(wt.deep || [0, 0, 0])) }, amt: { value: wt.clear || 0 }, gloss: { value: wt.gloss || 0 }, gA: { value: new THREE.Vector4(...(wt.skip || [9e3, 9e3, 9e3, 9e3]).slice(0, 4)) }, gB: { value: new THREE.Vector4(...(wt.skip || [0, 0, 0, 0, 9e3, 9e3, 9e3, 9e3]).slice(4, 8)) }, y0: { value: wt.skipFrom || 9e3 } },
      vertexShader: 'uniform mat4 textureMatrix; varying vec4 vUv; varying vec3 wp; void main(){ vUv = textureMatrix * vec4(position,1.0); wp = (modelMatrix * vec4(position,1.0)).xyz; gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }',
      fragmentShader: `uniform sampler2D tDiffuse; uniform vec3 deep; uniform float tm; uniform float amt; uniform float gloss; uniform vec4 gA; uniform vec4 gB; uniform float y0; varying vec4 vUv; varying vec3 wp;
        void main(){
        if (gloss > 0.0) {
          float x = wp.x; if (wp.z > y0 && ((x > gA.x && x < gA.y) || (x > gA.z && x < gA.w) || (x > gB.x && x < gB.y) || (x > gB.z && x < gB.w))) discard;
          vec3 vv = normalize(cameraPosition - wp); float ff = 0.05 + 0.95 * pow(1.0 - clamp(vv.y, 0.0, 1.0), 3.0); vec2 u0 = vUv.xy / vUv.w; vec3 rr = vec3(0.0);
          for (int i = -2; i <= 2; i++) rr += texture2D(tDiffuse, u0 + vec2(0.0, float(i) * 0.006)).rgb; rr /= 5.0;
          gl_FragColor = vec4(rr, clamp(ff * gloss, 0.0, 0.8));
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
          return;
        }
        vec2 p = wp.xz * 5.0; vec2 n = vec2(sin(p.x*1.7+tm*1.1+sin(p.y*1.3-tm*.7))+.5*sin(p.y*4.1+tm*1.9), cos(p.y*1.9-tm*.9+sin(p.x*1.1+tm*.6))+.5*sin(p.x*3.7-tm*1.6));
        vec2 uv = vUv.xy / vUv.w + n * 0.0035; vec3 v = normalize(cameraPosition - wp); float f = 0.06 + 0.94 * pow(1.0 - clamp(dot(v, normalize(vec3(n.x*.03,1.0,n.y*.03))),0.0,1.0), 3.0);
        vec3 r = texture2D(tDiffuse, uv).rgb; vec3 c = mix(deep, r, clamp(f*1.25,0.0,1.0)); gl_FragColor = vec4(c, mix(amt, 1.0, clamp(f*1.4,0.0,1.0)));
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
        }` };
    const m = new Reflector(d ? new THREE.PlaneGeometry(w, d) : new THREE.CircleGeometry(w, 80), { textureWidth: 1024, textureHeight: 640, multisample: 0, shader });
    m.material.transparent = true; m.position.set(x, z, -y); m.rotation.x = -Math.PI / 2; scene.add(m); waters.push(m.material.uniforms.tm);
  }

  const pos = { x: cfg.start[0], y: cfg.start[1] };
  let yaw = Math.atan2(-(cfg.look[0] - pos.x), cfg.look[1] - pos.y), pitch = -0.04;
  const keys = new Set();
  const down = (e) => { const k = e.key.toLowerCase(); if (['w','a','s','d','arrowup','arrowdown','arrowleft','arrowright','shift'].includes(k)) { keys.add(k); e.preventDefault(); } };
  const up = (e) => keys.delete(e.key.toLowerCase());
  const blur = () => keys.clear();
  window.addEventListener('keydown', down); window.addEventListener('keyup', up); window.addEventListener('blur', blur);

  const el = renderer.domElement; let dragging = false, lx = 0, ly = 0;
  const look = (dx, dy, s) => { yaw -= dx * s; pitch = Math.max(-1.35, Math.min(1.35, pitch - dy * s)); };
  const md = (e) => { dragging = true; lx = e.clientX; ly = e.clientY;
    try { const r = el.requestPointerLock && el.requestPointerLock(); if (r && r.catch) r.catch(() => {}); } catch (_) {} };
  const mu = () => { dragging = false; };
  const mm = (e) => {
    if (document.pointerLockElement === el) { look(e.movementX, e.movementY, 0.0022); return; }
    if (!dragging) return; look(e.clientX - lx, e.clientY - ly, 0.004); lx = e.clientX; ly = e.clientY;
  };
  el.addEventListener('mousedown', md); window.addEventListener('mouseup', mu); window.addEventListener('mousemove', mm);
  const onResize = () => { camera.aspect = host.clientWidth / host.clientHeight; camera.updateProjectionMatrix(); renderer.setSize(host.clientWidth, host.clientHeight); };
  window.addEventListener('resize', onResize);

  let last = performance.now(), running = true, bob = 0;
  function frame(now) {
    if (!running) return;
    const dt = Math.min(0.05, (now - last) / 1000); last = now;
    let f = 0, r = 0;
    if (keys.has('w') || keys.has('arrowup')) f += 1;
    if (keys.has('s') || keys.has('arrowdown')) f -= 1;
    if (keys.has('d')) r += 1;
    if (keys.has('a')) r -= 1;
    if (keys.has('arrowleft')) yaw += 1.6 * dt;
    if (keys.has('arrowright')) yaw -= 1.6 * dt;
    if (f || r) {
      const sp = (keys.has('shift') ? RUN : WALK) * dt / Math.hypot(f, r);
      const fx = -Math.sin(yaw), fy = Math.cos(yaw), rx = Math.cos(yaw), ry = Math.sin(yaw);
      const dx = (fx * f + rx * r) * sp, dy = (fy * f + ry * r) * sp;
      if (!blocked(pos.x + dx, pos.y)) pos.x += dx;
      if (!blocked(pos.x, pos.y + dy)) pos.y += dy;
      bob += dt * (keys.has('shift') ? 11 : 7.5);
    }
    camera.position.set(pos.x, EYE + Math.sin(bob) * 0.012, -pos.y);
    camera.rotation.set(pitch, yaw, 0);
    for (const u of waters) u.value = now / 1000;
    renderer.render(scene, camera);
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
  onReady && onReady();
  return {
    setPose(x, y, yw, p) { pos.x = x; pos.y = y; yaw = yw; if (p !== undefined) pitch = p; },
    stop() {
      running = false;
      window.removeEventListener('keydown', down); window.removeEventListener('keyup', up); window.removeEventListener('blur', blur);
      window.removeEventListener('mouseup', mu); window.removeEventListener('mousemove', mm); window.removeEventListener('resize', onResize);
      if (document.pointerLockElement) document.exitPointerLock();
      renderer.dispose(); pmrem.dispose(); el.remove();
    }
  };
}
