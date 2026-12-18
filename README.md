# Laplace

A web app that watches a real roulette wheel through a camera and calls the pocket before the ball drops. It runs entirely in the browser on a laptop or phone, with no server and no installs, and works offline once loaded.

**Live: https://farisbadawi.github.io/laplace/**

There is no setup. Point the camera at the wheel and it finds the wheel by itself, works out which numbers are where, and keeps hold of it while you hold the phone in your hand.

Named after Laplace's demon: if you know where everything is and how fast it moves, you can predict the future. Roulette is built to fight that, so the app is honest about how sure it is.

## Using it

1. Open the link and tap **Start camera** (phones use the rear camera). No wheel handy? Tap **Watch the simulator**, or load a video of a wheel with **Video**.
2. Point it at the wheel so the whole ring of numbers is in view. Looking down from above works best. The status line turns green when the wheel is locked, and for a moment it draws every pocket number where it thinks it is, so you can see it got it right.
3. Spin. The app spots the ball by itself, shows a live call from the first lap, and locks the call as soon as waiting longer would not improve it (change this in Settings). It then reads which pocket the ball landed in. If it cannot, type the number.
4. Every finished spin teaches it about this wheel. On the first spin it has nothing to go on, so that call is a guess. If you change wheels, use "Forget this wheel".

There is nothing to calibrate, and nothing to tap on the picture.

Keys: Space locks the call now, Esc cancels a spin.

## How it works

1. **Find the wheel.** The red number cells of a roulette wheel form a ring. The app finds red blobs (with a threshold set by the picture itself, so a washed-out image still works) and fits ellipses through them.
2. **Lock the angles.** The pockets are exactly evenly spaced. The app adjusts the ellipse and the camera perspective until the pocket edges round the ring are perfectly periodic, once assuming 37 pockets and once assuming 38. Which count gives clean, even spacing decides European or American. (The colours cannot decide it: red and black alternate on both.)
3. **Read it and measure the rotor.** The order of red, black and green round a wheel is fixed and known. The app slides the whole known sequence round the ring and takes the best match, which gives which way the numbers run and where pocket 0 is. Then, in 24 directions round the wheel, it walks outwards and inwards to find where that code starts and stops. Those points are the rotor's real inner and outer edges, and the lock's circles are fitted to them. Without this, a lock can have every pocket line right and still draw the rotor's edge too big or lopsided.
4. **Zoom in.** Once the wheel is found, only a box round it (rotor plus ball track) is analysed, taken from the camera's full resolution. A wheel that is small in the picture, or a phone held upright, is then analysed at two or three times the detail, and the box follows the wheel.
5. **Follow it, and know when the lock is wrong.** The lock is refreshed on every frame, so it moves with a hand-held camera. If the rotor spins too fast to make out (or a hand is in the way) but the rest of the picture has not moved, it holds the last good lock instead of losing the wheel. The lock's health check is whether the wheel's colour code can still be read through it: evenly spaced edges can be found in the wrong place, the wheel's own colour order cannot. If the code stops reading, the app looks again from scratch.
6. **Rotor angle** is the same sliding match, done every frame. A rotor blurred by speed is read from the green smudge of the zero.
7. **Ball.** The ring of bowl the ball runs on is unrolled into a strip and compared with itself over time. Every spot in the strip keeps a running picture of what is normally there and how much it normally flickers. The ball is light that is new, well beyond that flicker, and thin across the track. This works at any speed: a slow ball is a dot, a fast one is a long faint streak, and either way the bowl behind it was there a moment ago and cancels out. Four things are then thrown away: marks that turn with the rotor (looked at from the rotor they never move), spots that keep flaring up (a ball crosses any one place once a lap), a whole ring lighting up at once (the rotor being spun, or a knock to the camera), and anything with a lot else changing round it (a hand reaching in).
8. **Which thing is the ball.** Every candidate is followed as its own track, and a straight line is fitted through each track's last few sightings. The ball is the track that goes steadily round the rim at one radius. A spin starts the moment such a track has covered about 40 degrees, usually a fifth of a second after the ball is first seen. If it turns out the app was following something else, the real ball takes over at once. The spin carries on while the ball is out of sight (off the edge of the picture, behind the rim), and the app learns which stretches of the rim are blind.
9. **Speed by lap time.** The ball's speed is measured by how long it takes to come back round to the same spot. Both sightings are at the same place in the picture, so camera distortion cancels.
10. **The wheel's own slow-down curve.** A ball on a given wheel slows the same way every spin. The app records that curve from the spins it has watched, so once it sees how fast the ball is going it knows how long until the ball leaves the rim, with no friction formula. On real footage the curve repeats to within about 0.05 s between two speeds, and after a few seconds of a spin the time the ball will reach a given speed, about 15 s later, is known to about 0.15 s.
11. **Landing.** From results it learns how far round the rotor the ball ends up after that point, and how long the rotor keeps turning under the ball before catching it. It also learns how widely this wheel scatters the ball, and the probabilities it shows are that honest spread.
12. **First spin on a new wheel:** nothing is learned yet, so it falls back to a physics fit (`d(speed)/dt = -(a + b * speed^2)`) with typical values. One thing it does know: while the ball is still up on the rim, the speed at which this wheel lets go must be lower than the ball's speed right now, so guesses that say otherwise are dropped as the spin goes on. Treat that call as a guess all the same.

