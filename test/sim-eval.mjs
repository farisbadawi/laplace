// End-to-end evaluation on the simulated wheel: render frames, run the real pipeline,
// compare with the known truth. Usage:
//   node test/sim-eval.mjs [--spins 12] [--seed 1] [--fps 30] [--cam high|low|side|all] [--lock auto|early]

import { WheelSim, GEOM, TRUE_WHEEL } from '../src/synth/sim.js';
import { WheelRenderer } from '../src/synth/render.js';
import { Wheel, TAU, wrapPi } from '../src/wheel.js';
import { WheelProfile } from '../src/learning.js';
import { Pipeline } from '../src/pipeline.js';


const args = Object.fromEntries(process.argv.slice(2).reduce((acc, v, i, arr) => {
  if (v.startsWith('--')) acc.push([v.slice(2), arr[i + 1]]);
  return acc;
}, []));
const SPINS = +(args.spins || 12);
const SEED = +(args.seed || 1);
const FPS = +(args.fps || 30);
const LOCK = args.lock || 'auto';
// --truth ideal: almost no randomness after the drop, to check the prediction chain itself
const TRUTH = args.truth === 'ideal'
  ? { ...TRUE_WHEEL, wcSd: 0.002, paramSd: 0.01, tauFsd: 0.02, kickSd: 0.02, bounceSd: 0.4, tiltAmp: 0 }
  : TRUE_WHEEL;
const CAMS = {
  high: { dist: 1.5, elev: 1.15, azim: -1.2 },
  mid: { dist: 1.5, elev: 0.95, azim: -1.2 },
  low: { dist: 1.6, elev: 0.6, azim: 0.4 },
};
const camList = args.cam === 'all' || !args.cam ? Object.keys(CAMS) : [args.cam];

class MemStore { constructor() { this.m = {}; } getItem(k) { return this.m[k] ?? null; } setItem(k, v) { this.m[k] = v; } }

function runCamera(camName) {
  const wheel = new Wheel('european');
  const sim = new WheelSim({ seed: SEED * 101 + camName.length, truth: TRUTH });
  const R = new WheelRenderer({ W: 640, H: 360, order: wheel.order, cam: CAMS[camName], seed: SEED });
  const profile = new WheelProfile(new MemStore());
  profile.setPreset('casino');
  const pipe = new Pipeline({ wheel, profile, opts: { lockMode: LOCK } });
  let rs = SEED * 7 + 1;
  const jitter = () => ((rs = (rs * 16807) % 2147483647) / 2147483647 - 0.5) * 3; // +-1.5 px clicks

  const proj = (r, th, z) => R.project([r * Math.cos(th), r * Math.sin(th), z]);
  const click = (p) => ({ x: (p.x + jitter()) / R.W, y: (p.y + jitter()) / R.H });

  // calibrate on a frozen frame at t = 1
  const tCal = 1.0;
  const frame0 = R.render(tCal, (x) => sim.rotorAngle(x), (x) => sim.ball(x));
  const phiCal = sim.rotorAngle(tCal);
  const rPocket = (GEOM.rPocketIn + GEOM.rNumIn) / 2;
  const clicks = {
    trackPts: [0, 1, 2, 3, 4, 5, 6, 7].map((i) => click(proj(GEOM.rRim, (i / 8) * TAU + 0.3, 0))),
    rotorPts: [0, 1, 2, 3, 4, 5].map((i) => click(proj(GEOM.rRotor, (i / 6) * TAU + 0.1, GEOM.zRotor))),
    zeroPt: click(proj(rPocket, phiCal, GEOM.zRotor)),
    nextPt: click(proj(rPocket, phiCal + TAU / 37, GEOM.zRotor)),
  };
  const cal = pipe.calibrate(clicks, R.W, R.H, frame0);
  if (cal.error) throw new Error(cal.error);
  const map = cal.map, d = cal.rotor;
  const appAngle = (p) => { const n = map.toPlane(p.x, p.y); return Math.atan2(n.y, n.x); };
  const appRotorAngle = (p) => { const n = map.toPlane(p.x, p.y); return Math.atan2(n.y - d.y, n.x - d.x); };

  const rows = [];
  let t = 1.0 + 1 / FPS;
  let nextLaunch = 2.5;
  let spinIdx = 0;
  let cur = null;
  let procMs = 0, frames = 0;
  const img = new Uint8ClampedArray(R.W * R.H * 4);
  while (spinIdx < SPINS) {
    if (t >= nextLaunch && !cur) {
      sim.launch(t);
      cur = { truth: sim.traj, ballErr: [], rotorErr: [], seen: 0, rimFrames: 0, locked: null, result: null, tResultEvt: null, drop: null, events: [] };
      nextLaunch = Infinity;
    }
    R.render(t, (x) => sim.rotorAngle(x), (x) => sim.ball(x), img);
    const t0 = performance.now();
    const out = pipe.process(img, t);
    procMs += performance.now() - t0; frames++;
    // rotor tracking error
    if (out.rotor.conf > 0.25) {
      const tr = appRotorAngle(proj(rPocket, sim.rotorAngle(t), GEOM.zRotor));
      if (cur) cur.rotorErr.push(wrapPi(out.rotor.phi - tr));
    }
    if (cur) {
      const b = sim.ball(t);
      if (b.phase === 'rim' && t > cur.truth.tLaunch + 0.2) {
        cur.rimFrames++;
        if (out.ball.found) {
          const ta = appAngle(proj(b.r, b.th, b.z + GEOM.ballR));
          const e = wrapPi(out.ball.angle - ta);
          if (Math.abs(e) < 0.3) { cur.ballErr.push(e); cur.seen++; }
        }
      }
      for (const ev of out.events) {
        cur.events.push(ev.type);
        if (ev.type === 'lock') cur.locked = ev.locked;
        if (ev.type === 'drop') cur.drop = ev.t;
        if (ev.type === 'result') { cur.result = ev; cur.tResultEvt = t; }
      }
      // give up on auto-reading 4 s after the ball settles: type it in like a person would
      if (!cur.result && t > cur.truth.tSettle + 4) {
        const ev = pipe.engine.setResult(wheel.numberAt(cur.truth.pocket), t, [], 'manual');
        cur.result = ev.find((x) => x.type === 'result') || { source: 'none' };
        cur.manual = true;
      }
      if (cur.result) {
        const tru = String(wheel.numberAt(cur.truth.pocket));
        const L = cur.locked;
        const rec = pipe.engine.last && pipe.engine.last.record;
        rows.push({
          cam: camName, spin: spinIdx + 1,
          truth: tru,
          call: L ? L.top : '-',
          exact: L ? L.top === tru : false,
          win5: L ? L.window.includes(tru) : false,
          pTrue: rec && rec.locked ? rec.locked.pTrue : null,
          topP: L ? L.topP : null,
          dist: rec && rec.locked ? rec.locked.dist : null,
          lead: L ? (cur.truth.tDrop - L.t) : null,
          sinceLaunch: L ? L.t - cur.truth.tLaunch : null,
          dropErr: cur.drop ? cur.drop - cur.truth.tDrop : null,
          auto: !cur.manual,
          autoRight: !cur.manual && cur.result.number === tru,
          ballRms: rms(cur.ballErr) * 180 / Math.PI,
          ballSeen: cur.rimFrames ? cur.seen / cur.rimFrames : 0,
          rotorRms: rms(cur.rotorErr) * 180 / Math.PI,
          late: L ? L.late : null,
        });
        spinIdx++;
        cur = null;
        nextLaunch = t + 2.0;
      }
    }
    t += 1 / FPS;
    if (t > 4000) break;
  }
  return { rows, msPerFrame: procMs / frames, profile };
}

