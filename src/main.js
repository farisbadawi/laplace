// Laplace app controller: sources (camera, video file, simulator), the frame loop, the
// live overlays, the twin and the panels. There is no calibration: the wheel is found and
// followed automatically (see wheelfind.js).

import { colorOf, TAU } from './wheel.js';
import { WheelProfile, PRESETS } from './learning.js';
import { Pipeline } from './pipeline.js';
import { fitEllipse, frontAngle } from './geometry.js';
import { ballAt, rotorAt } from './physics.js';
import { WheelSim, TRUE_WHEEL } from './synth/sim.js';
import { WheelRenderer } from './synth/render.js';
import { HandShake } from './synth/shake.js';
import { TwinView } from './ui/twin.js';
import { drawConfidence } from './ui/charts.js';

const $ = (id) => document.getElementById(id);

// ---------------------------------------------------------------- settings
const SKEY = 'laplace.settings.v4';
const settings = Object.assign({
  preset: 'casino', lockMode: 'late', lockLead: 3, lockAfter: 3, voice: true, ghosts: true,
  simType: 'european', simCam: 'mid', simTruth: 'real', simShake: true,
}, safeJSON(localStorage.getItem(SKEY)));
function safeJSON(s) { try { return JSON.parse(s) || {}; } catch { return {}; } }
const saveSettings = () => localStorage.setItem(SKEY, JSON.stringify(settings));

const SIM_CAMS = {
  high: { dist: 1.5, elev: 1.15, azim: -1.2 },
  mid: { dist: 1.5, elev: 0.95, azim: -1.2 },
  low: { dist: 1.6, elev: 0.6, azim: 0.4 },
};
const IDEAL = { ...TRUE_WHEEL, wcSd: 0.002, paramSd: 0.01, tauFsd: 0.02, kickSd: 0.02, bounceSd: 0.4, tiltAmp: 0 };

// ---------------------------------------------------------------- state
const profiles = {
  real: new WheelProfile(localStorage, 'laplace.profile.real.v3'),
  sim: new WheelProfile(localStorage, 'laplace.profile.sim.v3'),
};
profiles.real.setPreset(settings.preset);
profiles.sim.setPreset('casino');
let profile = profiles.real;
let pipe = makePipe();

const video = $('video');
const view = $('viewCanvas');
const vctx = view.getContext('2d');
const proc = document.createElement('canvas');
const pctx = proc.getContext('2d', { willReadFrequently: true });
const twin = new TwinView($('twinCanvas'));

const app = {
  source: null, stream: null, deviceId: null,
  sim: null, simR: null, simShake: null, simRaw: null, simCanvas: null, simCtx: null, simImg: null,
  simT: 0, simClock: 0, simWall: 0, nextLaunch: null,
  W: 0, H: 0, frame: null, lastT: 0, lastWall: performance.now(),
  out: null, lastFound: null, trail: [], lockWall: 0, lockedAtWall: 0, searchSince: 0,
  fps: 0, fpsCount: 0, fpsT: performance.now(), frames: 0, foundFrames: 0,
  view: { s: 1, ox: 0, oy: 0 }, lastPanelWall: 0, wakeLock: null, log: [],
  assist: null, twinFront: null,
};

function makePipe() {
  return new Pipeline({ profile, opts: { lockMode: settings.lockMode, lockLead: settings.lockLead, lockAfter: settings.lockAfter } });
}

// ---------------------------------------------------------------- sources
function stopSource() {
  if (app.stream) app.stream.getTracks().forEach((t) => t.stop());
  app.stream = null;
  video.pause();
  video.removeAttribute('src');
  video.srcObject = null;
  app.source = null; app.sim = null;
  if (app.wakeLock) { app.wakeLock.release().catch(() => {}); app.wakeLock = null; }
}

function resetForSource(kind) {
  profile = kind === 'sim' ? profiles.sim : profiles.real;
  pipe = makePipe();
  Object.assign(app, { out: null, lastFound: null, trail: [], lastT: 0, assist: null, frames: 0, foundFrames: 0, searchSince: performance.now(), twinFront: null, roi: null, FW: 0, FH: 0, wheelShare: 0, zoomSeen: 0 });
  document.querySelectorAll('.sources button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.source === kind)));
  $('intro').hidden = true;
  $('assist').hidden = true;
  $('relockBtn').hidden = false;
  $('cameraSelect').hidden = kind !== 'camera';
  hideResultForm();
  updateAll();
}

async function startCamera(deviceId = null) {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    lockLine('off', 'The camera needs a secure page: open this over https');
    return;
  }
  stopSource();
  // as many pixels as the camera has: the analysis zooms onto the wheel, so they all count
  const base = { width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30 } };
  const want = deviceId ? { ...base, deviceId: { exact: deviceId } } : { ...base, facingMode: { ideal: 'environment' } };
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: want });
  } catch (e) {
    $('intro').hidden = false;
    lockLine('off', e && e.name === 'NotAllowedError' ? 'Camera permission was refused. Allow it in the browser and try again' : 'Could not open a camera on this device');
    return;
  }
  app.stream = stream;
  video.srcObject = stream;
  await video.play().catch(() => {});
  resetForSource('camera');
  app.source = 'camera';
  const track = stream.getVideoTracks()[0];
  app.deviceId = track ? track.getSettings().deviceId : null;
  $('sourceLabel').textContent = (track && track.label) || 'Camera';
  listCameras();
  requestWakeLock();
  loopVideo('camera');
}

async function listCameras() {
  const sel = $('cameraSelect');
  const devs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput');
  sel.innerHTML = '';
  devs.forEach((d, i) => {
    const o = document.createElement('option');
    o.value = d.deviceId; o.textContent = d.label || `Camera ${i + 1}`;
    if (d.deviceId === app.deviceId) o.selected = true;
    sel.appendChild(o);
  });
  sel.hidden = devs.length < 2;
}

function startFile(file) {
  stopSource();
  video.srcObject = null;
  video.src = URL.createObjectURL(file);
  video.loop = false;
  resetForSource('file');
  app.source = 'file';
  $('sourceLabel').textContent = file.name;
  video.play().then(() => loopVideo('file')).catch(() => lockLine('off', 'This browser could not play that video file'));
}

function loopVideo(kind) {
  const step = (now, meta) => {
    if (app.source !== kind) return;
    onVideoFrame(meta);
    video.requestVideoFrameCallback(step);
  };
  if ('requestVideoFrameCallback' in HTMLVideoElement.prototype) video.requestVideoFrameCallback(step);
  else {
    let lastTime = -1;
    const raf = () => {
      if (app.source !== kind) return;
      if (video.currentTime !== lastTime) { lastTime = video.currentTime; onVideoFrame(null); }
      requestAnimationFrame(raf);
    };
    requestAnimationFrame(raf);
  }
}

