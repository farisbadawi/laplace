// Laplace app controller: sources (camera, video file, simulator), calibration, the frame
// loop, the live overlays, the digital twin and the panels.

import { Wheel, colorOf, TAU } from './wheel.js';
import { WheelProfile, PRESETS } from './learning.js';
import { Pipeline } from './pipeline.js';
import { STEPS, emptyClicks } from './calibration.js';
import { fitEllipse, planeMapFrom, fitCircle, polarToImage, frontAngle } from './geometry.js';
import { ballAt, rotorAt } from './physics.js';
import { WheelSim, GEOM, TRUE_WHEEL } from './synth/sim.js';
import { WheelRenderer } from './synth/render.js';
import { TwinView } from './ui/twin.js';
import { drawConfidence } from './ui/charts.js';

const $ = (id) => document.getElementById(id);

// ---------------------------------------------------------------- settings
const SKEY = 'laplace.settings.v1';
const settings = Object.assign({
  wheelType: 'european', preset: 'casino', lockMode: 'auto', lockLead: 3, lockAfter: 3,
  voice: true, ghosts: true, simCam: 'mid', simTruth: 'real',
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
let wheel = new Wheel(settings.wheelType);
const profiles = {
  real: new WheelProfile(localStorage, 'laplace.profile.real.v1'),
  sim: new WheelProfile(localStorage, 'laplace.profile.sim.v1'),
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
  sim: null, simR: null, simCanvas: null, simCtx: null, simImg: null, simT: 0, simWall: 0, nextLaunch: null,
  W: 0, H: 0, frame: null, lastT: 0, lastWall: performance.now(),
  out: null, calib: null, trail: [], lockWall: 0,
  fps: 0, fpsCount: 0, fpsT: performance.now(),
  view: { s: 1, ox: 0, oy: 0 },
  lastPanelWall: 0, wakeLock: null, log: [],
};

function makePipe() {
  return new Pipeline({ wheel, profile, opts: { lockMode: settings.lockMode, lockLead: settings.lockLead, lockAfter: settings.lockAfter } });
}

// ---------------------------------------------------------------- sources
function stopSource() {
  if (app.stream) app.stream.getTracks().forEach((t) => t.stop());
  app.stream = null;
  video.pause();
  video.removeAttribute('src');
  video.srcObject = null;
  app.source = null;
  app.sim = null;
  $('recDot').classList.remove('on');
  if (app.wakeLock) { app.wakeLock.release().catch(() => {}); app.wakeLock = null; }
}

function setPressed(kind) {
  document.querySelectorAll('.seg button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.source === kind)));
}

function resetForSource(kind) {
  profile = kind === 'sim' ? profiles.sim : profiles.real;
  pipe = makePipe();
  app.out = null; app.trail = []; app.calib = null; app.lastT = 0;
  $('calibPanel').hidden = true;
  setPressed(kind);
  $('startPrompt').hidden = true;
  $('calibrateBtn').disabled = false;
  $('cameraSelect').hidden = kind !== 'camera';
  updateAll(true);
}

async function startCamera(deviceId = null) {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    status('The camera needs a secure page. Open this app over https, or on localhost.');
    return;
  }
  stopSource();
  const base = { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 60 } };
  const video_ = deviceId ? { ...base, deviceId: { exact: deviceId } } : { ...base, facingMode: { ideal: 'environment' } };
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: video_ });
  } catch (e) {
    status(e && e.name === 'NotAllowedError' ? 'Camera permission was refused. Allow it in the browser and try again.' : 'Could not open a camera on this device.');
    $('startPrompt').hidden = false;
    return;
  }
  app.stream = stream;
  video.srcObject = stream;
  await video.play().catch(() => {});
  resetForSource('camera');
  app.source = 'camera';
  app.deviceId = stream.getVideoTracks()[0]?.getSettings().deviceId || null;
  $('sourceLabel').textContent = stream.getVideoTracks()[0]?.label || 'camera';
  $('recDot').classList.add('on');
  listCameras();
  requestWakeLock();
  status('Tap Calibrate, then mark the wheel on the frozen picture');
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
  $('recDot').classList.add('on');
  video.play().then(() => {
    status('Pause on a clear frame, then tap Calibrate');
    loopVideo('file');
  }).catch(() => status('This browser could not play that video file.'));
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
  if (!vw || !vh) return;
  setProcSize(vw, vh);
  let t;
  if (app.source === 'file') t = meta && meta.mediaTime ? meta.mediaTime : video.currentTime;
  else t = meta && meta.mediaTime > 0 ? meta.mediaTime : performance.now() / 1000;
  if (t <= app.lastT) {
    if (app.source === 'file' && app.lastT - t > 0.5) { pipe.engine && pipe.engine.cancel(); app.lastT = 0; }
    else t = app.lastT + 1 / 240;
  }
  pctx.drawImage(video, 0, 0, app.W, app.H);
  processFrame(pctx.getImageData(0, 0, app.W, app.H), t);
}

function setProcSize(vw, vh) {
  const s = 640 / Math.max(vw, vh);
  const W = Math.round(vw * s), H = Math.round(vh * s);
  if (W !== app.W || H !== app.H) {
    app.W = W; app.H = H;
    proc.width = W; proc.height = H;
    if (pipe.ready) {
      pipe = makePipe();
      status('The video size changed. Calibrate again.');
    }
  }
}