function rms(a) { return a.length ? Math.sqrt(a.reduce((s, v) => s + v * v, 0) / a.length) : NaN; }
const f = (v, d = 1) => (v === null || v === undefined || Number.isNaN(v) ? '-' : (+v).toFixed(d));

const all = [];
for (const cam of camList) {
  const t0 = Date.now();
  const { rows, msPerFrame, profile } = runCamera(cam);
  all.push(...rows);
  console.log(`\n== camera ${cam}  (${((Date.now() - t0) / 1000).toFixed(0)} s, pipeline ${msPerFrame.toFixed(1)} ms/frame)`);
  console.log('spin truth call  hit win5 pTrue  topP dist  lead  t@lock dropErr ballRms seen  rotorRms auto');
  for (const r of rows) {
    console.log(`${String(r.spin).padStart(4)} ${r.truth.padStart(5)} ${String(r.call).padStart(4)}  ${r.exact ? ' Y ' : ' . '} ${r.win5 ? ' Y  ' : ' .  '} ${f(r.pTrue * 100).padStart(5)} ${f(r.topP * 100).padStart(5)} ${String(r.dist ?? '-').padStart(4)} ${f(r.lead).padStart(5)} ${f(r.sinceLaunch).padStart(6)} ${f(r.dropErr, 2).padStart(7)} ${f(r.ballRms, 2).padStart(7)} ${f(r.ballSeen * 100, 0).padStart(4)}% ${f(r.rotorRms, 2).padStart(8)} ${r.auto ? (r.autoRight ? 'read ok' : 'READ WRONG') : 'typed'}`);
  }
  const pr = profile.priors();
  console.log(`learned: drop speed ${(Math.exp(pr.lwc.mu) / TAU).toFixed(3)} rev/s (true ${(TRUTH.wc / TAU).toFixed(3)}), sd ${(pr.lwc.sd * 100).toFixed(1)}%  fwd sd ${(pr.fwd.sd / (TAU / 37)).toFixed(1)} pockets`);
}
const warm = all.filter((r) => r.spin > 3);
const summ = (rs, label) => {
  const n = rs.length;
  if (!n) return;
  const ex = rs.filter((r) => r.exact).length, w5 = rs.filter((r) => r.win5).length;
  const pT = rs.map((r) => r.pTrue).filter(Number.isFinite);
  const meanP = pT.reduce((a, b) => a + b, 0) / pT.length;
  console.log(`${label.padEnd(22)} n=${n}  exact ${ex}/${n} (${(100 * ex / n).toFixed(0)}%, chance 2.7%)  5-window ${w5}/${n} (${(100 * w5 / n).toFixed(0)}%, chance 13.5%)  mean p(true) ${(meanP * 100).toFixed(1)}% (chance 2.7%)`);
};
console.log('\n== summary');
summ(all, 'all spins');
summ(all.filter((r) => r.spin <= 3), 'first 3 (cold)');
summ(warm, 'spin 4+ (learned)');
const autos = all.filter((r) => r.auto);
console.log(`auto result reading: ${autos.filter((r) => r.autoRight).length}/${autos.length} correct, ${all.length - autos.length} needed typing`);
console.log(`ball angle error ${f(rms(all.map((r) => r.ballRms)), 2)} deg rms, rotor ${f(rms(all.map((r) => r.rotorRms)), 2)} deg rms, drop timing error ${f(rms(all.map((r) => r.dropErr).filter(Number.isFinite)), 3)} s rms`);
