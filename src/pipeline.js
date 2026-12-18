// One frame in, measurements and events out. Shared by the browser app and the test harness
// so what we test is exactly what runs in class. There is no calibration step: the wheel is
// found and followed automatically.

import { WheelLock } from './wheelfind.js';
import { Analyzer } from './analyzer.js';
import { SpinEngine } from './spin.js';
import { Wheel } from './wheel.js';

export class Pipeline {
  constructor({ profile, opts = {} }) {
    this.profile = profile;
    this.opts = opts;
    this.lock = new WheelLock();
    this.analyzer = new Analyzer();
    this.wheel = new Wheel('european');
    this.engine = null;
    this.gen = -1;
    this.G = null;
    this.lastSeen = -Infinity;
  }

  get ready() { return !!this.engine; }
  get locked() { return !!this.lock.G; }

  // forget the wheel and look again (new wheel, or the lock looks wrong)
  relock() { this.lock.reset(); }

  // the frames being fed in are now a crop/zoom of what they were (see WheelLock.remap)
  remap(x0, y0, k) { this.lock.remap(x0, y0, k); }

  // rgba frame of size W x H at time t (seconds)
  process(rgba, W, H, t) {
    const G = this.lock.update(rgba, W, H, !!this.engine && this.engine.state === 'tracking', this.lastConf ?? 1);
    if (!G) return { t, locked: this.locked, found: false, events: [], state: this.engine ? this.engine.state : 'searching' };
    this.G = G;
    this.lastSeen = t;
    if (G.gen !== this.gen) {
      // a fresh lock: new references. Keep the engine (and any spin in flight) for the same kind of wheel
      this.gen = G.gen;
      this.analyzer.reset();
      if (!this.engine || this.wheel.type !== G.type) {
        this.wheel = new Wheel(G.type);
        this.engine = new SpinEngine({ wheel: this.wheel, profile: this.profile, numDir: G.numDir, opts: this.opts });
      }
      this.engine.numDir = G.numDir;
    }
    const e = this.engine;
    e.flatView = G.E.b / G.E.a < 0.62;
    const hint = e.ballHint(t);
    const m = this.analyzer.process(G, rgba, W, H, t, hint);
    this.lastConf = m.rotor ? m.rotor.conf : 0;
    // can the camera see a given point of the wheel? (stator coordinates -> inside the picture)
    const ca = Math.cos(m.alpha), sa = Math.sin(m.alpha);
    e.frameTest = (x, y) => {
      const p = G.map.toImage(ca * x - sa * y, sa * x + ca * y);
      return p.x > 6 && p.y > 6 && p.x < W - 6 && p.y < H - 6;
    };
    // Learn what the pocket ring looks like while the ball is known to be elsewhere; when the
    // ball is out of sight or has dropped, look for it sitting in a pocket.
    const want = e.wantsPocket(t);
    const pocket = this.analyzer.pocketScan(G, rgba, W, H, !want);
    const events = e.update(t, m.rotor, m.ball, want ? pocket : null);
    return { t, locked: true, found: true, G, rotor: m.rotor, ball: m.ball, alpha: m.alpha, pocket, hint, events, state: e.state };
  }

  setOpts(o) {
    Object.assign(this.opts, o);
    if (this.engine) Object.assign(this.engine.opts, o);
  }
}