// ---------------------------------------------------------------- simulator
function startSim() {
  stopSource();
  resetForSource('sim');
  const truth = settings.simTruth === 'ideal' ? IDEAL : TRUE_WHEEL;
  app.sim = new WheelSim({ seed: (Date.now() % 100000) + 1, wheelN: wheel.N, truth });
  app.simR = new WheelRenderer({ W: 640, H: 360, order: wheel.order, cam: SIM_CAMS[settings.simCam] });
  app.simCanvas = document.createElement('canvas');
  app.simCanvas.width = 640; app.simCanvas.height = 360;
  app.simCtx = app.simCanvas.getContext('2d');
  app.simImg = app.simCtx.createImageData(640, 360);
  app.source = 'sim';
  app.simT = 0.6; app.simClock = 0.6; app.simWall = performance.now(); app.nextLaunch = 2.2;
  setProcSize(640, 360);
  $('sourceLabel').textContent = `simulated wheel, ${settings.simCam} camera`;
  $('recDot').classList.add('on');
  renderSim(app.simT);
  autoCalibrateSim();
  requestAnimationFrame(simLoop);
}

function renderSim(t) {
  app.simR.render(t, (x) => app.sim.rotorAngle(x), (x) => app.sim.ball(x), app.simImg.data);
  app.simCtx.putImageData(app.simImg, 0, 0);
}

// The simulator knows its own wheel, so it can tap the calibration points itself
// (with a little hand wobble). Use Calibrate to do it by hand instead.
function autoCalibrateSim() {
  const R = app.simR, sim = app.sim, t = app.simT;
  const wob = () => (Math.random() - 0.5) * 2.5;
  const proj = (r, th, z) => R.project([r * Math.cos(th), r * Math.sin(th), z]);
  const click = (p) => ({ x: (p.x + wob()) / R.W, y: (p.y + wob()) / R.H });
  const phi = sim.rotorAngle(t), rP = (GEOM.rPocketIn + GEOM.rNumIn) / 2;
  const clicks = {
    trackPts: [0, 1, 2, 3, 4, 5, 6, 7].map((i) => click(proj(GEOM.rRim, (i / 8) * TAU + 0.3, 0))),
    rotorPts: [0, 1, 2, 3, 4, 5].map((i) => click(proj(GEOM.rRotor, (i / 6) * TAU + 0.1, GEOM.zRotor))),
    zeroPt: click(proj(rP, phi, GEOM.zRotor)),
    nextPt: click(proj(rP, phi + TAU / wheel.N, GEOM.zRotor)),
  };
  finishCalibration(clicks, app.simImg);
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
    if (!app.calib && pipe.ready) {
      if (app.nextLaunch !== null && app.simT >= app.nextLaunch) { app.sim.launch(app.simT); app.nextLaunch = null; }
      else if (app.nextLaunch === null && tr && app.simT > tr.tSettle + 4) app.nextLaunch = app.simT + 1.5;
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
  app.fpsCount++;
  if (app.lastWall - app.fpsT > 1000) { app.fps = (app.fpsCount * 1000) / (app.lastWall - app.fpsT); app.fpsCount = 0; app.fpsT = app.lastWall; }
  if (!app.calib && pipe.ready) {
    const out = pipe.process(img.data, t);
    app.out = out;
    if (out.ball.found && out.state === 'tracking') app.trail.push({ t, a: out.ball.angle, r: out.ball.rho });
    while (app.trail.length && t - app.trail[0].t > 0.45) app.trail.shift();
    for (const ev of out.events) handleEvent(ev, t);
  }
  if (draw) drawLive();
  if (app.lastWall - app.lastPanelWall > 150) { updateAll(); app.lastPanelWall = app.lastWall; }
}

function handleEvent(ev) {
  app.log.push({ t: +app.lastT.toFixed(2), type: ev.type, n: ev.number ?? (ev.locked ? ev.locked.top : undefined) });
  if (app.log.length > 300) app.log.shift();
  if (ev.type === 'spin-start') { app.trail = []; hideResultForm(); }
  if (ev.type === 'lock') {
    app.lockWall = performance.now();
    if (settings.voice) speak(ev.locked.top);
  }
  if (ev.type === 'drop') showResultForm('Where did it land?');
  if (ev.type === 'result') showResultForm('Wrong number? Type the right one');
  if (ev.type === 'need-result') showResultForm('Could not read the pocket. Where did it land?');
  updateAll(true);
}

// ---------------------------------------------------------------- live view drawing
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
  g.fillStyle = '#08121f';
  g.fillRect(0, 0, w, h);
  if (!app.W) return;
  const s = Math.min(w / app.W, h / app.H);
  const ox = (w - app.W * s) / 2, oy = (h - app.H * s) / 2;
  app.view = { s, ox, oy };
  const src = app.calib ? app.calib.canvas : app.source === 'sim' ? app.simCanvas : video;
  if (src) g.drawImage(src, ox, oy, app.W * s, app.H * s);
  g.save();
  g.translate(ox, oy);
  g.scale(s, s);
  if (app.calib) drawCalibration(g, s);
  else if (pipe.ready) drawOverlays(g, s);
  g.restore();
}

