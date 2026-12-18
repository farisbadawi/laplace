# Laplace

A web app that watches a real roulette wheel through a camera and calls the pocket before the ball drops.

**Live: https://farisbadawi.github.io/laplace/** (works on laptops and phones) It runs entirely in the browser (laptop or phone), needs no server, no installs and no internet once loaded.

Named after Laplace's demon: if you know where everything is and how fast it moves, you can predict the future. Roulette is built to fight that, so the app is honest about how sure it is.

## Run it

Laptop:

```
cd laplace
python3 -m http.server 8080
```

Open http://localhost:8080 in Chrome, Safari or Edge. Browsers only allow the camera on `localhost` or on an `https://` page.

Phone: open https://farisbadawi.github.io/laplace/, tap Camera, allow access. The rear camera is used by default. (Phones only allow the camera on https pages, which is why it lives on GitHub Pages.)

No wheel? Tap **Simulator**. It renders a 3D wheel with real perspective, motion blur and noise, calibrates itself and spins on its own, so you can see every part working.

## Using it on a real wheel

1. **Camera.** Mount it so it cannot move (a stand or a stack of books). Higher is better: looking down at the wheel at 45 degrees or more. The whole ball track must be in frame. 60 fps helps if the camera offers it.
2. **Calibrate** (about 20 seconds). The frame freezes, then you tap:
   - 6 to 8 points around the outer edge of the ball track, all the way round
   - 5 or more points around the outer edge of the spinning number ring
   - the green 0, then the pocket next to it (32 on a European wheel, 28 on an American one)

   The app then draws every pocket number over the frozen picture. Check they sit on the real pockets.
3. **Spin.** The app spots the launch by itself, predicts live, and locks a call 3 seconds before the ball drops (change this in Settings). It reads the result itself when it can; otherwise type the number into the card.
4. **Practice spins matter.** Every finished spin teaches the app about this wheel. With no practice it only knows physics, so its calls are close to guessing. If you get practice spins, use all of them, and type the result whenever the camera could not read it. If you move the camera, calibrate again. If you change wheels, use "Forget this wheel".

Keys: Space locks the call now, C calibrates, Esc cancels a spin.

## How it works

1. **Perspective lock.** A tilted camera squashes the far side of the wheel. The 37 pockets are evenly spaced in reality, so the app searches for the camera tilt that makes the pocket edges perfectly periodic again (score shown as "pockets 96% even"). This needs no lens or focal length information and fixes angles to under a degree.
2. **Rotor tracking.** The ring of pockets is unrolled into a 360 degree colour strip each frame and slid against a reference strip with an FFT cross-correlation. The best match is the rotor angle.
3. **Ball tracking.** The ball track never moves, so the app keeps a background picture of it. Anything bright and new on it is the ball. It learns which parts of the track the camera cannot see (behind the rim) so it does not mistake those for a drop.
4. **Physics.** While on the rim the ball slows as `d(speed)/dt = -(a + b * speed^2)` (rolling friction plus air drag). This is fitted live to the ball's angles. The ball leaves the rim at a fairly fixed speed for a given wheel.
5. **Monte Carlo prediction.** 3,000 possible futures consistent with what the camera has seen are played forward: when the ball drops, where, which pocket is under it when it lands, and how far it bounces. The share of futures ending in each pocket is that pocket's probability. These are the brass bars on the twin wheel.
6. **Learning.** After each spin it stores the physics and the result, then recomputes how far past the drop point the ball tends to end up. It also checks for a tilted wheel (balls falling off one side more often).

The right panel is a digital twin: a wireframe wheel that turns with the real rotor, shows the ball, the drop zone, possible ball paths and the probability of every pocket.

## How accurate is it

Measured with `npm run eval` (simulated wheel, real pipeline, 3 camera angles, 45 spins each):

| | Tidy physics | Realistic bounces | Pure chance |
|---|---|---|---|
| Ball angle error | 0.5 degrees | 0.5 degrees | |
| Rotor angle error | 0.5 degrees | 0.5 degrees | |
| Exact pocket, after 3 practice spins | 33% | 3% | 2.7% |
| Within 2 pockets of the call | 86% | 19% | 13.5% |
| Result read by the camera (medium and high angles) | all correct | all correct | |

What this means: the video analysis is very precise. How often the call is right depends on the wheel. If the ball behaves consistently after it drops, the app is right a third of the time and almost always within two pockets. If the ball bounces chaotically, nobody can do much better than a small edge over chance. That matches published research (Small and Tse, 2012, found a similar small edge). The "Landing spread" figure in the app tells you which kind of wheel you have after a few spins.

## Tests

```
npm test                       # unit tests for the maths
npm run eval -- --spins 15     # end-to-end on the simulated wheel (add --truth ideal, --cam low)
node test/make-video.mjs out.mp4 100 mid   # render a test video with known answers
```

## Files

- `src/geometry.js`, `src/perspective.js`, `src/calibration.js`: wheel geometry, perspective lock
- `src/tracker.js`: rotor and ball measurement from frames
- `src/physics.js`, `src/predictor.js`: ball physics fit and Monte Carlo prediction
- `src/spin.js`, `src/learning.js`: spin life cycle, result reading, learning per wheel
- `src/ui/`: digital twin and confidence chart; `src/main.js` wires it all together
- `src/synth/`: simulated wheel (physics and renderer) used for tests and demo mode