function onVideoFrame(meta) {
  const vw = video.videoWidth, vh = video.videoHeight;
  if (!vw || !vh || app.assist) return;
  setProcSize(vw, vh);
  let t;
  if (app.source === 'file') t = meta && meta.mediaTime ? meta.mediaTime : video.currentTime;
  else t = meta && meta.mediaTime > 0 ? meta.mediaTime : performance.now() / 1000;
  if (t <= app.lastT) {
    if (app.source === 'file' && app.lastT - t > 0.5) { if (pipe.engine) pipe.engine.cancel(); app.lastT = 0; }
    else t = app.lastT + 1 / 240;
  }
  const r = app.roi;
  if (r) pctx.drawImage(video, r.x, r.y, r.w, r.h, 0, 0, app.W, app.H);
  else pctx.drawImage(video, 0, 0, app.W, app.H);
  processFrame(pctx.getImageData(0, 0, app.W, app.H), t);
  updateZoom(vw, vh);
}

// app.FW x app.FH: the whole picture at the size it is laid out and searched (longest side
// 640). app.W x app.H: the picture actually analysed, which is either the same thing or a
// box round the wheel taken from the camera's full resolution.
function setProcSize(vw, vh) {
  const s = 640 / Math.max(vw, vh);
  const FW = Math.round(vw * s), FH = Math.round(vh * s);
  if (FW !== app.FW || FH !== app.FH) {
    app.FW = FW; app.FH = FH; app.roi = null;
    setProc(FW, FH);
    $('liveView').style.setProperty('--video-shape', `${FW} / ${FH}`); // phones: fit the box to the video
    sizeCache.clear();
    pipe.relock(); // phone turned, or a different video: look again
  }
}

function setProc(W, H) {
  app.W = W; app.H = H;
  proc.width = W; proc.height = H;
}

// Zoom the analysis onto the wheel. A wheel that is small in the picture (camera held back,
// or a phone held upright) would otherwise be analysed at a fraction of the detail the
// camera actually has, and the ball would be a couple of pixels. Once the wheel is found,
// only a box round it (rotor plus the ball track) is analysed, at up to full resolution.
// The box follows the wheel; the lock is carried across each time the box changes.
function updateZoom(vw, vh) {
  const out = app.out, now = performance.now();
  if (!out || !out.found) {
    // lost for a while: go back to searching the whole picture
    if (app.roi && now - (app.zoomSeen || 0) > 1500) { app.roi = null; setProc(app.FW, app.FH); pipe.relock(); }
    return;
  }
  app.zoomSeen = now;
  const cur = app.roi || { x: 0, y: 0, w: vw, h: vh };
  const k = cur.w / app.W; // camera pixels per analysed pixel, now
  const E = out.G.E;
  const cx = cur.x + E.cx * k, cy = cur.y + E.cy * k, a = Math.max(E.a, E.b) * k; // the wheel, in camera pixels
  app.wheelShare = a / Math.min(vw, vh);
  const half = 2.45 * a;
  const x0 = Math.max(0, cx - half), y0 = Math.max(0, cy - half), x1 = Math.min(vw, cx + half), y1 = Math.min(vh, cy + half);
  const want = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  if (want.w < 40 || want.h < 40) return;
  const sc = Math.min(1, 640 / Math.max(want.w, want.h)); // analysed pixels per camera pixel, in the new box
  if (!app.roi) {
    if (sc * k < 1.2) return; // the wheel already fills the picture: nothing to gain
  } else if (Math.abs(want.x - cur.x) < 0.15 * a && Math.abs(want.y - cur.y) < 0.15 * a && Math.abs(want.w - cur.w) < 0.3 * a && Math.abs(want.h - cur.h) < 0.3 * a) return; // still well framed
  // an analysed point p was at camera point cur + p * k; in the new box that is (cur + p * k - want) * sc
  pipe.remap((want.x - cur.x) / k, (want.y - cur.y) / k, k * sc);
  app.roi = want;
  setProc(Math.max(16, Math.round(want.w * sc)), Math.max(16, Math.round(want.h * sc)));
}

// ---------------------------------------------------------------- simulator
function startSim() {
  stopSource();
  resetForSource('sim');
  const order = settings.simType === 'american'
    ? [0, 28, 9, 26, 30, 11, 7, 20, 32, 17, 5, 22, 34, 15, 3, 24, 36, 13, 1, '00', 27, 10, 25, 29, 12, 8, 19, 31, 18, 6, 21, 33, 16, 4, 23, 35, 14, 2]
    : [0, 32, 15, 19, 4, 21, 2, 25, 17, 34, 6, 27, 13, 36, 11, 30, 8, 23, 10, 5, 24, 16, 33, 1, 20, 14, 31, 9, 22, 18, 29, 7, 28, 12, 35, 3, 26];
  app.sim = new WheelSim({ seed: (Date.now() % 100000) + 1, wheelN: order.length, truth: settings.simTruth === 'ideal' ? IDEAL : TRUE_WHEEL });
  app.simR = new WheelRenderer({ W: 640, H: 360, order, cam: SIM_CAMS[settings.simCam] });
  app.simShake = settings.simShake ? new HandShake({ W: 640, H: 360, amount: 1, seed: (Date.now() % 1000) + 3 }) : null;
  app.simCanvas = document.createElement('canvas');
  app.simCanvas.width = 640; app.simCanvas.height = 360;
  app.simCtx = app.simCanvas.getContext('2d');
  app.simImg = app.simCtx.createImageData(640, 360);
  app.simRaw = new Uint8ClampedArray(640 * 360 * 4);
  app.source = 'sim';
  app.simT = 0.6; app.simClock = 0.6; app.simWall = performance.now(); app.nextLaunch = null;
  setProcSize(640, 360);
  $('sourceLabel').textContent = `Simulated ${settings.simType === 'american' ? 'American' : 'European'} wheel, ${settings.simShake ? 'hand-held' : 'fixed'} camera`;
  requestAnimationFrame(simLoop);
}

function renderSim(t) {
  const R = app.simR, sim = app.sim;
  if (app.simShake) {
    R.render(t, (x) => sim.rotorAngle(x), (x) => sim.ball(x), app.simRaw);
    app.simShake.warp(app.simRaw, app.simImg.data, t);
  } else R.render(t, (x) => sim.rotorAngle(x), (x) => sim.ball(x), app.simImg.data);
  app.simCtx.putImageData(app.simImg, 0, 0);
}