function polyline(g, pts, close = true) {
  g.beginPath();
  pts.forEach((p, i) => (i ? g.lineTo(p.x, p.y) : g.moveTo(p.x, p.y)));
  if (close) g.closePath();
}

function geo() {
  const a = pipe.analyzer;
  const fn = a.rotorCorr ? a.rotorCorr.fn : () => 0;
  return { map: a.c.map, d: a.d, R: a.R, fn, phiRef: a.phiRef };
}

// image point of a rotor spot at corrected stator angle th
function rotorPt(G, th, rho) { return polarToImage(G.map, G.d, G.R, th - G.fn(th), rho); }

function drawOverlays(g, s) {
  const G = geo();
  const lw = 1 / s;
  const ring = [], rot = [];
  for (let i = 0; i < 96; i++) {
    const th = (i / 96) * TAU;
    ring.push(polarToImage(G.map, { x: 0, y: 0 }, 1, th));
    rot.push(polarToImage(G.map, G.d, G.R, th));
  }
  g.lineWidth = 1.5 * lw;
  g.strokeStyle = 'rgba(98,210,238,0.55)'; polyline(g, ring); g.stroke();
  g.strokeStyle = 'rgba(98,210,238,0.3)'; polyline(g, rot); g.stroke();
  const out = app.out, e = pipe.engine;
  if (!out) return;
  const spin = e.spin || e.last;
  // predicted drop zone on the real track
  const pred = e.spin && e.spin.pred;
  if (pred && e.state === 'tracking') {
    const dz = pred.dropZone; const mx = Math.max(...dz);
    g.lineWidth = 4 * lw; g.lineCap = 'round';
    for (let i = 0; i < dz.length; i++) {
      const v = dz[i] / mx;
      if (v < 0.2) continue;
      const a0 = (i / dz.length) * TAU, a1 = ((i + 1) / dz.length) * TAU;
      const p = polarToImage(G.map, { x: 0, y: 0 }, 1, a0, 0.99), q = polarToImage(G.map, { x: 0, y: 0 }, 1, a1, 0.99);
      g.strokeStyle = `rgba(229,181,76,${0.2 + 0.7 * v})`;
      g.beginPath(); g.moveTo(p.x, p.y); g.lineTo(q.x, q.y); g.stroke();
    }
    g.lineCap = 'butt';
  }
  // the called pocket, drawn on the real rotor so you can watch it come round
  const L = spin && spin.locked;
  const topIdx = L ? L.topIdx : pred ? pred.top : null;
  const pw = TAU / wheel.N, nd = e.numDir;
  const marker = (idx, color, label) => {
    const th = out.rotor.phi + nd * idx * pw;
    const p = rotorPt(G, th, 0.79);
    g.strokeStyle = color; g.lineWidth = 2.5 * lw;
    g.beginPath(); g.arc(p.x, p.y, 9 * lw, 0, TAU); g.stroke();
    const q = rotorPt(G, th, 1.12);
    g.fillStyle = color;
    g.font = `600 ${14 * lw}px 'Barlow Condensed', sans-serif`;
    g.textAlign = 'center'; g.textBaseline = 'middle';
    g.fillText(label, q.x, q.y);
  };
  if (topIdx !== null && topIdx !== undefined && e.state !== 'idle') marker(topIdx, '#E5B54C', String(wheel.numberAt(topIdx)));
  if (spin && spin.resultIdx !== undefined && (e.state === 'idle' || e.state === 'dropped')) marker(spin.resultIdx, '#ffffff', String(spin.result));
  // ball and its trail
  if (app.trail.length > 1) {
    g.lineWidth = 2 * lw;
    for (let i = 1; i < app.trail.length; i++) {
      const a = app.trail[i - 1], b = app.trail[i];
      const p = polarToImage(G.map, { x: 0, y: 0 }, 1, a.a, a.r), q = polarToImage(G.map, { x: 0, y: 0 }, 1, b.a, b.r);
      g.strokeStyle = `rgba(255,255,255,${(0.7 * i) / app.trail.length})`;
      g.beginPath(); g.moveTo(p.x, p.y); g.lineTo(q.x, q.y); g.stroke();
    }
  }
  if (out.ball.found) {
    const p = polarToImage(G.map, { x: 0, y: 0 }, 1, out.ball.angle, out.ball.rho);
    g.strokeStyle = '#ffffff'; g.lineWidth = 2 * lw;
    g.beginPath(); g.arc(p.x, p.y, 8 * lw, 0, TAU); g.stroke();
  }
}

// ---------------------------------------------------------------- calibration
function startCalibration() {
  if (!app.frame) { status('Start a source first'); return; }
  const fr = app.frame;
  const frozen = new ImageData(new Uint8ClampedArray(fr.data), fr.width, fr.height);
  const cv = document.createElement('canvas');
  cv.width = fr.width; cv.height = fr.height;
  cv.getContext('2d').putImageData(frozen, 0, 0);
  app.calib = { step: 0, clicks: emptyClicks(), frozen, canvas: cv, verify: false, error: '' };
  if (app.source === 'file') video.pause();
  $('calibPanel').hidden = false;
  $('liveViewport').classList.add('tapping');
  renderCalibUI();
  drawLive();
}

