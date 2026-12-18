// Render the simulated wheel to an H.264 video, with ground truth, for testing the real
// browser flow (video file -> calibrate by tapping -> calls -> results).
// Usage: node test/make-video.mjs <out.mp4> [seconds=80] [cam=mid] [truth=real|ideal]

import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { WheelSim, GEOM, TRUE_WHEEL } from '../src/synth/sim.js';
import { WheelRenderer } from '../src/synth/render.js';
import { Wheel, TAU } from '../src/wheel.js';

const [out = 'sim.mp4', secs = '80', camName = 'mid', truthName = 'real'] = process.argv.slice(2);
const CAMS = { high: { dist: 1.5, elev: 1.15, azim: -1.2 }, mid: { dist: 1.5, elev: 0.95, azim: -1.2 }, low: { dist: 1.6, elev: 0.6, azim: 0.4 } };
const truth = truthName === 'ideal'
  ? { ...TRUE_WHEEL, wcSd: 0.002, paramSd: 0.01, tauFsd: 0.02, kickSd: 0.02, bounceSd: 0.4, tiltAmp: 0 }
  : TRUE_WHEEL;
const W = 1280, H = 720, FPS = 30;
const wheel = new Wheel('european');
const sim = new WheelSim({ seed: 4242, truth });
const R = new WheelRenderer({ W, H, order: wheel.order, cam: CAMS[camName] });

// calibration taps for a freeze at t = 1.0 s, as fractions of the frame
const tCal = 1.0;
const proj = (r, th, z) => R.project([r * Math.cos(th), r * Math.sin(th), z]);
const fr = (p) => ({ x: p.x / W, y: p.y / H });
const rP = (GEOM.rPocketIn + GEOM.rNumIn) / 2;
const phi = sim.rotorAngle(tCal);
const clicks = {
  trackPts: [0, 1, 2, 3, 4, 5, 6, 7].map((i) => fr(proj(GEOM.rRim, (i / 8) * TAU + 0.3, 0))),
  rotorPts: [0, 1, 2, 3, 4, 5].map((i) => fr(proj(GEOM.rRotor, (i / 6) * TAU + 0.1, GEOM.zRotor))),
  zeroPt: fr(proj(rP, phi, GEOM.zRotor)),
  nextPt: fr(proj(rP, phi + TAU / 37, GEOM.zRotor)),
};

const ff = spawn('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${W}x${H}`, '-r', String(FPS), '-i', '-',
  '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p', out], { stdio: ['pipe', 'inherit', 'inherit'] });
const spins = [];
let next = 2.5;
const img = new Uint8ClampedArray(W * H * 4);
const total = +secs * FPS;
for (let f = 0; f < total; f++) {
  const t = f / FPS;
  if (next !== null && t >= next) { sim.launch(t); next = null; }
  const tr = sim.traj;
  if (tr && next === null && t > tr.tSettle + 3) {
    spins.push({ launch: tr.tLaunch, drop: tr.tDrop, settle: tr.tSettle, result: String(wheel.numberAt(tr.pocket)) });
    next = t + 1.5;
  }
  R.render(t, (x) => sim.rotorAngle(x), (x) => sim.ball(x), img);
  if (!ff.stdin.write(Buffer.from(img.buffer))) await new Promise((r) => ff.stdin.once('drain', r));
}
ff.stdin.end();
await new Promise((r) => ff.on('close', r));
writeFileSync(out.replace(/\.mp4$/, '.json'), JSON.stringify({ tCal, clicks, spins }, null, 1));
console.log(`wrote ${out}: ${spins.length} complete spins`, spins.map((s) => s.result).join(' '));
