// Local A/B harness: play controller file A vs controller file B (or house:style) on s3 rules.
import { runMatch, makeHouseBot, RULES_S3 } from "./arena-sim.mjs";
import { readFileSync } from "node:fs";

function loadController(path) {
  const src = readFileSync(path, "utf8");
  const sandbox = {};
  const fn = new Function("globalThis", src + "\nreturn globalThis.controller;");
  return fn(sandbox);
}

const [aPath, bPath, seedsArg] = process.argv.slice(2);
const seeds = parseInt(seedsArg || "20", 10);
let W = 0, L = 0, D = 0;
for (let i = 0; i < seeds; i++) {
  const seed = (1234567 + i * 2654435761) >>> 0;
  for (const swap of [false, true]) {
    const a = loadController(aPath);
    const b = bPath.startsWith("house:")
      ? makeHouseBot({ style: bPath.slice(6), seed: 7 })
      : loadController(bPath);
    const [c0, c1] = swap ? [b, a] : [a, b];
    const { final } = runMatch(seed, c0, c1, { rules: RULES_S3 });
    const mySide = swap ? 1 : 0;
    if (final.winner === null || final.winner === undefined) D++;
    else if (final.winner === mySide) W++;
    else L++;
  }
}
console.log(`${aPath} vs ${bPath}: W-L-D ${W}-${L}-${D}  win ${(100 * W / (W + L + D)).toFixed(1)}% of ${W + L + D}`);
