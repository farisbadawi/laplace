// End-to-end evaluation on the simulated wheel: render frames, run the real pipeline (no
// calibration, the wheel is found automatically), compare with the known truth.
//   node test/sim-eval.mjs [--spins 12] [--cam high|mid|low|all] [--truth ideal] [--shake 0|1|2] [--type american]

import { crossing } from '../src/curve.js';
import { WheelSim, GEOM, TRUE_WHEEL } from '../src/synth/sim.js';
import { WheelRenderer } from '../src/synth/render.js';
import { HandShake } from '../src/synth/shake.js';
import { Wheel, TAU, wrapPi } from '../src/wheel.js';
import { WheelProfile } from '../src/learning.js';
import { Pipeline } from '../src/pipeline.js';

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, v, i, arr) => {
  if (v.startsWith('--')) acc.push([v.slice(2), arr[i + 1]]);
  return acc;
}, []));
const SPINS = +(args.spins || 12), SEED = +(args.seed || 1), FPS = +(args.fps || 30), SHAKE = +(args.shake || 0);
const TYPE = args.type || 'european';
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
  const wheel = new Wheel(TYPE);
  const sim = new WheelSim({ seed: SEED * 101 + camName.length, wheelN: wheel.N, truth: TRUTH });
  const R = new WheelRenderer({ W: 640, H: 360, order: wheel.order, cam: CAMS[camName], seed: SEED });
  const shake = SHAKE ? new HandShake({ W: R.W, H: R.H, amount: SHAKE, seed: SEED + 5 }) : null;
  const profile = new WheelProfile(new MemStore());
  profile.setPreset('casino');
  const pipe = new Pipeline({ profile, opts: { lockMode: args.lock || 'late' } });
  const rows = [];
  let t = 0.5, nextLaunch = null, spinIdx = 0, cur = null;
  let procMs = 0, frames = 0, found = 0, firstLock = null, relocks = 0, lastGen = -1, maxMs = 0;
  const raw = new Uint8ClampedArray(R.W * R.H * 4), img = new Uint8ClampedArray(R.W * R.H * 4);
  while (spinIdx < SPINS && t < 4000) {
    if (nextLaunch !== null && t >= nextLaunch && !cur) {
      sim.launch(t);
      cur = { truth: sim.traj, rel: [], seen: 0, rimFrames: 0, locked: null, result: null, drop: null };
      nextLaunch = null;
    }
    R.render(t, (x) => sim.rotorAngle(x), (x) => sim.ball(x), shake ? raw : img);
    if (shake) shake.warp(raw, img, t);
    const t0 = performance.now();
    const out = pipe.process(img, R.W, R.H, t);
    const dt = performance.now() - t0;
    procMs += dt; frames++; if (dt > maxMs) maxMs = dt;
    if (out.found) {
      found++;
      if (firstLock === null) { firstLock = t - 0.5; nextLaunch = t + 1.5; }
      if (out.G.gen !== lastGen) { if (lastGen >= 0) relocks++; lastGen = out.G.gen; }
    }
    if (cur) {
      const b = sim.ball(t);
      if (b.phase === 'rim' && t > cur.truth.tLaunch + 0.2) {
        cur.rimFrames++;
        const sp = pipe.engine && pipe.engine.spin;
        if (out.found && sp && sp.t.length && Math.abs(sp.t[sp.t.length - 1] - t) < 1e-6) {
          // the engine's own sighting of the ball this frame, as an angle relative to pocket 0
          // (which does not depend on any frame convention)
          const app = sp.th[sp.th.length - 1] - out.rotor.phi;
          const e = wrapPi(app + (b.th - sim.rotorAngle(t)));
          if (Math.abs(e) < 0.4) { cur.rel.push(e); cur.seen++; }
        }
      }
      for (const ev of out.events) {
        if (ev.type === 'lock') cur.locked = ev.locked;
        if (ev.type === 'drop') cur.drop = ev.t;
        if (ev.type === 'result') cur.result = ev;
      }
      // give up on auto-reading 4 s after the ball settles: type it in like a person would
      if (!cur.result && t > cur.truth.tSettle + 4 && pipe.engine) {
        const ev = pipe.engine.setResult(wheel.numberAt(cur.truth.pocket), t, [], 'manual');
        cur.result = ev.find((x) => x.type === 'result') || { source: 'none' };
        cur.manual = true;
      }
      if (cur.result) {
        const tru = String(wheel.numberAt(cur.truth.pocket));
        const L = cur.locked;
        const rec = pipe.engine.last && pipe.engine.last.record;
        const mean = cur.rel.length ? cur.rel.reduce((a, c) => a + c, 0) / cur.rel.length : NaN;
        rows.push({
          spin: spinIdx + 1, truth: tru, call: L ? L.top : '-',
          exact: L ? L.top === tru : false, win5: L ? L.window.includes(tru) : false,
          pTrue: rec && rec.locked ? rec.locked.pTrue : null, topP: L ? L.topP : null,
          dist: rec && rec.locked ? rec.locked.dist : null,
          lead: L ? cur.truth.tDrop - L.t : null,
          dropErr: cur.drop ? cur.drop - cur.truth.tDrop : null,
          auto: !cur.manual, autoRight: !cur.manual && cur.result.number === tru,
          relBias: mean * 180 / Math.PI, relRms: rms(cur.rel.map((e) => e - mean)) * 180 / Math.PI,
          seen: cur.rimFrames ? cur.seen / cur.rimFrames : 0,
          src: L ? L.source : '-', rotSpan: L ? L.rotSpan : null, rotSigma: L ? L.rotSigma : null, sigPre: L ? L.sigPre : null, sigLand: L ? L.sigLand : null,
          lastDist: (() => { const sp = pipe.engine.last; if (!sp || !sp.timeline.length) return null; return wheel.pocketDistance(sp.timeline[sp.timeline.length - 1].top, cur.truth.pocket); })(),
          anchorErr: (() => { const sp = pipe.engine.last; if (!L || !L.tAnchor || !sp || !sp.model) return null; const own = crossing(sp.L, sp.model.kA); return own ? { dt: L.tAnchor - own.t, du: (L.uAnchor - own.u) / TAU * 37, own: L.own, lead: own.t - L.t } : null; })(),
        });
        spinIdx++; cur = null; nextLaunch = t + 2.0;
      }
    }
    t += 1 / FPS;
  }
  return { rows, ms: procMs / frames, maxMs, lockRate: found / frames, firstLock, relocks, profile, type: pipe.wheel.type };
}