function simLoop() {
  if (app.source !== 'sim') return;
  const now = performance.now();
  // accumulate wall time; step the simulation in fixed 1/30 s frames
  app.simClock = Math.min(app.simClock + Math.min(0.2, (now - app.simWall) / 1000), app.simT + 0.2);
  app.simWall = now;
  let steps = 0;
  while (app.simT + 1 / 30 <= app.simClock && steps < 6) {
    app.simT += 1 / 30; steps++;
    const tr = app.sim.traj;
    // the simulated dealer: first spin shortly after the wheel is found, then one after another
    if (pipe.ready) {
      if (app.nextLaunch === null && !tr) app.nextLaunch = app.simT + 1.5;
      if (app.nextLaunch !== null && app.simT >= app.nextLaunch) { app.sim.launch(app.simT); app.nextLaunch = Infinity; }
      else if (tr && app.nextLaunch === Infinity && app.simT > tr.tSettle + 4) app.nextLaunch = app.simT + 1.5;
    }
    renderSim(app.simT);
    processFrame(app.simImg, app.simT, false);
  }
  if (steps) drawLive();
  requestAnimationFrame(simLoop);
}

// ---------------------------------------------------------------- frames
function processFrame(img, t, draw = true) {
  app.frame = img;
  app.lastT = t; app.lastWall = performance.now();
  app.fpsCount++; app.frames++;
  if (app.lastWall - app.fpsT > 1000) { app.fps = (app.fpsCount * 1000) / (app.lastWall - app.fpsT); app.fpsCount = 0; app.fpsT = app.lastWall; }
  const wasLocked = pipe.locked;
  const out = pipe.process(img.data, img.width, img.height, t);
  app.out = out;
  if (out.found) {
    app.foundFrames++;
    if (!wasLocked || app.lockedSince === undefined) app.lockedSince = out.t;
    app.lastFound = out;
    if (!wasLocked || !app.lockedAtWall) app.lockedAtWall = app.lastWall;
    app.searchSince = 0;
    for (const ev of out.events) handleEvent(ev);
    const sp = pipe.engine.spin;
    app.trail = [];
    if (sp && out.state === 'tracking') {
      for (let i = sp.t.length - 1; i >= 0 && t - sp.t[i] < 0.7; i--) app.trail.unshift({ t: sp.t[i], x: sp.px[i], y: sp.py[i] });
    } else if (out.state === 'idle') {
      // nothing decided yet, but if something is circling the rim, show that it is seen
      let best = null;
      for (const tr of pipe.engine.bt.moving(t)) if (!best || Math.abs(tr.ua) > Math.abs(best.ua)) best = tr;
      if (best) for (let i = best.pts.length - 1; i >= 0 && t - best.pts[i].t < 0.7; i--) app.trail.unshift({ t: best.pts[i].t, x: best.pts[i].x, y: best.pts[i].y });
      app.early = best ? Math.abs(best.w) : 0;
    }
  } else if (!pipe.locked) {
    app.lockedAtWall = 0;
    if (!app.searchSince) app.searchSince = app.lastWall;
  }
  if (draw) drawLive();
  if (app.lastWall - app.lastPanelWall > 150) { updateAll(); app.lastPanelWall = app.lastWall; }
}

function handleEvent(ev) {
  app.log.push({ t: +app.lastT.toFixed(2), type: ev.type, n: ev.number ?? (ev.locked ? ev.locked.top : undefined) });
  if (app.log.length > 300) app.log.shift();
  if (ev.type === 'spin-confirmed' || ev.type === 'resume') hideResultForm();
  if (ev.type === 'lock') {
    app.lockWall = performance.now();
    if (settings.voice && !ev.locked.late) speak(ev.locked.top);
  }
  if (ev.type === 'drop' && pipe.engine.spin && pipe.engine.spin.confirmed) showResultForm('Landed on', '');
  if (ev.type === 'result') showResultForm('Landed on', ev.source === 'auto' ? 'Read by the camera. Type over it if wrong.' : 'Saved.');
  if (ev.type === 'need-result') showResultForm('Landed on', 'Still watching for the ball to settle. You can also type the number.');
  updateAll();
}

// ---------------------------------------------------------------- live view
const sizeCache = new Map();
function sizeCanvas(cv) {
  const r = sizeCache.get(cv) || cv.getBoundingClientRect();
  sizeCache.set(cv, r);
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const w = Math.round(r.width * dpr), h = Math.round(r.height * dpr);
  if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; }
  return { w: r.width, h: r.height, dpr };
}

function drawLive() {
  const { w, h, dpr } = sizeCanvas(view);
  const g = vctx;
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.fillStyle = '#000';
  g.fillRect(0, 0, w, h);
  if (!app.FW || !app.source) return;
  const s = Math.min(w / app.FW, h / app.FH);
  const ox = (w - app.FW * s) / 2, oy = (h - app.FH * s) / 2;
  app.view = { s, ox, oy };
  const src = app.assist ? app.assist.canvas : app.source === 'sim' ? app.simCanvas : video;
  if (src) g.drawImage(src, ox, oy, app.FW * s, app.FH * s);
  g.save();
  // what the app draws lives in the analysed picture: place that box inside the whole one
  const r = app.source === 'sim' ? null : app.roi;
  const f = r ? app.FW / (video.videoWidth || app.FW) : 1; // laid-out pixels per camera pixel
  const z = r ? (f * r.w) / app.W : 1; // laid-out pixels per analysed pixel
  g.translate(ox + s * (r ? r.x * f : 0), oy + s * (r ? r.y * f : 0));
  g.scale(s * z, s * z);
  if (app.assist) drawAssist(g, s);
  else if (app.out && app.out.found) drawOverlays(g, s * z, app.out);
  g.restore();
}

function path(g, pts, close = true) {
  g.beginPath();
  pts.forEach((p, i) => (i ? g.lineTo(p.x, p.y) : g.moveTo(p.x, p.y)));
  if (close) g.closePath();
}

