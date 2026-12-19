// shiro-lancer — an original battle.training Armor controller.
//
// Written from scratch against docs/controller-api.md (Season 3 "Combined Arms", also runs on
// Season 2 rules: every number is read from h.rules at runtime).
//
// v2 (2026-12-19, candidate — not uploaded yet): objective-first rework after v1's
// ranked losses (5 of 6 were hill_locked objective blowouts; wins were all eliminations).
//  - draft: 2 APCs + MBT + scout (12 pts). APCs capture at 2x (centre weight 4 => 8/tick),
//    MBT is the hammer, scout spots and swats drones.
//  - movement priority is objectives > chasing: contest enemy-held points by sitting in
//    the radius (stops their scoring), keep a defender on held points instead of leaving.
//  - MBTs never target drones (antiAir:false, finite 18 rounds); a hull only fires at a
//    contact it can see itself (seenBy), so shells are not wasted into buildings/ridges.
//  - hello(): terrain-weighted distance fields from every objective and from the enemy spawn over
//    passable tiles (passability read from rules.terrainSpeed, so buildings/water/rock/ruins
//    are all handled), cost weighted by terrain speed. Movement is gradient descent on a field,
//    which routes around obstacles instead of steering into them.
//  - contact memory with velocity estimates; the whole squad focus-fires one target
//    (weakest visible enemy, preferring ones already in range) and leads moving targets by
//    shell flight time.
//  - range-band kiting: each kind fights from its own distance band and backs off when crowded;
//    hulls halt for the shot itself (moving dispersion), then move again.
//  - friendly-fire lane check before firing, artillery dodge from obs.incoming,
//    objective assignment by weight/distance, late-game score awareness.

const FP = 65536;
const FULL = 4096;

let R = null;          // rules
let MAP = null;        // map
let SIDE = 0;
let FIELDS = [];       // distance field per objective index
let FIELD_ENEMY = null;
let FIELD_HOME = null;
let CENTRE = null;     // map centre in FP
let memory = new Map(); // contact id -> {x,y,vx,vy,kind,hpFrac,seen}
let lastTick = 0;

function dist(ax, ay, bx, by) { return Math.hypot(bx - ax, by - ay); }
function angleTo(ax, ay, bx, by) { return Math.round((Math.atan2(by - ay, bx - ax) / (2 * Math.PI)) * FULL) & (FULL - 1); }
function angDiff(a, b) { let d = (b - a) & (FULL - 1); return d > FULL / 2 ? d - FULL : d; }
function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }

function tileAt(x, y) {
  const tx = Math.floor(x / FP), ty = Math.floor(y / FP);
  if (tx < 0 || ty < 0 || tx >= MAP.width || ty >= MAP.height) return -1;
  return ty * MAP.width + tx;
}
function passableTile(tx, ty) {
  if (tx < 0 || ty < 0 || tx >= MAP.width || ty >= MAP.height) return false;
  return (R.terrainSpeed[MAP.terrain[ty * MAP.width + tx]] ?? 0) > 0;
}

// Distance field over passable tiles with terrain-speed-weighted integer costs,
// computed with Dial's algorithm (bucket Dijkstra) to stay inside the hello() budget.
function distanceField(sx, sy) {
  const W = MAP.width, H = MAP.height;
  const field = new Float64Array(W * H).fill(Infinity);
  let seed = -1;
  outer: for (let r = 0; r <= 6; r++) {
    for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) {
      if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
      if (passableTile(sx + dx, sy + dy)) { seed = (sy + dy) * W + (sx + dx); break outer; }
    }
  }
  if (seed < 0) return field;
  const MAXC = 6;                 // max edge cost
  const buckets = [];
  for (let i = 0; i <= MAXC; i++) buckets.push([]);
  field[seed] = 0;
  buckets[0].push(seed);
  let dist = 0, remaining = 1;
  while (remaining > 0) {
    const bucket = buckets[dist % (MAXC + 1)];
    if (!bucket.length) { dist++; continue; }
    const i = bucket.pop();
    remaining--;
    if (field[i] < dist) continue;
    const x = i % W, y = (i / W) | 0;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      if (!dx && !dy) continue;
      const nx = x + dx, ny = y + dy;
      if (!passableTile(nx, ny)) continue;
      if (dx !== 0 && dy !== 0 && (!passableTile(x + dx, y) || !passableTile(x, y + dy))) continue;
      const ni = ny * W + nx;
      const sp = R.terrainSpeed[MAP.terrain[ni]] ?? 1;
      let cost = sp >= 0.9 ? 2 : sp >= 0.55 ? 3 : 4;
      if (dx !== 0 && dy !== 0) cost = Math.round(cost * 1.5);
      const nc = dist + cost;
      if (nc < field[ni]) {
        field[ni] = nc;
        buckets[nc % (MAXC + 1)].push(ni);
        remaining++;
      }
    }
  }
  return field;
}

