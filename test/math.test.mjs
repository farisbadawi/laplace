import { test } from 'node:test';
import assert from 'node:assert/strict';
import { travel, speed, toCritical, fitBall, fitRotor } from '../src/physics.js';
import { fitEllipse, fitCircle, toTrack, fromTrack } from '../src/geometry.js';
import { findWheel } from '../src/wheelfind.js';
import { WheelSim } from '../src/synth/sim.js';
import { WheelRenderer } from '../src/synth/render.js';
import { learnGaussian, learnCircular } from '../src/learning.js';
import { Wheel } from '../src/wheel.js';

test('closed-form ball physics matches numeric integration', () => {
  const a = 0.3, b = 0.005, w0 = 14;
  let w = w0, th = 0;
  const dt = 1e-5;
  for (let t = 0; t < 8; t += dt) { th += w * dt; w -= (a + b * w * w) * dt; }
  assert.ok(Math.abs(travel(w0, a, b, 8) - th) < 1e-3, `travel ${travel(w0, a, b, 8)} vs ${th}`);
  assert.ok(Math.abs(speed(w0, a, b, 8) - w) < 1e-3);
  const { tau, dist } = toCritical(w0, a, b, 4.1);
  assert.ok(Math.abs(speed(w0, a, b, tau) - 4.1) < 1e-6);
  assert.ok(Math.abs(travel(w0, a, b, tau) - dist) < 1e-6);
  // near-zero air drag reduces to constant deceleration
  assert.ok(Math.abs(travel(10, 0.5, 1e-12, 4) - (40 - 4)) < 1e-4);
});

test('ellipse fit recovers a rotated ellipse', () => {
  const E0 = { cx: 320, cy: 180, a: 250, b: 120, rot: 0.3 };
  const pts = [];
  for (let i = 0; i < 8; i++) {
    const t = (i / 8) * Math.PI * 2 + 0.2;
    pts.push(fromTrack(E0, Math.cos(t), Math.sin(t)));
  }
  const E = fitEllipse(pts);
  assert.ok(Math.abs(E.cx - 320) < 1e-6 && Math.abs(E.cy - 180) < 1e-6);
  assert.ok(Math.abs(E.a - 250) < 1e-4 && Math.abs(E.b - 120) < 1e-4);
  for (const p of pts) {
    const n = toTrack(E, p.x, p.y);
    assert.ok(Math.abs(Math.hypot(n.x, n.y) - 1) < 1e-6);
  }
  const c = fitCircle([{ x: 1.1, y: 0.2 }, { x: 0.2, y: 1.1 }, { x: -0.7, y: 0.2 }, { x: 0.2, y: -0.7 }]);
  assert.ok(Math.abs(c.r - 0.9) < 1e-9 && Math.abs(c.x - 0.2) < 1e-9);
});

test('the wheel is found automatically, with the right type and zero', () => {
  for (const type of ['european', 'american']) {
    const wheel = new Wheel(type);
    const sim = new WheelSim({ seed: 5, wheelN: wheel.N });
    const R = new WheelRenderer({ W: 640, H: 360, order: wheel.order, cam: { dist: 1.5, elev: 0.95, azim: -1.2 } });
    const img = R.render(0.7, (x) => sim.rotorAngle(x), (x) => sim.ball(x));
    const g = findWheel(img, 640, 360);
    assert.ok(g, 'wheel found');
    assert.equal(g.type, type);
    assert.equal(g.numDir, 1, 'numbers run clockwise');
    assert.ok(g.agree > 0.5, `colour code match ${g.agree}`);
    // pocket 0 is where the simulator put it
    const phi = sim.rotorAngle(0.7);
    const p = R.project([0.2275 * Math.cos(phi), 0.2275 * Math.sin(phi), -0.06]);
    const q = g.map.toPlane(p.x, p.y);
    let e = Math.atan2(q.y, q.x) - g.zeroAngle;
    e = Math.atan2(Math.sin(e), Math.cos(e));
    assert.ok(Math.abs(e) < 0.03, `zero angle off by ${e}`);
  }
});

test('ball fit recovers physics from noisy angles', () => {
  const a = 0.3, b = 0.005, w0 = 13;
  const t = [], u = [], th = [];
  let seed = 1;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5);
  for (let i = 0; i < 150; i++) {
    const ti = i / 30;
    t.push(ti); const ui = 0.5 + travel(w0, a, b, ti); u.push(ui + rnd() * 0.03); th.push(ui % (2 * Math.PI));
  }
  const fit = fitBall({ t, u, th }, { la: { mu: Math.log(0.35), sd: 1 }, lb: { mu: Math.log(0.0045), sd: 1.5 } }, 0);
  assert.ok(Math.abs(fit.w0 - w0) < 0.1, `w0 ${fit.w0}`);
  // speed at 5 s should be well determined even if alpha/beta split is not
  assert.ok(Math.abs(speed(fit.w0, fit.alpha, fit.beta, 5) - speed(w0, a, b, 5)) < 0.15);
});

test('rotor fit', () => {
  const ts = [], ph = [];
  for (let i = 0; i < 60; i++) { ts.push(i / 30); ph.push(1 + 2.5 * (i / 30)); }
  const f = fitRotor(ts, ph, 2);
  assert.ok(Math.abs(f.w - 2.5) < 1e-3 && Math.abs(f.phi - 6) < 1e-3);
});