function stepHint(i) {
  const st = STEPS[i];
  return st.hint.replace('NEXT', String(wheel.neighborOfZero));
}

function renderCalibUI() {
  const c = app.calib;
  const ol = $('calibSteps');
  ol.innerHTML = '';
  STEPS.forEach((_, i) => {
    const li = document.createElement('li');
    li.className = c.verify || i < c.step ? 'done' : i === c.step ? 'now' : '';
    ol.appendChild(li);
  });
  $('calibError').textContent = c.error || '';
  if (c.verify) {
    $('calibTitle').textContent = 'Check the overlay';
    $('calibHint').textContent = 'The drawn numbers should sit on the real pockets and the rings on the real edges. If they do, you are ready to spin.';
    $('calibUndo').textContent = 'Redo';
    $('calibNext').textContent = 'Looks right';
    $('calibNext').disabled = false;
    return;
  }
  const st = STEPS[c.step];
  const v = c.clicks[st.key];
  const n = Array.isArray(v) ? v.length : v ? 1 : 0;
  $('calibTitle').textContent = st.title + (st.max > 1 ? `  (${n} tapped)` : '');
  $('calibHint').textContent = stepHint(c.step);
  $('calibUndo').textContent = 'Undo';
  $('calibNext').textContent = c.step === STEPS.length - 1 ? 'Finish' : 'Next';
  $('calibNext').disabled = n < st.min;
}

function onTap(ev) {
  const c = app.calib;
  if (!c || c.verify) return;
  if (ev.target.closest('.calib')) return;
  const r = view.getBoundingClientRect();
  const x = (ev.clientX - r.left - app.view.ox) / app.view.s;
  const y = (ev.clientY - r.top - app.view.oy) / app.view.s;
  if (x < 0 || y < 0 || x > app.W || y > app.H) return;
  const p = { x: x / app.W, y: y / app.H };
  const st = STEPS[c.step];
  if (st.max > 1) { if (c.clicks[st.key].length < st.max) c.clicks[st.key].push(p); }
  else {
    c.clicks[st.key] = p;
    if (c.step < STEPS.length - 1) c.step++;
  }
  c.error = '';
  renderCalibUI();
  drawLive();
}

function calibUndo() {
  const c = app.calib;
  if (c.verify) { c.verify = false; c.step = 0; c.clicks = emptyClicks(); renderCalibUI(); drawLive(); return; }
  const st = STEPS[c.step];
  const v = c.clicks[st.key];
  if (Array.isArray(v) && v.length) v.pop();
  else if (!Array.isArray(v) && v) c.clicks[st.key] = null;
  else if (c.step > 0) {
    c.step--;
    const prev = STEPS[c.step];
    if (!Array.isArray(c.clicks[prev.key])) c.clicks[prev.key] = null;
  }
  renderCalibUI(); drawLive();
}

function calibNext() {
  const c = app.calib;
  if (c.verify) { endCalibration(); return; }
  if (c.step < STEPS.length - 1) { c.step++; renderCalibUI(); drawLive(); return; }
  finishCalibration(c.clicks, c.frozen);
}

function finishCalibration(clicks, img) {
  const res = pipe.calibrate(clicks, img.width, img.height, img.data);
  if (res.error) {
    if (app.calib) { app.calib.error = res.error; renderCalibUI(); }
    else status(res.error);
    return;
  }
  twin.setGeometry({ k: res.rotor.r, front: frontAngle(res.map), numDir: res.numDir || 1, N: wheel.N, order: wheel.order });
  if (app.calib) { app.calib.verify = true; renderCalibUI(); drawLive(); }
  else status(app.source === 'sim' ? 'Simulator calibrated itself. Spins start on their own.' : 'Ready. Spin the wheel.');
  updateAll(true);
}

function endCalibration() {
  app.calib = null;
  $('calibPanel').hidden = true;
  $('liveViewport').classList.remove('tapping');
  if (app.source === 'file') video.play().catch(() => {});
  status('Ready. Spin the wheel.');
  updateAll(true);
}

function cancelCalibration() {
  app.calib = null;
  $('calibPanel').hidden = true;
  $('liveViewport').classList.remove('tapping');
  if (app.source === 'file') video.play().catch(() => {});
  drawLive();
}