function fieldAt(field, x, y) {
  const i = tileAt(x, y);
  return i < 0 ? Infinity : field[i];
}

// Steer order that descends a distance field from the unit's position.
function descendOrder(u, field, spec) {
  const tx = Math.floor(u.x / FP), ty = Math.floor(u.y / FP);
  let best = null, bestVal = Infinity;
  for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
    if (!dx && !dy) continue;
    const nx = tx + dx, ny = ty + dy;
    if (!passableTile(nx, ny)) continue;
    const v = field[ny * MAP.width + nx];
    if (v < bestVal) { bestVal = v; best = [nx * FP + FP / 2, ny * FP + FP / 2]; }
  }
  if (!best || !isFinite(bestVal)) return null;
  return driveToward(u, best[0], best[1], spec, 1);
}

function driveToward(u, gx, gy, spec, throttleFrac) {
  const want = angleTo(u.x, u.y, gx, gy);
  const d = angDiff(u.heading, want);
  const steer = clamp(Math.round((d / Math.max(1, spec.turnRate)) * FP), -FP, FP);
  let throttle = Math.round(FP * throttleFrac);
  if (Math.abs(d) > 1024) throttle = Math.round(FP * 0.15);       // mostly turn first
  else if (Math.abs(d) > 512) throttle = Math.round(FP * 0.55);
  if (u.blocked) { throttle = -FP; return { steer: FP, throttle }; }
  return { steer, throttle };
}

// Is a friendly hull standing in the firing lane to (tx,ty)?
function laneBlocked(u, tx, ty, units) {
  const dx = tx - u.x, dy = ty - u.y;
  const len2 = dx * dx + dy * dy;
  if (len2 === 0) return false;
  for (const f of units) {
    if (!f.alive || f.id === u.id || f.kind === "drone") continue;
    const t = ((f.x - u.x) * dx + (f.y - u.y) * dy) / len2;
    if (t < 0.08 || t > 0.92) continue;
    const px = u.x + dx * t, py = u.y + dy * t;
    if (dist(f.x, f.y, px, py) < FP * 1.15) return true;
  }
  return false;
}

const BAND = { // preferred fighting distance in tiles [min, ideal]
  mbt: [11, 19], apc: [6, 10], scout: [12, 16], artillery: [30, 45],
  missile: [18, 30], engineer: [4, 7], drone: [14, 20],
};