test('learning shrinks toward data', () => {
  const g0 = learnGaussian([], 1.5, 0.3, 0.04);
  const g = learnGaussian([1.40, 1.41, 1.39, 1.40], 1.5, 0.3, 0.04);
  assert.ok(g0.sd > 0.29);
  assert.ok(Math.abs(g.mu - 1.40) < 0.01 && g.sd < 0.06, JSON.stringify(g));
  const c = learnCircular([3.1, -3.1, 3.12], 0, 1.2, 0.45);
  assert.ok(Math.abs(Math.abs(c.mu) - Math.PI) < 0.2, JSON.stringify(c));
});

test('wheel helpers', () => {
  const w = new Wheel('european');
  assert.equal(w.N, 37);
  assert.equal(w.numberAt(1), 32);
  assert.equal(w.pocketDistance(36, 1), 2);
  const am = new Wheel('american');
  assert.equal(am.N, 38);
  assert.equal(am.index('00'), 19);
});

// ---------------------------------------------------------------------------------------
// The learned slow-down curve
import { lapSamples, spinCurve, packCurve, learnCurveModel, predictFromCurve, crossing, gIndex } from '../src/curve.js';
import { Wheel as CurveWheel, TAU as CTAU, wrapPi as cWrap } from '../src/wheel.js';

// a made-up wheel: the ball slows by a law the app is never told, the camera distorts
// angles round the lap, the ball is hidden for part of every lap
function fakeSpin(rnd, w0, dir, rotorW, N = 37) {
  const decel = (w) => 0.004 + 0.03 * w ** 2.4; // turns/s^2, deliberately not the app's formula
  const wDrop = 0.45, fall = 0.9, offset = 7; // caught by the rotor 0.9 s after leaving the rim, 7 pockets on
  const t = [], u = [];
  let w = w0, th = rnd() * CTAU, time = 0, travelled = 0, tDrop = null;
  const th0 = th;
  while (w > wDrop) {
    const seen = ((th % CTAU) + CTAU) % CTAU < 4.2; // blind for a third of the lap
    if (seen && rnd() < 0.85) {
      const meas = travelled + 0.08 * Math.sin(th - 1) + 0.006 * (rnd() - 0.5); // distortion + noise
      t.push(time); u.push(meas);
    }
    const dt = 1 / 30;
    w -= decel(w) * dt; th += dir * w * CTAU * dt; travelled += w * CTAU * dt; time += dt;
  }
  tDrop = time;
  const rotor = { tRef: tDrop, phi: rnd() * CTAU, w: -dir * rotorW * CTAU, a: 0 };
  return { t, u, dir, thetaRef: th0, tDrop, rotor, land: (tA, uA) => th0 + dir * uA + dir * offset * (CTAU / N) - (rotor.phi + rotor.w * fall) };
}

test('the slow-down curve is learned from spins and times a new spin from early on', () => {
  let seed = 11;
  const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
  const wheel = new CurveWheel('european');
  const recs = [];
  const mk = (w0, dir, rw) => {
    const sp = fakeSpin(rnd, w0, dir, rw);
    const L = lapSamples(sp.t, sp.u);
    return { sp, L, curve: spinCurve(L) };
  };
  // learn from six spins; results come from the made-up wheel's own rule
  const first = [];
  for (let i = 0; i < 6; i++) first.push(mk(1.3 + 0.25 * rnd(), i % 2 ? 1 : -1, 0.25 + 0.25 * rnd()));
  // which anchor will the model pick? learn once without results to find out, then add them
  const bare = first.map(({ sp, curve }) => ({ ck: packCurve(curve, sp.tDrop, 0), dir: sp.dir, thetaRef: sp.thetaRef, rotor: sp.rotor }));
  const kA = learnCurveModel(bare, 37).kA;
  for (const { sp, L, curve } of first) {
    const c = crossing(L, kA);
    const psi = sp.land(c.t, c.u);
    recs.push({ ck: packCurve(curve, sp.tDrop, 0), dir: sp.dir, thetaRef: sp.thetaRef, rotor: sp.rotor, psiRes: wheel.rotorAngleOfPocket(wheel.pocketAtRotorAngle(psi, 1), 1) });
  }
  const model = learnCurveModel(recs, 37);
  assert.equal(model.kA, kA);
  assert.equal(model.n, 6);
  assert.ok(model.sdSeen < 1.2, `landing spread ${model.sdSeen}`);
  assert.ok(Math.abs(model.D - model.a2d - 0.9) < 0.4, `rotor time ${model.D} against drop at ${model.a2d} + 0.9`);
  // a new spin, seen only up to 8 s before its anchor
  const { sp, L } = mk(1.4, 1, 0.33);
  const truth = crossing(L, kA);
  const early = L.filter((l) => l.t < truth.t - 8);
  assert.ok(early.length > 20, 'enough early lap times');
  const s = { L: early, thetaRef: sp.thetaRef, dir: sp.dir, seed: 3 };
  const tNow = early[early.length - 1].t;
  const pred = predictFromCurve(model, s, { tRef: tNow, phi: sp.rotor.phi + sp.rotor.w * (tNow - sp.tDrop), w: sp.rotor.w, a: 0 }, wheel, 1, tNow);
  assert.ok(pred && pred.curve, 'curve prediction made');
  assert.ok(Math.abs(pred.tAnchor - truth.t) < 0.12, `anchor timed to ${(pred.tAnchor - truth.t).toFixed(3)} s from 8 s out`);
  const want = wheel.pocketAtRotorAngle(sp.land(truth.t, truth.u), 1);
  assert.ok(Math.abs(wheel.pocketDistance(pred.top, want)) <= 3, `called ${pred.top}, truth ${want}`);
  assert.ok(gIndex(1.2) > kA);
});