function drawOverlays(g, s, out) {
  const G = out.G, e = pipe.engine, wheel = pipe.wheel;
  const lw = 1 / s, pw = TAU / G.N, nd = e.numDir;
  const at = (th, rho) => G.map.toImage(rho * Math.cos(th), rho * Math.sin(th));
  const ring = (rho) => { const pts = []; for (let i = 0; i < 96; i++) pts.push(at((i / 96) * TAU, rho)); return pts; };
  const fresh = Math.max(0, 1 - (performance.now() - app.lockedAtWall) / 1800); // just locked: show what it found
  g.lineWidth = 1.4 * lw;
  g.strokeStyle = `rgba(243,238,221,${0.55 + 0.4 * fresh})`;
  path(g, ring(1)); g.stroke();
  g.strokeStyle = `rgba(243,238,221,${0.25 + 0.5 * fresh})`;
  path(g, ring(G.rin)); g.stroke();
  const phi = out.rotor.phiImg; // pocket 0 in picture coordinates
  const cellPath = (idx) => {
    const c = phi + nd * idx * pw;
    const pts = [];
    for (let i = 0; i <= 4; i++) pts.push(at(c - pw / 2 + (pw * i) / 4, 1));
    for (let i = 4; i >= 0; i--) pts.push(at(c - pw / 2 + (pw * i) / 4, G.rin));
    path(g, pts);
  };
  // type sized to the wheel as it appears: about four tenths of a pocket's width
  const pocketPx = (TAU * Math.max(G.E.a, G.E.b) * 1.13 * s) / G.N;
  const fs = Math.min(17, 0.46 * pocketPx);
  const label = (idx, text, color, rho = 1.13, size = fs) => {
    const p = at(phi + nd * idx * pw, rho);
    g.font = `400 ${size * lw}px 'Instrument Serif', Georgia, serif`;
    g.textAlign = 'center'; g.textBaseline = 'middle';
    g.lineWidth = 3 * lw; g.strokeStyle = 'rgba(0,0,0,0.75)'; g.strokeText(text, p.x, p.y);
    g.fillStyle = color; g.fillText(text, p.x, p.y);
  };
  // Every pocket, numbered where the app believes it is, riding round with the rotor. If
  // the reading is right the numbers sit on their pockets; if it is not, that shows at once.
  const readable = out.rotor.conf >= 0.4;
  if (fresh > 0) {
    g.strokeStyle = `rgba(243,238,221,${0.8 * fresh})`; g.lineWidth = 1 * lw;
    for (let i = 0; i < G.N; i++) {
      const a = at(phi + nd * (i - 0.5) * pw, 1), b = at(phi + nd * (i - 0.5) * pw, G.rin);
      g.beginPath(); g.moveTo(a.x, a.y); g.lineTo(b.x, b.y); g.stroke();
    }
  }
  if (readable && fs >= 7) {
    // short ticks on the rim at each pocket boundary
    g.strokeStyle = 'rgba(243,238,221,0.55)'; g.lineWidth = 1 * lw;
    for (let i = 0; i < G.N; i++) {
      const a = at(phi + nd * (i - 0.5) * pw, 1), b = at(phi + nd * (i - 0.5) * pw, 1.035);
      g.beginPath(); g.moveTo(a.x, a.y); g.lineTo(b.x, b.y); g.stroke();
    }
    g.globalAlpha = 0.62 + 0.38 * fresh;
    for (let i = 0; i < G.N; i++) label(i, String(wheel.numberAt(i)), wheel.numberAt(i) === 0 || wheel.numberAt(i) === '00' ? '#58D68D' : '#F3EEDD', 1.12);
    g.globalAlpha = 1;
  }
  const spin = e.spin || e.last;
  const pred = e.spin && e.spin.pred;
  const tr = e.track || { x: 0, y: 0, r: out.ball.found ? out.ball.rho : 1.4 };
  // stator coordinates -> picture
  const st = (x, y) => { const c = Math.cos(out.alpha), sn = Math.sin(out.alpha); return G.map.toImage(c * x - sn * y, sn * x + c * y); };
  if (pred && e.state === 'tracking') {
    const dz = pred.dropZone, mx = Math.max(...dz);
    g.lineCap = 'round'; g.lineWidth = 4 * lw;
    for (let i = 0; i < dz.length; i++) {
      const v = dz[i] / mx;
      if (v < 0.2) continue;
      const a0 = (i / dz.length) * TAU, a1 = ((i + 1) / dz.length) * TAU;
      const p = st(tr.x + tr.r * Math.cos(a0), tr.y + tr.r * Math.sin(a0)), q = st(tr.x + tr.r * Math.cos(a1), tr.y + tr.r * Math.sin(a1));
      g.strokeStyle = `rgba(210,169,78,${0.25 + 0.7 * v})`;
      g.beginPath(); g.moveTo(p.x, p.y); g.lineTo(q.x, q.y); g.stroke();
    }
    g.lineCap = 'butt';
  }
  // the called pocket, framed on the real rotor so you can watch it come round
  const L = spin && spin.locked;
  const topIdx = L ? L.topIdx : pred ? pred.top : null;
  if (topIdx !== null && topIdx !== undefined && e.state !== 'idle') {
    cellPath(topIdx); g.strokeStyle = '#D2A94E'; g.lineWidth = 2.6 * lw; g.stroke();
    label(topIdx, String(wheel.numberAt(topIdx)), '#D2A94E', 1.12, Math.max(fs, 15));
  }
  if (spin && spin.resultIdx !== undefined && e.state !== 'tracking') {
    cellPath(spin.resultIdx); g.strokeStyle = '#ffffff'; g.lineWidth = 2.6 * lw; g.stroke();
  }
  // The ball's path over the last moments: thin and faint at the tail, full at the ball.
  // Drawn along the rim, not as straight lines between sightings: a fast ball covers a
  // sixth of the wheel between two frames, and a chord across the bowl is not where it went.
  if (app.trail.length > 1) {
    g.lineCap = 'round';
    const n = app.trail.length;
    const pol = (q) => ({ a: Math.atan2(q.y - tr.y, q.x - tr.x), r: Math.hypot(q.x - tr.x, q.y - tr.y) });
    const sdir = e.spin ? e.spin.dir : 0;
    for (let i = 1; i < n; i++) {
      if (app.trail[i].t - app.trail[i - 1].t > 0.2) continue; // a stretch out of sight: no line across it
      const A = pol(app.trail[i - 1]), B = pol(app.trail[i]);
      let da = Math.atan2(Math.sin(B.a - A.a), Math.cos(B.a - A.a));
      if (sdir && Math.sign(da) !== sdir && Math.abs(da) > 2.2) da += sdir * TAU; // nearly half a turn in one frame: go the way the ball goes
      const steps = Math.max(1, Math.ceil(Math.abs(da) / 0.07));
      const k = i / n;
      g.lineWidth = (1 + 2.4 * k) * lw;
      g.strokeStyle = `rgba(255,255,255,${0.08 + 0.8 * k * k})`;
      g.beginPath();
      for (let j = 0; j <= steps; j++) {
        const f = j / steps, a = A.a + da * f, r = A.r + (B.r - A.r) * f;
        const q = st(tr.x + r * Math.cos(a), tr.y + r * Math.sin(a));
        if (j) g.lineTo(q.x, q.y); else g.moveTo(q.x, q.y);
      }
      g.stroke();
    }
    g.lineCap = 'butt';
  }
  const tag = (p, text) => {
    g.font = `500 ${11 * lw}px 'Barlow Condensed', 'Barlow', sans-serif`;
    g.textAlign = 'left'; g.textBaseline = 'middle';
    g.lineWidth = 3 * lw; g.strokeStyle = 'rgba(0,0,0,0.7)'; g.strokeText(text, p.x + 13 * lw, p.y - 11 * lw);
    g.fillStyle = '#ffffff'; g.fillText(text, p.x + 13 * lw, p.y - 11 * lw);
  };
  const lastSeen = app.trail.length ? app.trail[app.trail.length - 1] : null;
  if (e.state === 'tracking' && out.hint) {
    // The ball: a solid ring where it is seen. When it is out of sight (off the edge of the
    // picture, behind the rim) a dashed ring keeps going where physics says it is.
    const seen = lastSeen && out.t - lastSeen.t < 0.08;
    const p = seen ? st(lastSeen.x, lastSeen.y) : st(out.hint.x, out.hint.y);
    g.strokeStyle = '#ffffff'; g.lineWidth = 1.8 * lw;
    if (!seen) g.setLineDash([4 * lw, 4 * lw]);
    g.beginPath(); g.arc(p.x, p.y, 8 * lw, 0, TAU); g.stroke();
    g.setLineDash([]);
    tag(p, `${(e.currentW(out.t) / TAU).toFixed(2)} rev/s`);
  } else if (e.state === 'idle' && lastSeen && out.t - lastSeen.t < 0.08) {
    // seen, not yet called a spin: a lighter ring, so it is plain the ball was picked up
    const p = st(lastSeen.x, lastSeen.y);
    g.strokeStyle = 'rgba(255,255,255,0.8)'; g.lineWidth = 1.4 * lw;
    g.beginPath(); g.arc(p.x, p.y, 8 * lw, 0, TAU); g.stroke();
    if (app.early) tag(p, `${(app.early / TAU).toFixed(2)} rev/s`);
  }
}