function drawCalibration(g, s) {
  const c = app.calib;
  const lw = 1 / s;
  const W = app.W, H = app.H;
  const pts = (arr) => arr.map((p) => ({ x: p.x * W, y: p.y * H }));
  const dot = (p, color, label) => {
    g.fillStyle = color; g.strokeStyle = '#08121f'; g.lineWidth = 2 * lw;
    g.beginPath(); g.arc(p.x, p.y, 5 * lw, 0, TAU); g.fill(); g.stroke();
    if (label) {
      g.fillStyle = '#fff'; g.font = `600 ${13 * lw}px Barlow, sans-serif`; g.textAlign = 'left';
      g.fillText(label, p.x + 8 * lw, p.y - 7 * lw);
    }
  };
  if (c.verify && pipe.ready) {
    // show the fitted model over the frozen frame: rings and every pocket number
    const G = geo();
    const ring = [], rot = [];
    for (let i = 0; i < 120; i++) {
      const th = (i / 120) * TAU;
      ring.push(polarToImage(G.map, { x: 0, y: 0 }, 1, th));
      rot.push(polarToImage(G.map, G.d, G.R, th));
    }
    g.lineWidth = 2 * lw;
    g.strokeStyle = 'rgba(98,210,238,0.85)'; polyline(g, ring); g.stroke();
    g.strokeStyle = 'rgba(98,210,238,0.6)'; polyline(g, rot); g.stroke();
    const pw = TAU / wheel.N, nd = pipe.engine.numDir;
    g.font = `600 ${12 * lw}px 'Barlow Condensed', sans-serif`; g.textAlign = 'center'; g.textBaseline = 'middle';
    for (let i = 0; i < wheel.N; i++) {
      const th = G.phiRef + nd * i * pw;
      const a = rotorPt(G, th - pw / 2, 0.66), b = rotorPt(G, th - pw / 2, 0.98);
      g.strokeStyle = 'rgba(229,181,76,0.8)'; g.lineWidth = 1.2 * lw;
      g.beginPath(); g.moveTo(a.x, a.y); g.lineTo(b.x, b.y); g.stroke();
      const q = rotorPt(G, th, 1.13);
      g.fillStyle = i === 0 ? '#5BE39A' : '#ffffff';
      g.fillText(String(wheel.numberAt(i)), q.x, q.y);
    }
    return;
  }
  const tp = pts(c.clicks.trackPts);
  tp.forEach((p) => dot(p, '#62D2EE'));
  const E = tp.length >= 5 ? fitEllipse(tp) : null;
  if (E) {
    const map = planeMapFrom(E);
    const ring = [];
    for (let i = 0; i < 96; i++) ring.push(map.toImage(Math.cos((i / 96) * TAU), Math.sin((i / 96) * TAU)));
    g.strokeStyle = 'rgba(98,210,238,0.85)'; g.lineWidth = 1.6 * lw; polyline(g, ring); g.stroke();
    const rp = pts(c.clicks.rotorPts);
    rp.forEach((p) => dot(p, '#E5B54C'));
    if (rp.length >= 3) {
      const circ = fitCircle(rp.map((p) => map.toPlane(p.x, p.y)));
      if (circ) {
        const rr = [];
        for (let i = 0; i < 96; i++) rr.push(map.toImage(circ.x + circ.r * Math.cos((i / 96) * TAU), circ.y + circ.r * Math.sin((i / 96) * TAU)));
        g.strokeStyle = 'rgba(229,181,76,0.85)'; polyline(g, rr); g.stroke();
      }
    }
  }
  if (c.clicks.zeroPt) dot(pts([c.clicks.zeroPt])[0], '#5BE39A', '0');
  if (c.clicks.nextPt) dot(pts([c.clicks.nextPt])[0], '#ffffff', String(wheel.neighborOfZero));
}

// ---------------------------------------------------------------- twin loop
function twinLoop() {
  const now = performance.now();
  const e = pipe.engine;
  const scene = { showGhosts: settings.ghosts, dir: 1 };
  if (e && pipe.ready) {
    const tNow = app.lastT + Math.min(0.25, (now - app.lastWall) / 1000);
    scene.phi = e.rotorFit ? rotorAt(e.rotorFit, tNow) : app.out ? app.out.rotor.phi : 0;
    const spin = e.spin || e.last;
    const k = pipe.calib.rotor.r;
    if (e.state === 'tracking' && e.spin) {
      const sp = e.spin;
      scene.dir = sp.dir;
      if (sp.fit) {
        const st = ballAt(sp.fit, Math.min(tNow, sp.t[sp.t.length - 1] + 0.6));
        scene.ball = { a: sp.thetaRef + sp.dir * st.u, r: 0.975 };
      } else if (app.out && app.out.ball.found) scene.ball = { a: app.out.ball.angle, r: app.out.ball.rho };
      scene.trail = app.trail.map((p) => ({ a: p.a, r: Math.min(0.99, p.r) }));
      const p = sp.locked || sp.pred;
      if (sp.pred) { scene.dropZone = sp.pred.dropZone; scene.ghosts = sp.pred.ghosts; }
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
        scene.ball = { a: scene.phi + e.numDir * spin.resultIdx * (TAU / wheel.N), r: 0.79 * k, onRotor: true };
      }
    }
    scene.pulse = Math.max(0, 1 - (now - app.lockWall) / 1200);
  }
  twin.render(scene);
  requestAnimationFrame(twinLoop);
}

// ---------------------------------------------------------------- panels
function status(msg) { $('liveStatus').textContent = msg; }

const fmt = (v, d = 2) => (Number.isFinite(v) ? v.toFixed(d) : '-');
const pct = (v, d = 0) => (Number.isFinite(v) ? `${(v * 100).toFixed(d)}%` : '-');