globalThis.controller = {
  draft(h) {
    const d = h.draft;
    if (!d) return undefined;
    const pick = ["apc", "apc", "mbt", "scout"];
    const cost = pick.reduce((c, k) => c + (d.costs[k] ?? 99), 0);
    return cost <= d.budget && pick.every(k => d.roster.includes(k)) ? pick : undefined;
  },

  hello(h) {
    R = h.rules; MAP = h.map; SIDE = h.side;
    CENTRE = [MAP.width * FP / 2, MAP.height * FP / 2];
    memory = new Map();
    FIELDS = (h.objectives || []).map(o => distanceField(Math.floor(o.x / FP), Math.floor(o.y / FP)));
    const es = MAP.spawns[1 - SIDE], hs = MAP.spawns[SIDE];
    FIELD_ENEMY = distanceField(es[0], es[1]);
    FIELD_HOME = distanceField(hs[0], hs[1]);
  },

  tick(o) {
    lastTick = o.tick;
    const units = o.units.filter(u => u.alive);
    // --- contact memory with velocity ---
    const seenNow = new Set();
    for (const c of o.contacts) {
      seenNow.add(c.id);
      const m = memory.get(c.id);
      if (m && o.tick > m.seen) {
        const dt = o.tick - m.seen;
        m.vx = (c.x - m.x) / dt; m.vy = (c.y - m.y) / dt;
      }
      memory.set(c.id, { x: c.x, y: c.y, vx: m ? m.vx : 0, vy: m ? m.vy : 0,
                         kind: c.kind, hpFrac: c.hpFrac, seen: o.tick });
    }
    for (const [id, m] of memory) if (o.tick - m.seen > 400) memory.delete(id);

    // --- focus target: weakest visible enemy, bonus if already in someone's range ---
    let focus = null, focusScore = -Infinity;
    for (const c of o.contacts) {
      let s = (1 - c.hpFrac / FP) * 100;
      if (c.kind === "artillery" || c.kind === "missile") s += 25;
      if (c.kind === "apc") s += 35;              // double-capture hull: kill it first
      if (c.kind === "drone") s -= 200;           // spotters are not worth chasing
      // enemy sitting on an objective is the one bleeding us points
      for (const ob of o.objectives || []) {
        if (dist(c.x, c.y, ob.x, ob.y) < ob.radius) { s += 30 + ob.weight * 8; break; }
      }
      let nearest = Infinity;
      for (const u of units) nearest = Math.min(nearest, dist(u.x, u.y, c.x, c.y) / FP);
      s -= nearest * 0.7;
      if (s > focusScore) { focusScore = s; focus = c; }
    }

    const myScore = o.score[SIDE], foeScore = o.score[1 - SIDE];
    const ticksLeft = (R.maxTicks || 4800) - o.tick;
    const centreOpens = R.centreOpensAt ?? 0;

    // --- objective assignment: greedy by (weight / field distance), APC prefers heavy points ---
    const objectives = o.objectives || [];
    const assignments = new Map(); // unit id -> objective index
    const claimants = units.filter(u => u.kind !== "drone");
    const pairs = [];
    for (const u of claimants) {
      objectives.forEach((ob, i) => {
        const fd = fieldAt(FIELDS[i], u.x, u.y);
        if (!isFinite(fd)) return;
        let w = ob.weight;
        const isCentre = dist(ob.x, ob.y, CENTRE[0], CENTRE[1]) < FP * 6;
        if (isCentre && o.tick < centreOpens) w *= 0.35;  // pre-position, flanks score first
        if (ob.owner === 1 - SIDE) w *= 1.8;               // contest: stop their scoring
        if (ob.owner === SIDE && ob.state === "held") w *= 0.55; // keep a defender, don't abandon
        if (u.kind === "apc") w *= 1 + ob.weight * 0.45;   // double capture on heavy points
        if (u.kind === "scout" && isCentre) w *= 0.5;       // scout dies alone in the middle
        if (u.kind === "mbt" && !isCentre) w *= 0.8;
        pairs.push({ u, i, score: w / (6 + fd) });
      });
    }
    pairs.sort((a, b) => b.score - a.score);
    const perObjective = new Map();
    for (const p of pairs) {
      if (assignments.has(p.u.id)) continue;
      const n = perObjective.get(p.i) || 0;
      if (n >= 2) continue; // at most two hulls per point
      assignments.set(p.u.id, p.i);
      perObjective.set(p.i, n + 1);
    }

    const orders = [];
    for (const u of o.units) {
      if (!u.alive) continue;
      const spec = R.units[u.kind];
      const order = { id: u.id };
      const band = BAND[u.kind] || [8, 14];
      const hpFrac = u.hp / Math.max(1, u.maxHp);

      // nearest visible enemy to this unit
      let near = null, nearD = Infinity;
      for (const c of o.contacts) {
        const d = dist(u.x, u.y, c.x, c.y) / FP;
        if (d < nearD) { nearD = d; near = c; }
      }
      let target = focus || near;
      if (u.kind === "mbt" && target && target.kind === "drone") {
        target = null;
        let bd = Infinity;
        for (const c of o.contacts) {
          if (c.kind === "drone") continue;
          const d = dist(u.x, u.y, c.x, c.y) / FP;
          if (d < bd) { bd = d; target = c; }
        }
      }
      const targetD = target ? dist(u.x, u.y, target.x, target.y) / FP : Infinity;

      // --- movement decision ---
      let move = null;
      // dodge incoming artillery
      let dodging = false;
      for (const inc of o.incoming || []) {
        if (dist(u.x, u.y, inc.x, inc.y) < FP * 3.4 && inc.ticks < 30) {
          const away = angleTo(inc.x, inc.y, u.x, u.y) + 1024; // perpendicular-ish
          const gx = u.x + Math.cos(away / FULL * 2 * Math.PI) * FP * 6;
          const gy = u.y + Math.sin(away / FULL * 2 * Math.PI) * FP * 6;
          move = driveToward(u, gx, gy, spec, 1);
          dodging = true;
          break;
        }
      }

      const gunRange = spec.gun && spec.gun.maxRange ? spec.gun.maxRange / FP : 0;
      const inFight = target && targetD < gunRange + 6 && u.kind !== "drone";

      const assignedOb = assignments.has(u.id) ? objectives[assignments.get(u.id)] : null;
      const onPoint = assignedOb && dist(u.x, u.y, assignedOb.x, assignedOb.y) < assignedOb.radius;
      if (!dodging) {
        if (inFight && nearD < band[0] && !onPoint) {
          // too close: back away while keeping the gun on target (but never kite off a point)
          const awayA = angleTo(target.x, target.y, u.x, u.y);
          const gx = u.x + Math.cos(awayA / FULL * 2 * Math.PI) * FP * 8;
          const gy = u.y + Math.sin(awayA / FULL * 2 * Math.PI) * FP * 8;
          move = driveToward(u, gx, gy, spec, 1);
        } else if (inFight && targetD <= gunRange && u.reload === 0 && target.kind !== "drone") {
          move = { steer: 0, throttle: 0 }; // halt for an accurate shot
        } else if (assignments.has(u.id)) {
          const i = assignments.get(u.id);
          const ob = objectives[i];
          const dOb = dist(u.x, u.y, ob.x, ob.y) / FP;
          const inside = dOb < (ob.radius / FP) * 0.85;
          if (inside) {
            move = { steer: 0, throttle: 0 }; // sit on the point: hold or contest
          } else {
            move = descendOrder(u, FIELDS[i], spec) || driveToward(u, ob.x, ob.y, spec, 1);
          }
        } else if (target && target.kind !== "drone" && targetD < 24) {
          move = driveToward(u, target.x, target.y, spec, 1);
        } else if (myScore > foeScore && ticksLeft < 1200) {
          move = descendOrder(u, FIELD_HOME, spec); // protect the lead
        } else {
          // no contact: advance toward the enemy half via the enemy-spawn field,
          // but stop well short of their spawn
          const fd = fieldAt(FIELD_ENEMY, u.x, u.y);
          if (fd > 26) move = descendOrder(u, FIELD_ENEMY, spec);
          else move = { steer: 0, throttle: 0 };
        }
        // badly hurt and not contesting: pull back toward home
        if (hpFrac < 0.22 && near && nearD < 16 && !assignments.has(u.id)) {
          move = descendOrder(u, FIELD_HOME, spec) || move;
        }
      }
      if (move && o.canMove) { order.steer = move.steer; order.throttle = move.throttle; }

      // --- weapons ---
      if (target && spec.gun && spec.gun.mode === "direct") {
        const m = memory.get(target.id);
        // lead the target by shell flight time
        let ax = target.x, ay = target.y;
        if (m && spec.gun.shellSpeed) {
          const flight = dist(u.x, u.y, target.x, target.y) / spec.gun.shellSpeed;
          ax += m.vx * flight; ay += m.vy * flight;
        }
        order.aimAt = [Math.round(ax), Math.round(ay)];
        const aimed = Math.abs(angDiff(u.turret, angleTo(u.x, u.y, ax, ay))) <= (spec.gun.aimTolerance || 100);
        const ammoOk = u.ammo === -1 || u.ammo > 0;
        const iSeeIt = !target.seenBy || target.seenBy.includes(u.id);
        if (u.reload === 0 && aimed && targetD * FP <= spec.gun.maxRange && ammoOk && iSeeIt
            && !(u.kind === "mbt" && target.kind === "drone")
            && !laneBlocked(u, ax, ay, o.units)) {
          order.fire = true;
        }
      } else if (target && spec.gun && spec.gun.mode === "indirect") {
        if (u.reload === 0 && targetD * FP >= spec.gun.minRange && targetD * FP <= spec.gun.maxRange
            && (u.ammo === -1 || u.ammo > 0)) {
          const m = memory.get(target.id);
          let ax = target.x, ay = target.y;
          if (m) { const flight = 40 + targetD * 1; ax += m.vx * flight; ay += m.vy * flight; }
          order.fire = [Math.round(ax), Math.round(ay)];
        }
      }
      orders.push(order);
    }
    return { units: orders };
  },
};