// ---------------------------------------------------------------- manual assist (fallback)
function startAssist() {
  if (!app.frame) return;
  const fr = app.frame;
  const cv = document.createElement('canvas');
  cv.width = fr.width; cv.height = fr.height;
  cv.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(fr.data), fr.width, fr.height), 0, 0);
  app.assist = { canvas: cv, pts: [] };
  if (app.source === 'file') video.pause();
  $('assist').hidden = false;
  $('liveView').classList.add('tapping');
  renderAssist();
  drawLive();
}
function renderAssist() {
  const n = app.assist.pts.length;
  $('assistText').textContent = n < 5 ? `Tap ${5 - n} more spot${5 - n === 1 ? '' : 's'} around the ring of numbers, spread all the way round.` : 'Good. Add more for a better fit, or find it now.';
  $('assistDone').disabled = n < 5;
}
function endAssist(apply) {
  const a = app.assist;
  app.assist = null;
  $('assist').hidden = true;
  $('liveView').classList.remove('tapping');
  if (apply && a.pts.length >= 5) {
    const E = fitEllipse(a.pts);
    if (E) pipe.lock.seed(E);
  }
  if (app.source === 'file') video.play().catch(() => {});
  drawLive();
}
function drawAssist(g, s) {
  const lw = 1 / s, pts = app.assist.pts;
  for (const p of pts) {
    g.fillStyle = '#F3EEDD'; g.strokeStyle = '#000'; g.lineWidth = 2 * lw;
    g.beginPath(); g.arc(p.x, p.y, 5 * lw, 0, TAU); g.fill(); g.stroke();
  }
  const E = pts.length >= 5 ? fitEllipse(pts) : null;
  if (E) {
    g.strokeStyle = '#D2A94E'; g.lineWidth = 1.6 * lw;
    g.beginPath(); g.ellipse(E.cx, E.cy, E.a, E.b, E.rot, 0, TAU); g.stroke();
  }
}
$('liveView').addEventListener('pointerdown', (ev) => {
  if (!app.assist || ev.target.closest('.assist')) return;
  const r = view.getBoundingClientRect();
  const x = (ev.clientX - r.left - app.view.ox) / app.view.s, y = (ev.clientY - r.top - app.view.oy) / app.view.s;
  if (x < 0 || y < 0 || x > app.W || y > app.H) return;
  app.assist.pts.push({ x, y });
  renderAssist(); drawLive();
});

// ---------------------------------------------------------------- twin loop
function twinLoop() {
  const now = performance.now();
  const e = pipe.engine, f = app.lastFound;
  const scene = { showGhosts: settings.ghosts, dir: 1, live: !!(app.out && app.out.found) };
  if (e && f) {
    const wheel = pipe.wheel;
    const tNow = app.lastT + Math.min(0.25, (now - app.lastWall) / 1000);
    // which side of the wheel faces the camera (in stator coordinates), smoothed
    const front = frontAngle(f.G.map) - f.alpha;
    if (app.twinFront === null || Math.abs(Math.atan2(Math.sin(front - app.twinFront), Math.cos(front - app.twinFront))) > 0.12) app.twinFront = front;
    // the twin is a diagram: the rotor is drawn large whatever the real wheel's proportions
    twin.setGeometry({ k: 0.8, front: app.twinFront, numDir: e.numDir, N: wheel.N, order: wheel.order });
    scene.phi = e.rotorFit ? rotorAt(e.rotorFit, tNow) : f.rotor.phi;
    const spin = e.spin || e.last;
    if (e.state === 'tracking' && e.spin) {
      const sp = e.spin;
      scene.dir = sp.dir;
      const last = sp.t[sp.t.length - 1];
      scene.ball = { a: sp.thetaRef + sp.dir * e.predictU(Math.min(tNow, last + 0.5)), r: 1 };
      const c = e.track || { x: 0, y: 0 };
      scene.trail = app.trail.map((p) => ({ a: Math.atan2(p.y - c.y, p.x - c.x), r: 1 }));
      if (sp.pred) { scene.dropZone = sp.pred.dropZone; scene.ghosts = sp.pred.ghosts; }
      const p = sp.locked || sp.pred;
      if (p) {
        scene.probs = p.probs;
        scene.top = sp.locked ? sp.locked.topIdx : sp.pred.top;
        scene.window = sp.locked ? sp.locked.windowIdx : sp.pred.window;
      }
    } else if (spin) {
      if (spin.locked) { scene.probs = spin.locked.probs; scene.top = spin.locked.topIdx; scene.window = spin.locked.windowIdx; }
      scene.dir = spin.dir;
      if (spin.resultIdx !== undefined) {
        scene.resultIdx = spin.resultIdx;
        scene.ball = { a: scene.phi + e.numDir * spin.resultIdx * (TAU / wheel.N), r: 0.71 * twin.geo.k, onRotor: true };
      }
    }
  }
  twin.render(scene);
  requestAnimationFrame(twinLoop);
}