function chipRow(idxs, centre) {
  const box = $('cardNeighbours');
  box.innerHTML = '';
  if (!idxs) return;
  for (const i of idxs) {
    const n = wheel.numberAt(i);
    const sp = document.createElement('span');
    sp.className = colorOf(n) + (i === centre ? ' centre' : '');
    sp.textContent = String(n);
    box.appendChild(sp);
  }
}

function setCard({ mode, head, tileNum, numberText, probText, chips, centre, foot }) {
  const card = $('predCard');
  card.dataset.mode = mode;
  $('cardHead').textContent = head;
  const tile = $('cardTile');
  if (tileNum === null || tileNum === undefined) { tile.textContent = '?'; tile.dataset.color = 'none'; }
  else { tile.textContent = String(tileNum); tile.dataset.color = colorOf(tileNum); }
  $('cardNumber').textContent = numberText;
  $('cardProb').textContent = probText;
  chipRow(chips, centre);
  $('cardFoot').textContent = foot || '';
}

function updateCard(tNow) {
  const e = pipe.engine;
  if (!pipe.ready || !e) {
    setCard({ mode: 'idle', head: 'Waiting for calibration', tileNum: null, numberText: 'No call yet', probText: 'Tap Calibrate and mark the wheel' });
    return;
  }
  const pr = profile.priors();
  const learnedLine = pr.nSpins ? `Learned from ${pr.nSpins} spin${pr.nSpins > 1 ? 's' : ''} on this wheel` : 'No practice spins yet, so physics only';
  if (e.state === 'idle' && !e.last) {
    setCard({ mode: 'idle', head: 'Waiting for a spin', tileNum: null, numberText: 'Spin the wheel', probText: learnedLine });
    return;
  }
  const sp = e.spin || e.last;
  const L = sp.locked;
  const pred = sp.pred;
  const nm = (i) => wheel.numberAt(i);
  const callText = (i) => `${nm(i)} ${colorOf(nm(i))}`;
  if (e.state === 'tracking') {
    if (!pred) {
      setCard({ mode: 'live', head: 'Measuring ball and rotor speed', tileNum: null, numberText: 'Tracking the ball', probText: learnedLine });
      return;
    }
    const src = L || pred;
    const topIdx = L ? L.topIdx : pred.top;
    const toDrop = pred.tDrop.p50 - tNow;
    const head = L ? `Locked. Drop in about ${Math.max(0, toDrop).toFixed(1)} s` : 'Live prediction';
    const foot = L ? '' : lockFoot(toDrop);
    setCard({
      mode: L ? 'locked' : 'live', head, tileNum: nm(topIdx), numberText: callText(topIdx),
      probText: `${pct(src.topP ?? pred.topP)} on this pocket, ${pct(src.windowP)} on this section`,
      chips: L ? L.windowIdx : pred.window, centre: topIdx, foot,
    });
    return;
  }
  if (e.state === 'dropped' && sp.result === undefined) {
    if (!L) { setCard({ mode: 'live', head: 'Ball dropped', tileNum: null, numberText: 'No call made', probText: 'Too little data before the drop' }); return; }
    const lead = sp.tDrop - L.t;
    setCard({
      mode: 'locked', head: L.late ? 'Called at the drop' : `Locked ${lead.toFixed(1)} s before the drop`,
      tileNum: nm(L.topIdx), numberText: callText(L.topIdx),
      probText: `${pct(L.topP)} on this pocket, ${pct(L.windowP)} on this section`,
      chips: L.windowIdx, centre: L.topIdx, foot: 'Ball dropped. Reading where it lands.',
    });
    return;
  }
  // result known
  if (sp.result !== undefined) {
    if (!L) {
      setCard({ mode: 'miss', head: `Landed on ${sp.result}`, tileNum: sp.result, numberText: `${sp.result} ${colorOf(isNaN(+sp.result) ? sp.result : +sp.result)}`, probText: 'No call was made this spin' });
      return;
    }
    const dist = wheel.pocketDistance(L.topIdx, sp.resultIdx);
    const hit = dist === 0, near = Math.abs(dist) <= 2;
    const lead = sp.tDrop ? sp.tDrop - L.t : 0;
    setCard({
      mode: hit || near ? 'hit' : 'miss',
      head: hit ? `Exact hit on ${sp.result}` : `Landed on ${sp.result}`,
      tileNum: nm(L.topIdx), numberText: `Called ${callText(L.topIdx)}`,
      probText: hit ? `Called ${lead.toFixed(1)} s before the drop` : `Off by ${Math.abs(dist)} pocket${Math.abs(dist) === 1 ? '' : 's'}${near ? ', inside the called section' : ''}`,
      chips: L.windowIdx, centre: L.topIdx,
      foot: `${sp.resultSource === 'auto' ? 'Result read by the camera.' : 'Result typed in.'} ${learnedLine}.`,
    });
  }
}

function lockFoot(toDrop) {
  const m = settings.lockMode;
  const drop = toDrop > 0 ? `Drop in about ${toDrop.toFixed(1)} s. ` : '';
  if (m === 'auto') return `${drop}Locks ${settings.lockLead} s before the drop.`;
  if (m === 'early') return `${drop}Locks ${settings.lockAfter} s after the launch.`;
  return `${drop}Press Space to lock.`;
}

