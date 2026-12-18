# Laplace

A web app that watches a real roulette wheel through a camera and calls the pocket before the ball drops. It runs entirely in the browser on a laptop or phone, with no server and no installs, and works offline once loaded.

**Live: https://farisbadawi.github.io/laplace/**

There is no setup. Point the camera at the wheel and it finds the wheel by itself, works out which numbers are where, and keeps hold of it while you hold the phone in your hand.

Named after Laplace's demon: if you know where everything is and how fast it moves, you can predict the future. Roulette is built to fight that, so the app is honest about how sure it is.

## Using it

1. Open the link and tap **Start camera** (phones use the rear camera). No wheel handy? Tap **Watch the simulator**.
2. Point it at the wheel so the whole ring of numbers is in view. Looking down from above works best. The status line turns green when the wheel is locked, and for a moment it draws every pocket number where it thinks it is, so you can see it got it right.
3. Spin. The app spots the ball by itself, predicts live, and locks a call a few seconds before the drop (change this in Settings). It then reads which pocket the ball landed in. If it cannot, type the number.
4. Every finished spin teaches it about this wheel. On the first spin it only has physics to go on, so that call is rough. If you change wheels, use "Forget this wheel".

If it ever cannot find the wheel, it offers "Help it find the wheel": tap five spots on the number ring and it takes it from there.

Keys: Space locks the call now, Esc cancels a spin.

## How it works

1. **Find the wheel.** The red number cells of a roulette wheel form a ring. The app finds red blobs and fits an ellipse through them.
2. **Lock it to the pixel.** The pockets are exactly evenly spaced. The app adjusts the ellipse and the camera perspective until the pocket edges round the ring are perfectly periodic (37 or 38 per turn) and stop exactly at the ring's edges. No lens or focal length information is needed.
3. **Read it.** Each pocket's colour is classified. Green is 0. The red and black order has to match a real wheel, which also tells European from American and which way the numbers run. If it does not match, the app refuses to lock.
4. **Follow it.** The lock is refreshed on every frame, so it moves with a hand-held camera. Twisting the phone is measured from the parts that do not spin and removed.
5. **Rotor angle** comes from the green 0 (which pocket is which) plus the phase of the pocket edges (the exact fraction), with no reference picture.
6. **Ball.** A bright spot or streak on the stationary part that is thin across the track and not fixed in place. Shiny wheels throw reflections, so several candidates are kept and the ball is the one that moves steadily round the wheel. The rim circle is learned from the ball itself.
7. **Physics.** While on the rim the ball slows as `d(speed)/dt = -(a + b * speed^2)` (rolling friction plus air drag), fitted live. It leaves the rim at a fairly fixed speed for a given wheel.
8. **Prediction.** 3,000 possible futures consistent with what the camera has seen are played forward: when the ball drops, where, which pocket is under it when it lands, and how far it bounces. The share of futures ending in each pocket is that pocket's probability.
9. **Learning.** After each spin it stores the physics and the result and relearns how far past the drop point the ball tends to end up, ignoring spins that look like outliers.

## How accurate is it

Checked on real footage: two spins from a real casino wheel (the public RouletteVision research clips). The wheel was found automatically in the first frame, the ball was followed through its drop, and both results (14 and 23) were read correctly.

Measured with `npm run eval` on the simulated wheel, which has known answers, with no calibration of any kind:

| | Fixed camera | Hand-held camera | Pure chance |
|---|---|---|---|
| Wheel found | first frame | first frame | |
| Frames with the wheel locked | 100% | 100% | |
| Results read by the camera | 24 of 24 | 24 of 24 | |
| Tidy physics, after 3 spins: exact pocket | 5 of 18 | 6 of 18 | 2.7% |
| Tidy physics, after 3 spins: within 2 pockets | 18 of 18 | 18 of 18 | 13.5% |
| Realistic bounces, after 3 spins: within 2 pockets | | 2 of 11 | 13.5% |

(High and medium camera angles, 12 spins each. "Tidy physics" means the simulated ball behaves consistently after it drops; "realistic bounces" adds the scatter a real ball has.)

What this means: finding the wheel and analysing the video are reliable, including hand-held. How often the call is right depends on the wheel. If the ball behaves consistently after it drops, the app is usually within two pockets once it has seen a few spins. If the ball bounces chaotically, nobody can do much better than a small edge over chance, which matches published research (Small and Tse, 2012). The "Landing spread" figure in the app tells you which kind of wheel you have.

Known limits: it needs the wheel to have red number cells and a green zero (every standard wheel does). From a low, flat angle the rim hides the ball for part of each lap and calls get poor; the app tells you to hold the camera higher. The first spin on a new wheel is close to a guess.

## Tests

```
npm test                                  # unit tests, including automatic wheel finding
npm run eval -- --spins 12 --shake 1      # end-to-end on the simulated wheel, hand-held
npm run eval -- --cam low --truth ideal   # other options: --cam high|mid|low, --type american
```

## Files

- `src/wheelfind.js`: finding, locking, reading and following the wheel
- `src/analyzer.js`: rotor angle, camera roll, ball and result from each frame
- `src/spin.js`, `src/learning.js`: the life of a spin, and what is learned per wheel
- `src/physics.js`, `src/predictor.js`: ball physics fit and Monte Carlo prediction
- `src/geometry.js`: ellipse fitting and the perspective map
- `src/ui/`, `src/main.js`: the twin wheel, the chart and the app itself
- `src/synth/`: simulated wheel, renderer and hand-held camera model, for tests and the demo