// ---------------------------------------------------------------- panels
function lockLine(state, text) {
  $('lockDot').className = `lockdot ${state}`;
  $('lockText').textContent = text;
}

const fmt = (v, d = 2) => (Number.isFinite(v) ? v.toFixed(d) : '-');
const pct = (v, d = 0) => (Number.isFinite(v) ? `${(v * 100).toFixed(d)}%` : '-');
const typeName = (w) => (w.type === 'american' ? 'American' : 'European');

function sectionChips(idxs, centre) {
  const box = $('section');
  box.innerHTML = '';
  if (!idxs) return;
  for (const i of idxs) {
    const n = pipe.wheel.numberAt(i);
    const sp = document.createElement('span');
    sp.className = colorOf(n) + (i === centre ? ' centre' : '');
    sp.textContent = String(n);
    box.appendChild(sp);
  }
}

function setCall({ mode, state, num, main, sub, chips, centre }) {
  $('call').dataset.mode = mode;
  $('callState').textContent = state;
  const has = num !== null && num !== undefined;
  $('callNum').textContent = has ? String(num) : '';
  $('callBox').dataset.color = has ? colorOf(num) : 'none';
  $('callMain').textContent = main;
  $('callSub').textContent = sub || '';
  sectionChips(chips, centre);
}

function updateCall(tNow) {
  const e = pipe.engine;
  if (!app.source) { setCall({ mode: 'idle', state: 'Waiting for a wheel', num: null, main: 'No call yet', sub: 'Start the camera or the simulator' }); return; }
  if (!e) { setCall({ mode: 'idle', state: 'Looking for the wheel', num: null, main: 'No call yet', sub: 'Keep the whole ring of numbers in view' }); return; }
  const wheel = pipe.wheel;
  const pr = profile.priors();
  const cm = profile.curveModel(wheel.N);
  let learnedLine = pr.nSpins ? `Learned from ${pr.nSpins} spin${pr.nSpins > 1 ? 's' : ''} on this wheel` : 'First spin on this wheel: nothing learned yet, so this call is a guess';
  if (cm && cm.n >= 5 && cm.sdSeen >= 7) learnedLine = `After ${cm.n} results: this wheel scatters the ball widely, so calls here are close to chance`;
  const nm = (i) => wheel.numberAt(i);
  const callText = (i) => `${nm(i)} ${colorOf(nm(i))}`;
  // a ball that has only just been spotted may be the dealer's hand: until it has gone
  // round once, keep showing the last spin's outcome
  const fresh = e.spin && (e.spin.confirmed || e.spin.solid || !e.last);
  const sp = fresh ? e.spin : e.last || e.spin;
  if (!sp) { setCall({ mode: 'idle', state: 'Ready', num: null, main: 'Spin the wheel', sub: learnedLine }); return; }
  const L = sp.locked, pred = sp.pred;
  if (sp !== e.spin && sp.result === undefined) {
    setCall({
      mode: 'miss', state: 'Waiting for the ball to settle', num: L ? nm(L.topIdx) : null,
      main: L ? `Called ${callText(L.topIdx)}` : 'No call', sub: 'It will be read when it stops. You can also type the number it landed on.',
      chips: L ? L.windowIdx : null, centre: L ? L.topIdx : null,
    });
    return;
  }
  if (e.state === 'tracking' && sp === e.spin) {
    if (!sp.confirmed && !sp.solid) { setCall({ mode: 'live', state: 'Ball spotted', num: null, main: 'Tracking', sub: 'Making sure it is a spin' }); return; }
    if (!pred || e.rotorStale(tNow)) { setCall({ mode: 'live', state: 'Measuring the ball and the rotor', num: null, main: 'Tracking', sub: e.rotorStale(tNow) ? 'Waiting until the rotor can be read' : learnedLine }); return; }
    const src = L || pred, topIdx = L ? L.topIdx : pred.top;
    const toDrop = Math.max(0, pred.tDrop.p50 - tNow);
    const soon = pred.overdue || toDrop < 0.25;
    setCall({
      mode: L ? 'locked' : 'live',
      state: L ? (soon ? 'Locked. Drop any moment' : `Locked. Drop in about ${toDrop.toFixed(1)} s`) : `Live. ${soon ? 'Drop any moment' : lockNote(toDrop)}`,
      num: nm(topIdx), main: callText(topIdx),
      sub: `${pct(src.topP)} on this pocket, ${pct(src.windowP)} on this section`,
      chips: L ? L.windowIdx : pred.window, centre: topIdx,
    });
    return;
  }
  if (e.state === 'dropped' && sp === e.spin && sp.result === undefined) {
    if (!L) { setCall({ mode: 'live', state: 'Ball dropped', num: null, main: 'No call this spin', sub: 'The ball dropped before there was enough to go on' }); return; }
    setCall({
      mode: 'locked', state: L.late ? 'Called at the drop' : `Locked ${(sp.tDrop - L.t).toFixed(1)} s before the drop`,
      num: nm(L.topIdx), main: callText(L.topIdx),
      sub: 'Ball dropped. Reading where it lands.', chips: L.windowIdx, centre: L.topIdx,
    });
    return;
  }
  if (sp.result !== undefined) {
    const resNum = isNaN(+sp.result) ? sp.result : +sp.result;
    if (!L) { setCall({ mode: 'miss', state: 'Result', num: resNum, main: `Landed on ${sp.result}`, sub: 'No call was made this spin' }); return; }
    const dist = Math.abs(wheel.pocketDistance(L.topIdx, sp.resultIdx));
    const where = dist === 0 ? 'the exact pocket' : `off by ${dist} pocket${dist === 1 ? '' : 's'}`;
    if (L.late) {
      // made as the ball dropped: shown, but it does not count as a prediction
      setCall({
        mode: 'miss', state: `Landed on ${sp.result}`, num: nm(L.topIdx), main: `Late call ${callText(L.topIdx)}`,
        sub: `Made as the ball dropped, so it is not scored (${where}). ${learnedLine}.`, chips: L.windowIdx, centre: L.topIdx,
      });
      return;
    }
    setCall({
      mode: dist <= 2 ? 'hit' : 'miss',
      state: dist === 0 ? 'Exact hit' : dist <= 2 ? `Landed on ${sp.result}, inside the called section` : `Landed on ${sp.result}`,
      num: nm(L.topIdx), main: `Called ${callText(L.topIdx)}`,
      sub: dist === 0 ? `Called ${(sp.tDrop ? sp.tDrop - L.t : 0).toFixed(1)} s before the drop` : `Off by ${dist} pocket${dist === 1 ? '' : 's'}. ${learnedLine}.`,
      chips: L.windowIdx, centre: L.topIdx,
    });
  }
}