function kv(el, rows) {
  el.innerHTML = rows.map(([k, v, cls]) => `<dt>${k}</dt><dd${cls ? ` class="${cls}"` : ''}>${v}</dd>`).join('');
}

function updateAll() {
  const now = performance.now();
  const tNow = app.lastT + Math.min(0.25, (now - app.lastWall) / 1000);
  updateCard(tNow);
  const e = pipe.ready ? pipe.engine : null;
  const sp = e && (e.spin || e.last);
  // readouts and status pills
  let ballW = 0;
  if (e && e.state === 'tracking' && e.spin && e.spin.fit) ballW = ballAt(e.spin.fit, tNow).w;
  $('roBall').textContent = `${fmt(ballW / TAU)} rev/s`;
  $('roRotor').textContent = `${fmt(e ? Math.abs(e.rotorSpeed()) / TAU : 0)} rev/s`;
  const ts = $('twinStatus');
  if (!e) ts.textContent = 'Not calibrated';
  else if (e.state === 'idle') ts.textContent = e.last ? 'Result recorded. Waiting for the next spin' : 'Waiting for a spin';
  else if (e.state === 'tracking') ts.textContent = e.spin.locked ? 'Prediction locked' : 'Measuring ball and rotor speed';
  else ts.textContent = 'Ball dropped';
  if (e && !app.calib) {
    if (e.state === 'tracking') status('Ball still spinning');
    else if (e.state === 'dropped') status('Ball dropped, watching the pockets');
    else if (app.out && app.out.rotor.conf < 0.25) status('Lost the wheel. If the camera moved, calibrate again');
    else status('Waiting for a spin');
  }
  // confidence chart
  drawConfidence($('confChart'), {
    timeline: sp ? sp.timeline : [], N: wheel.N,
    lockT: sp && sp.locked ? sp.locked.t - sp.tStart : null,
    tDrop: sp && sp.tDrop ? sp.tDrop - sp.tStart : null,
    trueCurve: sp && sp.record ? sp.record.trueCurve : null,
  });
  // measurements
  const rows = [];
  if (e && e.spin) {
    const s = e.spin;
    const decel = s.fit ? (s.fit.alpha + s.fit.beta * ballW * ballW) / TAU : NaN;
    rows.push(['Ball speed', `${fmt(ballW / TAU)} rev/s`]);
    rows.push(['Slowdown', `${fmt(decel, 3)} rev/s per s`]);
    rows.push(['Laps tracked', fmt(s.u[s.u.length - 1] / TAU, 1)]);
    rows.push(['Drop in', e.state !== 'tracking' ? 'dropped' : s.pred ? `${fmt(Math.max(0, s.pred.tDrop.p50 - tNow), 1)} s` : '-']);
    const seen = s.visPass.reduce((a, b) => a + b, 0);
    rows.push(['Ball seen', pct(seen ? s.visHit.reduce((a, b) => a + b, 0) / seen : NaN)]);
  } else {
    rows.push(['Ball speed', '-'], ['Drop in', '-']);
  }
  rows.push(['Rotor match', pct(app.out ? Math.max(0, app.out.rotor.conf) : NaN)]);
  const ps = pipe.calib && pipe.calib.persp;
  rows.push(['Camera tilt fix', ps && ps.score > ps.affineScore ? `on, pockets ${pct(ps.score)} even` : pipe.ready ? 'off' : '-']);
  rows.push(['Frames per second', fmt(app.fps, 0)]);
  kv($('measure'), rows);
  // learned wheel
  const pr = profile.priors();
  const pocketsSd = pr.fwd.sd / (TAU / wheel.N);
  kv($('learned'), [
    ['Mode', pr.nSpins ? 'Learned' : 'Physics only'],
    ['Spins learned', String(pr.nSpins)],
    ['Drop speed', `${fmt(Math.exp(pr.lwc.mu) / TAU, 2)} rev/s, ±${fmt(pr.lwc.sd * 100, 0)}%`],
    ['Landing spread', `±${fmt(pocketsSd, 1)} pockets`],
    ['Wheel tilt', pr.tilt.amp > 0.01 ? `${fmt(pr.tilt.amp * 100, 1)}% faster on one side` : 'none found'],
    ['Wheel size guess', PRESETS[pr.preset].label.replace(/ \(.*\)/, '')],
  ]);
  const st = profile.stats();
  const N = wheel.N;
  kv($('score'), [
    ['Calls scored', String(st.scored)],
    ['Exact pocket', st.scored ? `${st.exact} (${pct(st.exact / st.scored)})` : '-', st.scored && st.exact / st.scored > 1 / N ? 'good' : ''],
    ['Chance would get', pct(1 / N, 1)],
    ['Within 2 pockets', st.scored ? `${st.near} (${pct(st.near / st.scored)})` : '-', st.scored && st.near / st.scored > 5 / N ? 'good' : ''],
    ['Chance would get', pct(5 / N, 1)],
    ['Avg chance on winner', st.avgPTrue !== null ? pct(st.avgPTrue, 1) : '-', st.avgPTrue > 1 / N ? 'good' : ''],
  ]);
}