function rms(a) { return a.length ? Math.sqrt(a.reduce((s, v) => s + v * v, 0) / a.length) : NaN; }
const f = (v, d = 1) => (v === null || v === undefined || Number.isNaN(v) ? '-' : (+v).toFixed(d));

const all = [];
for (const cam of camList) {
  const t0 = Date.now();
  const r = runCamera(cam);
  all.push(...r.rows);
  console.log(`\n== camera ${cam}, shake ${SHAKE}: found the wheel in ${f(r.firstLock, 2)} s, read it as ${r.type}, locked ${f(r.lockRate * 100, 1)}% of frames, re-locks ${r.relocks}, ${f(r.ms)} ms/frame (worst ${f(r.maxMs, 0)}), ran ${((Date.now() - t0) / 1000).toFixed(0)} s`);
  console.log('spin truth call hit win5 pTrue  topP dist  lead dropErr  angleBias angleRms seen  result');
  for (const x of r.rows) {
    console.log(`${String(x.spin).padStart(4)} ${x.truth.padStart(5)} ${String(x.call).padStart(4)} ${x.exact ? ' Y ' : ' . '} ${x.win5 ? ' Y  ' : ' .  '} ${f(x.pTrue * 100).padStart(5)} ${f(x.topP * 100).padStart(5)} ${String(x.dist ?? '-').padStart(4)} ${f(x.lead).padStart(5)} ${f(x.dropErr, 2).padStart(7)} ${f(x.relBias, 2).padStart(9)} ${f(x.relRms, 2).padStart(8)} ${f(x.seen * 100, 0).padStart(4)}%  ${x.auto ? (x.autoRight ? 'read ok' : 'READ WRONG') : 'typed'}${process.env.DEBUG ? `  ${x.src} pre ${f(x.sigPre)} land ${f(x.sigLand)} last-call dist ${x.lastDist} rotor fit span ${f(x.rotSpan)} s sigma ${f(x.rotSigma, 4)} ${x.anchorErr ? `anchor timing err ${f(x.anchorErr.dt, 3)} s, position err ${f(x.anchorErr.du)} pockets, locked ${f(x.anchorErr.lead)} s before anchor${x.anchorErr.own ? ' (own)' : ''}` : ''}` : ''}`);
  }
  const pr = r.profile.priors();
  console.log(`learned: drop speed ${(Math.exp(pr.lwc.mu) / TAU).toFixed(3)} rev/s (true ${(TRUTH.wc / TAU).toFixed(3)}), landing spread ${(pr.fwd.sd / (TAU / 37)).toFixed(1)} pockets`);
  const cm = r.profile.curveModel ? r.profile.curveModel(r.type === 'american' ? 38 : 37) : null;
  if (cm) console.log(`curve model: anchor ${cm.wA.toFixed(3)} rev/s, anchor to drop ${cm.a2d.toFixed(2)} s, rotor time D ${cm.D.toFixed(2)} s, landing spread ${cm.sdSeen?.toFixed(1)} (used ${cm.sd.toFixed(1)}) pockets from ${cm.n} spins; residuals ${(cm.ys || []).map((y) => y.toFixed(1)).join(' ')}; rotor speeds ${r.profile.spins.map((q) => q.rotor ? (q.rotor.w / TAU).toFixed(2) : '-').join(' ')}`);
}
const summ = (rs, label) => {
  const n = rs.length;
  if (!n) return;
  const ex = rs.filter((r) => r.exact).length, w5 = rs.filter((r) => r.win5).length;
  const pT = rs.map((r) => r.pTrue).filter(Number.isFinite);
  console.log(`${label.padEnd(20)} n=${n}  exact ${ex}/${n} (${(100 * ex / n).toFixed(0)}%, chance 2.7%)  within 2: ${w5}/${n} (${(100 * w5 / n).toFixed(0)}%, chance 13.5%)  mean p(true) ${(100 * pT.reduce((a, b) => a + b, 0) / Math.max(1, pT.length)).toFixed(1)}%`);
};
console.log('\n== summary');
summ(all, 'all spins');
summ(all.filter((r) => r.spin <= 3), 'first 3 (cold)');
summ(all.filter((r) => r.spin > 3), 'spin 4+ (learned)');
const autos = all.filter((r) => r.auto);
console.log(`results read by camera: ${autos.filter((r) => r.autoRight).length}/${autos.length} correct, ${all.length - autos.length} typed`);
console.log(`ball-to-rotor angle: scatter ${f(rms(all.map((r) => r.relRms)), 2)} deg, offset ${f(rms(all.map((r) => r.relBias)), 2)} deg; ball seen ${f(100 * all.reduce((a, r) => a + r.seen, 0) / Math.max(1, all.length), 0)}%; drop timing ${f(rms(all.map((r) => r.dropErr).filter(Number.isFinite)), 2)} s`);