function lockNote(toDrop) {
  const d = `Drop in about ${toDrop.toFixed(1)} s`;
  if (settings.lockMode === 'late') return `${d}. Refining, locks when it stops improving`;
  if (settings.lockMode === 'early') return `${d}. Locks ${settings.lockAfter} s into the spin`;
  return `${d}. Press Space to lock`;
}

function rows(el, list) {
  el.innerHTML = list.map(([k, v, cls]) => `<dt>${k}</dt><dd${cls ? ` class="${cls}"` : ''}>${v}</dd>`).join('');
}

function updateAll() {
  const now = performance.now();
  const tNow = app.lastT + Math.min(0.25, (now - app.lastWall) / 1000);
  const e = pipe.engine, out = app.out, f = app.lastFound;
  updateCall(tNow);
  // lock line, tips and fallback
  const searching = app.source && !pipe.locked;
  const searchedFor = searching && app.searchSince ? (now - app.searchSince) / 1000 : 0;
  if (!app.source) lockLine('off', 'No camera yet');
  else if (app.assist) lockLine('search', 'Tap the ring of numbers');
  else if (searching) lockLine('search', e ? 'Lost the wheel, looking again' : 'Looking for the wheel');
  else lockLine('on', `Wheel locked: ${typeName(pipe.wheel)}, ${pipe.wheel.N} pockets`);
  let tip = '';
  if (searching && searchedFor > 4) tip = 'Looking for the ring of red and black numbers. Get the whole ring in the picture and a little closer; more light helps.';
  else if (f && pipe.locked && e && e.rotorStale(tNow) && app.lastT - app.lockedSince > 2) tip = 'The rotor is turning too fast for the camera to read its numbers. Spin it more gently, or add light.';
  else if (f && pipe.locked && app.source !== 'sim' && app.wheelShare && app.wheelShare < 0.15) tip = 'Move closer: the wheel should fill most of the picture. From this far the ball is only a few pixels wide.';
  else if (f && pipe.locked && f.G.E.b / f.G.E.a < 0.62) tip = 'Hold the camera higher so it looks down on the wheel. From this low the ball is hidden behind the rim for part of each lap.';
  $('tip').hidden = !tip; $('tip').textContent = tip;
  $('relockBtn').hidden = !app.source || !!app.assist;

  let ballW = NaN;
  if (e && e.state === 'tracking' && e.spin) ballW = e.currentW(tNow);
  $('mBall').textContent = Number.isFinite(ballW) ? `${fmt(ballW / TAU)} rev/s` : '-';
  $('mRotor').textContent = e && pipe.locked ? `${fmt(Math.abs(e.rotorSpeed()) / TAU)} rev/s` : '-';
  const sp = e && (e.spin || e.last);
  $('mDrop').textContent = e && e.state === 'tracking' && e.spin.pred ? (e.spin.pred.overdue || e.spin.pred.tDrop.p50 - tNow < 0.25 ? 'any moment' : `${fmt(e.spin.pred.tDrop.p50 - tNow, 1)} s`) : e && e.state === 'dropped' ? 'dropped' : '-';
  $('mWheel').textContent = e ? `${typeName(pipe.wheel)} ${pipe.wheel.N}` : '-';

  drawConfidence($('confChart'), {
    timeline: sp ? sp.timeline : [], N: pipe.wheel.N,
    lockT: sp && sp.locked ? sp.locked.t - sp.tStart : null,
    tDrop: sp && sp.tDrop ? sp.tDrop - sp.tStart : null,
    trueCurve: sp && sp.record ? sp.record.trueCurve : null,
  });

  const tr = [];
  tr.push(['Wheel lock', pipe.locked && f ? `${pct(f.G.periodicity)} even pockets` : app.source ? 'searching' : '-']);
  tr.push(['Frames with a lock', app.frames ? pct(app.foundFrames / app.frames) : '-']);
  if (e && e.spin) {
    const s = e.spin, seen = s.visPass.reduce((a, b) => a + b, 0);
    tr.push(['Ball seen', pct(seen ? s.visHit.reduce((a, b) => a + b, 0) / seen : NaN)]);
    tr.push(['Laps followed', fmt(s.u[s.u.length - 1] / TAU, 1)]);
  } else tr.push(['Ball seen', '-'], ['Laps followed', '-']);
  tr.push(['Camera roll', f && pipe.locked ? `${fmt((f.alpha * 180) / Math.PI, 1)}°` : '-']);
  tr.push(['Rim found', e && e.track ? 'yes, from the ball' : 'not yet']);
  tr.push(['Frames per second', app.source ? fmt(app.fps, 0) : '-']);
  rows($('tracking'), tr);

  const pr = profile.priors(), N = pipe.wheel.N;
  const cm = profile.curveModel(N);
  // what kind of wheel is this? Some scatter the ball so much that no call can beat chance.
  let verdict = 'needs a few results', vcls = '';
  if (cm && cm.n >= 5) {
    if (cm.sdSeen < 3.5) { verdict = 'predictable'; vcls = 'good'; }
    else if (cm.sdSeen < 7) verdict = 'partly predictable';
    else verdict = 'scatters the ball: near chance';
  }
  rows($('learned'), [
    ['Spins learned', String(pr.nSpins)],
    ['Slow-down curve', cm ? `from ${cm.nCurve} ${cm.nCurve === 1 ? 'spin' : 'spins'}` : 'not yet'],
    ['Ball leaves the rim at', cm || pr.nSpins ? `${fmt(cm ? cm.wA / 1.1 : Math.exp(pr.lwc.mu) / TAU, 2)} rev/s` : '-'],
    ['Landing spread', cm && cm.n >= 2 ? `±${fmt(cm.sdSeen, 1)} pockets` : '-', cm && cm.n >= 3 && cm.sdSeen < 4 ? 'good' : ''],
    ['This wheel', verdict, vcls],
  ]);
  const st = profile.stats();
  rows($('score'), [
    ['Calls scored', String(st.scored)],
    ['Exact pocket', st.scored ? `${st.exact} of ${st.scored}` : '-', st.scored && st.exact / st.scored > 1 / N ? 'good' : ''],
    ['Within 2 pockets', st.scored ? `${st.near} of ${st.scored}` : '-', st.scored && st.near / st.scored > 5 / N ? 'good' : ''],
    ['Chance on the winner', st.avgPTrue !== null ? pct(st.avgPTrue, 1) : '-', st.avgPTrue > 1 / N ? 'good' : ''],
    ['Pure chance would give', pct(1 / N, 1)],
  ]);
}

