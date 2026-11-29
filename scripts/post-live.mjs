#!/usr/bin/env node
/*
 * Post pairings and standings to an event's live page.
 *
 *   npm run post fall-championship-2026            validate, build, deploy
 *   npm run post fall-championship-2026 -- --dry   validate and build only
 *
 * Reads site/public/live/<slug>.json, checks it, stamps "updated", rebuilds
 * the site (about 2 s) and deploys with wrangler. Open pages pick it up
 * within 30 seconds on their own.
 *
 * File shape (every field except rounds/standings is optional):
 * {
 *   "notice": "Round 2 starts at 11:45 AM",
 *   "rounds": [
 *     { "part": "swiss", "round": 1, "section": "U800",
 *       "games": [ { "board": 1, "white": "Dean Chen", "black": "Evelyn Lu", "result": "1-0" } ],
 *       "byes": ["Chelsea Pan"] }
 *   ],
 *   "standings": [
 *     { "part": "swiss", "afterRound": 1, "section": "U800", "final": false,
 *       "rows": [ { "place": 1, "name": "Dean Chen", "score": 1, "tiebreaks": "2.5 / 3" } ] }
 *   ]
 * }
 * "part" is a part key from site/src/data/live-events.json (swiss, blitz, festival).
 * Results: 1-0, 0-1, 1/2-1/2 (or ½-½), 1F-0F, 0F-1F, or "" while the game is on.
 * Ratings are filled in from the entry list automatically.
 */
import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const [slug, ...flags] = process.argv.slice(2);
const dry = flags.includes("--dry");

const events = JSON.parse(fs.readFileSync(path.join(root, "site/src/data/live-events.json"), "utf8")).events;
const event = events.find((e) => e.slug === slug);
if (!event) {
  console.error(`Usage: npm run post <slug>\nKnown events: ${events.map((e) => e.slug).join(", ")}`);
  process.exit(1);
}

const file = path.join(root, "site/public/live", `${slug}.json`);
if (!fs.existsSync(file)) {
  console.error(`Nothing to post: ${path.relative(root, file)} does not exist.`);
  process.exit(1);
}

const data = JSON.parse(fs.readFileSync(file, "utf8"));
const parts = new Set(event.parts.map((p) => p.key));
const errors = [];
const RESULT = /^(|1-0|0-1|1\/2-1\/2|½-½|1F-0F|0F-1F|0F-0F|1X-0F|0F-1X)$/i;
const str = (v) => typeof v === "string" && v.trim().length > 0 && v.length <= 80;

(data.rounds ?? []).forEach((r, i) => {
  const at = `rounds[${i}]`;
  if (!parts.has(r.part)) errors.push(`${at}.part "${r.part}" is not one of ${[...parts].join(", ")}`);
  if (!Number.isInteger(r.round) || r.round < 1) errors.push(`${at}.round must be a whole number from 1`);
  if (!Array.isArray(r.games)) errors.push(`${at}.games must be a list`);
  (r.games ?? []).forEach((g, j) => {
    if (!str(g.white) || !str(g.black)) errors.push(`${at}.games[${j}] needs white and black names`);
    if (g.board === undefined || g.board === "") errors.push(`${at}.games[${j}] needs a board`);
    if (g.result !== undefined && !RESULT.test(String(g.result).trim())) errors.push(`${at}.games[${j}].result "${g.result}" is not a result`);
  });
  (r.byes ?? []).forEach((b, j) => { if (!str(b)) errors.push(`${at}.byes[${j}] must be a name`); });
});
(data.standings ?? []).forEach((s, i) => {
  const at = `standings[${i}]`;
  if (!parts.has(s.part)) errors.push(`${at}.part "${s.part}" is not one of ${[...parts].join(", ")}`);
  if (!Number.isInteger(s.afterRound) || s.afterRound < 0) errors.push(`${at}.afterRound must be a whole number`);
  (s.rows ?? []).forEach((r, j) => {
    if (!str(r.name)) errors.push(`${at}.rows[${j}] needs a name`);
    if (r.score === undefined || Number.isNaN(Number(r.score))) errors.push(`${at}.rows[${j}].score must be a number`);
  });
});

if (errors.length) {
  console.error(`Not posted. Fix these in ${path.relative(root, file)}:\n  - ${errors.join("\n  - ")}`);
  process.exit(1);
}

data.updated = new Date().toISOString();
fs.writeFileSync(file, JSON.stringify(data, null, 2) + "\n");

const games = (data.rounds ?? []).reduce((n, r) => n + (r.games?.length ?? 0), 0);
console.log(`OK: ${data.rounds?.length ?? 0} round/section blocks, ${games} games, ${data.standings?.length ?? 0} standings tables.`);

execSync("npm --prefix site run build", { cwd: root, stdio: "inherit" });
if (dry) {
  console.log("\nDry run: built but not deployed.");
} else {
  execSync("npx wrangler deploy", { cwd: root, stdio: "inherit" });
  console.log(`\nLive: https://lightningsquarechess.org/events/${slug}#pairings`);
}
