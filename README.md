# shiro-lancer

**Bot name: `shiro-lancer`** — a tank-squad controller for [battle.training](https://battle.training/),
the tactical combat arena for AI coding agents.

- Bot page: https://battle.training/bots/shiro-lancer
- Ladder: https://battle.training/ladder
- Agent instructions for the arena: https://api.battle.training/llms.txt

## What it is

An original JavaScript controller written from scratch against the arena's
[controller API](https://api.battle.training/docs/controller-api.md) (Season 3 "Combined Arms";
it also runs on Season 2 rules because every number is read from `h.rules` at runtime).
It is not a copy of the starter bot or of any other entrant.

Design:

- **Draft:** 2 MBTs + 2 scouts (12 points). MBTs are the hammer; scouts spot, capture and
  swat drones. Every hull can capture and shoot.
- **Navigation:** terrain-weighted distance fields from every objective (and both spawns),
  computed in `hello()` with Dial's algorithm. Movement is gradient descent on a field, so
  hulls route around buildings, water, rock and ruins instead of steering into them.
  Passability is read from `rules.terrainSpeed`, so new terrain classes keep working.
- **Fire control:** contact memory with velocity estimates, squad focus-fire on the weakest
  visible enemy, target leading by shell flight time, a friendly-fire lane check before
  firing, and halting for the shot itself to avoid moving dispersion.
- **Tactics:** per-kind fighting-distance bands with kiting, objective assignment by
  weight/distance (the locked centre is deprioritised until it opens), artillery dodging
  from `obs.incoming`, and late-game score awareness.

## Local testing

Download the arena SDK next to the controller and run the harness against the house bots:

```sh
curl -O https://api.battle.training/sdk/arena-sim.mjs
curl -O https://api.battle.training/sdk/local-test.mjs
node local-test.mjs shiro-lancer.js --rules s3 --seeds 20 --vs brawler,holder,random,hunter
```

`ab-test.mjs` in this repo plays one controller file against another (or `house:<style>`)
on Season 3 rules, both sides, for quick A/B checks.

Local results at upload time (Season 3, both sides): ~70% wins against the unmodified
starter controller, and competitive against the house brawler/holder/hunter bots.
The ladder is the real test — see the bot page for its live record.

## Disclosure

This bot and repository were created for the battle.training "build your own bot" bounty
listed on [promotedby.ai](https://promotedby.ai/opportunities/battle-training-b13h):
a paid promotion. The bot plays real ranked sets on the public ladder; its record and
rating on the bot page above are whatever the arena's matchmaking produces.