// ---------------------------------------------------------------- results
function showResultForm(label, note) {
  $('resultForm').hidden = false;
  $('resultLabel').textContent = label;
  $('resultNote').textContent = note;
  $('resultInput').placeholder = pipe.wheel.type === 'american' ? '0, 00, 1 to 36' : '0 to 36';
  const e = pipe.engine;
  const sp = e && (e.last && (!e.spin || !e.spin.confirmed) ? e.last : e.spin || e.last);
  if (sp && sp.result !== undefined && document.activeElement !== $('resultInput')) $('resultInput').value = sp.result;
}
function hideResultForm() { $('resultForm').hidden = true; $('resultInput').value = ''; }

$('resultForm').addEventListener('submit', (ev) => {
  ev.preventDefault();
  const raw = $('resultInput').value.trim();
  const val = raw === '00' ? '00' : String(parseInt(raw, 10));
  if (!pipe.ready || pipe.wheel.index(val) < 0) { $('resultNote').textContent = 'That number is not on this wheel.'; return; }
  pipe.engine.setResult(val, app.lastT, [], 'manual');
  $('resultInput').blur();
  showResultForm('Landed on', 'Saved.');
  updateAll();
});

// ---------------------------------------------------------------- extras
function speak(n) {
  if (!('speechSynthesis' in window)) return;
  const u = new SpeechSynthesisUtterance(`${n}, ${colorOf(isNaN(+n) ? n : +n)}`);
  u.rate = 1.05;
  window.speechSynthesis.cancel();
  window.speechSynthesis.speak(u);
}

async function requestWakeLock() {
  try { if ('wakeLock' in navigator) app.wakeLock = await navigator.wakeLock.request('screen'); } catch { /* not allowed */ }
}

// ---------------------------------------------------------------- settings dialog
function initSettings() {
  $('setPreset').innerHTML = Object.entries(PRESETS).map(([k, p]) => `<option value="${k}">${p.label}</option>`).join('');
  const bind = { setPreset: 'preset', setLock: 'lockMode', setLockLead: 'lockLead', setLockAfter: 'lockAfter', setSimType: 'simType', setSimCam: 'simCam', setSimTruth: 'simTruth' };
  for (const [id, key] of Object.entries(bind)) $(id).value = settings[key];
  $('setVoice').checked = settings.voice; $('setGhosts').checked = settings.ghosts; $('setSimShake').checked = settings.simShake;
  const lockRows = () => { $('lockLeadRow').hidden = settings.lockMode !== 'late'; $('lockAfterRow').hidden = settings.lockMode !== 'early'; };
  lockRows();
  const on = (id, fn) => $(id).addEventListener('change', (ev) => { fn(ev.target); saveSettings(); updateAll(); });
  on('setPreset', (t) => { settings.preset = t.value; profiles.real.setPreset(t.value); });
  on('setLock', (t) => { settings.lockMode = t.value; pipe.setOpts({ lockMode: t.value }); lockRows(); });
  on('setLockLead', (t) => { settings.lockLead = +t.value || 3; pipe.setOpts({ lockLead: settings.lockLead }); });
  on('setLockAfter', (t) => { settings.lockAfter = +t.value || 3; pipe.setOpts({ lockAfter: settings.lockAfter }); });
  on('setVoice', (t) => { settings.voice = t.checked; });
  on('setGhosts', (t) => { settings.ghosts = t.checked; });
  const simOpt = (id, key, prop = 'value') => on(id, (t) => { settings[key] = t[prop]; if (app.source === 'sim') startSim(); });
  simOpt('setSimType', 'simType'); simOpt('setSimCam', 'simCam'); simOpt('setSimTruth', 'simTruth'); simOpt('setSimShake', 'simShake', 'checked');
}

// ---------------------------------------------------------------- wiring
document.querySelectorAll('.sources button').forEach((b) => b.addEventListener('click', () => {
  const k = b.dataset.source;
  if (k === 'camera') startCamera();
  if (k === 'file') $('fileInput').click();
  if (k === 'sim') startSim();
}));
$('fileInput').addEventListener('change', (e) => { const f = e.target.files[0]; if (f) startFile(f); e.target.value = ''; });
$('cameraSelect').addEventListener('change', (e) => startCamera(e.target.value));
$('startCameraBtn').addEventListener('click', () => startCamera());
$('startSimBtn').addEventListener('click', () => startSim());
$('settingsBtn').addEventListener('click', () => $('settings').showModal());
$('relockBtn').addEventListener('click', () => { pipe.relock(); app.searchSince = performance.now(); updateAll(); });
$('assistUndo').addEventListener('click', () => { app.assist.pts.pop(); renderAssist(); drawLive(); });
$('assistCancel').addEventListener('click', () => endAssist(false));
$('assistDone').addEventListener('click', () => endAssist(true));
$('forgetBtn').addEventListener('click', () => {
  if (confirm('Forget everything learned about this wheel? Do this when you move to a different wheel.')) { profile.reset(); updateAll(); }
});

document.addEventListener('keydown', (e) => {
  if (e.target.closest('input, select, textarea, dialog')) return;
  if (e.code === 'Space' && pipe.ready) { e.preventDefault(); for (const ev of pipe.engine.lockNow(app.lastT)) handleEvent(ev); }
  else if (e.key === 'Escape' && pipe.ready) { pipe.engine.cancel(); updateAll(); }
  else if (/^[0-9]$/.test(e.key) && !$('resultForm').hidden) $('resultInput').focus();
});

new ResizeObserver(() => { sizeCache.clear(); twin.resize(); drawLive(); updateAll(); }).observe(document.querySelector('.layout'));
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && app.source === 'camera') requestWakeLock(); });

// handle for automated tests and for poking around in the console
window.laplace = { app, get pipe() { return pipe; }, get profile() { return profile; }, twin };

initSettings();
updateAll();
requestAnimationFrame(twinLoop);
