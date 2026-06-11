# Random Bible Study Roll

Roll your way through Scripture. A daily-return Bible study companion
built around random chapter selection, seedable rolls, and persistent
study Reads.

Lives at: **https://roll.randombiblestudy.com**

Companion to the spinner at https://randombiblestudy.com — different
app, different rhythm, sibling repos.

## What it does

- **Roll** — randomly pick chapters from a 1,189-chapter pool using
  a two-stage weighted die (book first, chapter within book).
- **Seedable** — every roll is recorded with the seed used. Type a
  word ("FAITH"), tap the 🎲 for a random hex token, or save a default.
- **Reproducible** — paste a seed back into the field, get the same
  roll (given identical pool state).
- **Reads** — long-running studies. The pool shrinks as you complete
  chapters; finished books drop off the die.
- **History** — every roll logged with date, seed, weights snapshot.
  Granular delete restores chapters to the pool.

## Architecture

Vanilla JS, no build step. Three layers:

1. `roll-engine.js` — RNG (crypto + Mulberry32 seedable), weights,
   filters, two-stage roll math, distribution simulator.
2. `reads.js` — Read class, persistent history, granular pool
   derivation. Storage abstraction is `localStorage` now, swappable
   for Capacitor `Preferences` when wrapped for iOS.
3. `dice-app.js` — UI controller. Mobile-first single column, three
   views (Home / Read / Settings), imperative DOM rendering.

## Files

```
index.html        — entry point
bible-data.js     — canonical 66-book Protestant canon (copy of
                    the one in random-bible-study; static data so
                    duplication is fine)
roll-engine.js    — Phase 0 math engine
reads.js          — Phase 1 Reads + history + persistence
dice.css          — styling
dice-app.js       — UI controller
CNAME             — GitHub Pages custom-domain pin
```

## Phases

- [x] Phase 0 — Engine + RNG
- [x] Phase 1 — Reads + persistence + history
- [x] Phase 2 — Mobile shell (text UI)
- [ ] Phase 3 — Templates, filters, weights UI
- [ ] Phase 4 — Three.js + Rapier dice
- [ ] Phase 5 — Topical / Word / Theme pool types
- [ ] Phase 6 — Capacitor wrap → iOS App Store