// ---------------------------------------------------------------- results
function showResultForm(label) {
  $('resultForm').hidden = false;
  $('resultLabel').textContent = label;
  $('resultInput').placeholder = wheel.type === 'american' ? '0, 00, 1 to 36' : '0 to 36';
}
function hideResultForm() { $('resultForm').hidden = true; $('resultInput').value = ''; }

$('resultForm').addEventListener('submit', (ev) => {
  ev.preventDefault();
  const raw = $('resultInput').value.trim();
  const val = raw === '00' ? '00' : String(parseInt(raw, 10));
  if (!pipe.ready || wheel.index(val) < 0) { $('resultLabel').textContent = `Type a number on this wheel, like 17`; return; }
  pipe.engine.setResult(val, app.lastT, [], 'manual');
  $('resultInput').value = '';
  $('resultInput').blur();
  showResultForm('Saved. Wrong number? Type the right one');
  updateAll(true);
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
  const sel = $('setPreset');
  sel.innerHTML = Object.entries(PRESETS).map(([k, p]) => `<option value="${k}">${p.label}</option>`).join('');
  $('setWheel').value = settings.wheelType;
  sel.value = settings.preset;
  $('setLock').value = settings.lockMode;
  $('setLockLead').value = settings.lockLead;
  $('setLockAfter').value = settings.lockAfter;
  $('setVoice').checked = settings.voice;
  $('setGhosts').checked = settings.ghosts;
  $('setSimCam').value = settings.simCam;
  $('setSimTruth').value = settings.simTruth;
  const lockRows = () => {
    $('lockLeadRow').hidden = settings.lockMode !== 'auto';
    $('lockAfterRow').hidden = settings.lockMode !== 'early';
  };
  lockRows();
  const onChange = (id, fn) => $(id).addEventListener('change', (e) => { fn(e.target); saveSettings(); updateAll(true); });
  onChange('setWheel', (t) => {
    settings.wheelType = t.value;
    wheel = new Wheel(t.value);
    if (app.source === 'sim') startSim();
    else { pipe = makePipe(); status('Wheel type changed. Calibrate again.'); }
  });
  onChange('setPreset', (t) => { settings.preset = t.value; profiles.real.setPreset(t.value); });
  onChange('setLock', (t) => { settings.lockMode = t.value; pipe.setOpts({ lockMode: t.value }); lockRows(); });
  onChange('setLockLead', (t) => { settings.lockLead = +t.value || 3; pipe.setOpts({ lockLead: settings.lockLead }); });
  onChange('setLockAfter', (t) => { settings.lockAfter = +t.value || 3; pipe.setOpts({ lockAfter: settings.lockAfter }); });
  onChange('setVoice', (t) => { settings.voice = t.checked; });
  onChange('setGhosts', (t) => { settings.ghosts = t.checked; });
  onChange('setSimCam', (t) => { settings.simCam = t.value; if (app.source === 'sim') startSim(); });
  onChange('setSimTruth', (t) => { settings.simTruth = t.value; if (app.source === 'sim') startSim(); });
}

// ---------------------------------------------------------------- wiring
document.querySelectorAll('.seg button').forEach((b) => b.addEventListener('click', () => {
  const k = b.dataset.source;
  if (k === 'camera') startCamera();
  if (k === 'file') $('fileInput').click();
  if (k === 'sim') startSim();
}));
$('fileInput').addEventListener('change', (e) => { const f = e.target.files[0]; if (f) startFile(f); e.target.value = ''; });
$('cameraSelect').addEventListener('change', (e) => startCamera(e.target.value));
$('startCameraBtn').addEventListener('click', () => startCamera());
$('startSimBtn').addEventListener('click', () => startSim());
$('calibrateBtn').addEventListener('click', () => startCalibration());
$('calibUndo').addEventListener('click', calibUndo);
$('calibNext').addEventListener('click', calibNext);
$('calibCancel').addEventListener('click', cancelCalibration);
$('liveViewport').addEventListener('pointerdown', onTap);
$('settingsBtn').addEventListener('click', () => $('settings').showModal());
$('forgetBtn').addEventListener('click', () => {
  if (confirm('Forget everything learned about this wheel? Do this when you move to a different wheel.')) { profile.reset(); updateAll(true); }
});

document.addEventListener('keydown', (e) => {
  if (e.target.closest('input, select, textarea, dialog')) return;
  if (e.code === 'Space' && pipe.ready) { e.preventDefault(); for (const ev of pipe.engine.lockNow(app.lastT)) handleEvent(ev); }
  else if (e.key === 'c' || e.key === 'C') startCalibration();
  else if (e.key === 'Escape' && pipe.ready) { if (app.calib) cancelCalibration(); else { pipe.engine.cancel(); updateAll(true); } }
  else if (/^[0-9]$/.test(e.key) && !$('resultForm').hidden) { $('resultInput').focus(); }
});

new ResizeObserver(() => { sizeCache.clear(); twin.resize(); drawLive(); updateAll(true); }).observe(document.querySelector('.stage'));

// handle for automated tests and for poking around in the console
window.laplace = { app, get pipe() { return pipe; }, get profile() { return profile; }, twin };
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && app.source === 'camera') requestWakeLock(); });

initSettings();
updateAll(true);
requestAnimationFrame(twinLoop);