## How accurate is it

Two different questions, with two different answers.

**Does it analyse the video correctly?** Yes, measured on real footage of real wheels:

| Footage | What happened |
|---|---|
| Casino wheel, angled camera, part of the rim off screen (31 minutes, 52 spins) | Wheel held 100% of frames. Every spin picked up within about 0.2 s of the ball becoming visible, and called before the drop. 52 of 52 results read by the camera, and every one checked against the video's own scoreboard (more than 30) was right. |
| Wooden wheel filmed from above, ball thrown at up to 3.9 turns a second (16 minutes, 33 spins) | Every spin picked up while the ball was still a streak. 33 of 33 results read, and the 32 checked against that video's own result bar were all right. |
| The casino footage again, as a phone filming a laptop screen (simulated, 4 minutes, 7 spins) | 7 of 7 results read. |
| Research clips of an automatic casino wheel (2 spin endings) | Both results read correctly (14 and 23). |
| Two cheap plastic wheels (no full spin in the clips) | Found and locked. One rotor spun too fast to read for 14 s: the lock was held throughout. |
| Cold starts: the app switched on at 57 different moments across six wheels | Locked with the right wheel type every time, always within 0.3 s and usually on the first frame. Lock size agreed to within 2 to 4% between starts on the same wheel. On one start the rotor was already blurring, so its numbers could not be read yet. |

**Does the call come true?** That depends on the wheel, and the app tells you which kind you have.

On the simulated wheel (known answers, `npm run eval`), after 3 practice spins:

| | Fixed camera | Hand-held | American, hand-held | Pure chance |
|---|---|---|---|---|
| Results read by the camera | 12 of 12 | 12 of 12 | 10 of 10 | |
| Ball behaves consistently after the drop: exact pocket | 2 of 9 | 2 of 9 | 1 of 7 | 2.7% |
| Same: within 2 pockets | 8 of 9 | 5 of 9 | 5 of 7 | 13.5% |
| Ball bounces widely: within 2 pockets | | 2 of 9 | | 13.5% |

On the real casino wheel above, the calls were no better than chance (4 of 40 within two pockets, where chance gives about 5), and that is the wheel, not the tracking. Over 49 spins, where the ball ended up had no statistically significant link to where it was, or how fast, at any moment before it dropped. That wheel's deflectors and shallow pockets scatter the ball almost uniformly. The wooden wheel filmed from above was the same over 33 spins. A professional wheel is built to do exactly this. A cheaper wheel with deeper pockets usually is not.

So: tracking, timing and reading are reliable. Whether the pocket can be called depends on how much the wheel scatters the ball after it leaves the rim. The app measures that ("Landing spread") and after five results says plainly whether this wheel is predictable.

Known limits:
- It needs red and black number cells with a green zero (every standard wheel has them).
- The first spin on a new wheel is a guess. Calls only mean something after a few results.
- A rotor spinning so fast that the camera blurs it cannot be read: spin it gently, and use good light.
- From a low, flat angle the rim hides the ball and the pockets, and results have to be typed in.
- A tilted wheel (ball always leaving the rim at the same place) is not modelled separately.
- With two wheels on screen it may pick the wrong one.

## Tests

```
npm test                                  # unit tests, including automatic wheel finding
npm run eval -- --spins 12 --shake 1      # end-to-end on the simulated wheel, hand-held
npm run eval -- --cam low --truth ideal   # other options: --cam high|mid|low, --type american
```

## Files

- `src/wheelfind.js`: finding, locking, reading and following the wheel
- `src/analyzer.js`: rotor angle, camera roll, ball candidates and result from each frame
- `src/balltrack.js`: following every candidate and telling the ball from hands and reflections by how it moves
- `src/spin.js`: the life of a spin
- `src/curve.js`: the wheel's learned slow-down curve and the call made from it
- `src/learning.js`: what is remembered per wheel
- `src/physics.js`, `src/predictor.js`: the physics fit used before anything is learned
- `src/geometry.js`: ellipse fitting and the perspective map
- `src/ui/`, `src/main.js`: the twin wheel, the chart and the app itself
- `src/synth/`: simulated wheel, renderer and hand-held camera model, for tests and the demo
