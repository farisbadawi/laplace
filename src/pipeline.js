// One frame in, measurements and events out. Shared by the browser app and the test harness
// so what we test is exactly what runs in class.

import { FrameAnalyzer } from './tracker.js';
import { SpinEngine } from './spin.js';
import { deriveCalibration } from './calibration.js';

export class Pipeline {
  constructor({ wheel, profile, opts = {} }) {
    this.wheel = wheel;
    this.profile = profile;
    this.opts = opts;
    this.analyzer = null;
    this.engine = null;
    this.calib = null;
  }

  // clicks: fractions of the frame. rgba: the frozen frame the user tapped on.
  calibrate(clicks, W, H, rgba) {
    const c = deriveCalibration(clicks, W, H, rgba, this.wheel.N);
    if (c.error) return c;
    this.calib = c;
    this.analyzer = new FrameAnalyzer(c);
    this.analyzer.setReference(rgba);
    const prev = this.engine;
    this.engine = new SpinEngine({ wheel: this.wheel, profile: this.profile, numDir: c.numDir || 1, opts: this.opts });
    if (prev) this.engine.last = prev.last;
    return c;
  }

  get ready() { return !!this.analyzer; }

  process(rgba, t) {
    if (!this.analyzer) return null;
    const a = this.analyzer, e = this.engine;
    const rotor = a.measureRotor(rgba, t);
    const hint = e.ballHint(t);
    const ball = a.measureBall(rgba, t, hint);
    const pocket = e.state === 'dropped' ? a.ballInPocket() : null;
    const events = e.update(t, rotor, ball, pocket);
    return { t, rotor, ball, pocket, hint, events, state: e.state };
  }

  setOpts(o) {
    Object.assign(this.opts, o);
    if (this.engine) Object.assign(this.engine.opts, o);
  }
}
