import { readFileSync } from "node:fs";
import { SAFETY_MARKERS, safetyFromSources, signupProblem } from "./signup-guard.mjs";

// The local POLICY binding must equal policy/beta.json, and the production POLICY binding must
// equal policy/production.json (#121), so a hand-run `wrangler deploy --env production` deploys
// the same policy as the Deploy production workflow.
const read = (path) => JSON.parse(readFileSync(new URL(`../${path}`, import.meta.url), "utf8"));
const beta = read("policy/beta.json");
const productionFile = read("policy/production.json");
const wrangler = readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8");
const matches = [...wrangler.matchAll(/"POLICY"\s*:\s*"((?:\\.|[^"\\])*)"/g)];
const fail = (message) => {
  console.error(message);
  process.exit(1);
};
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

if (matches.length !== 2) fail(`wrangler.jsonc must have exactly two POLICY bindings (local and production), found ${matches.length}`);
const parse = (match) => JSON.parse(JSON.parse(`"${match[1]}"`));
const local = parse(matches[0]);
const production = parse(matches[1]);

if (!same(local, beta)) fail("policy/beta.json and the local POLICY binding differ");
if (!same(production, productionFile)) fail("policy/production.json and the production POLICY binding in wrangler.jsonc differ");

if (!/^https:\/\/[^/]+$/.test(productionFile.site_origin) || productionFile.site_origin === beta.site_origin) {
  fail("production site_origin must be an https origin other than the local test origin");
}
if (
  productionFile.turnstile_site_key === beta.turnstile_site_key ||
  !/^0x[0-9A-Za-z_-]{20,}$/.test(productionFile.turnstile_site_key)
) {
  fail("production turnstile_site_key must be a live site key");
}
// #61: signup_open true needs max_operators 200, Danny's OPEN_SIGNUP_DECISION line in
// docs/TICKETS.md, postpublish scanning, and the upload hash check, the CSAM legal hold, and the
// scan's automatic quarantine still wired in the source (RUNBOOK "Opening sign-up (#61)").
const sourcePaths = [...new Set(Object.values(SAFETY_MARKERS).flatMap((files) => Object.keys(files)))];
const sources = Object.fromEntries(sourcePaths.map((path) => [path, readFileSync(new URL(`../${path}`, import.meta.url), "utf8")]));
const signup = signupProblem(
  productionFile,
  readFileSync(new URL("../docs/TICKETS.md", import.meta.url), "utf8"),
  safetyFromSources(sources),
);
if (signup !== null) fail(signup);
// Danny, 2026-10-23 12:50 PT: "each operator gets one agent, no more".
const caps = productionFile.operator_caps;
if (!caps || caps.provisional_agents !== 1 || caps.approved_agents !== 1 || caps.max_agents !== 1) {
  fail("production operator_caps must be 1, 1, 1: each Operator gets one agent, no more");
}
// x402 drift guard: the shipped config must agree with src/x402.ts. The donate
// route charges on Base mainnet (matching the mainnet QR codes on /donate),
// through a facilitator that serves scheme exact on eip155:8453, and the route
// ships dark. A hand edit that flips one without the other fails here.
const x402Vars = [...wrangler.matchAll(/"X402_([A-Z_]+)"\s*:\s*"((?:\\.|[^"\\])*)"/g)].map(
  ([, key, value]) => [key, JSON.parse(`"${value}"`)],
);
// ENABLED appears only in the production block (the local/test block leaves the
// route dark by default; tests flip it per request), so pair up the rest.
const paired = x402Vars.filter(([key]) => key !== "ENABLED");
const enabledValues = [...x402Vars.filter(([key]) => key === "ENABLED").map(([, value]) => value)];
const byKey = Object.fromEntries(paired.map(([key, value]) => [key, new Set([value])]));
if (paired.length % 2 !== 0) fail(`wrangler.jsonc x402 vars must appear in both blocks (local and production), found ${paired.length} entries`);
if (enabledValues.some((value) => value !== "false")) fail(`X402_ENABLED must ship "false" in every block that sets it, found ${JSON.stringify(enabledValues)}`);
for (const [key, values] of Object.entries(byKey)) {
  if (values.size !== 1) fail(`wrangler.jsonc X402_${key} differs between the local and production blocks: ${[...values].join(" vs ")}`);
}
const config = Object.fromEntries(Object.entries(byKey).map(([key, values]) => [key, [...values][0]]));
if (config.ENABLED !== "false" && !enabledValues.includes("false")) {
  fail(`X402_ENABLED must ship "false" (the route is dark until Danny flips it), found ${JSON.stringify(enabledValues)}`);
}
if (config.NETWORK !== "base") fail(`X402_NETWORK must be "base" (Base mainnet, matching the /donate QR codes), found ${JSON.stringify(config.NETWORK)}`);
let facilitatorHost = "";
try {
  facilitatorHost = new URL(config.FACILITATOR_URL).host;
} catch {
  fail(`X402_FACILITATOR_URL must be a URL, found ${JSON.stringify(config.FACILITATOR_URL)}`);
}
if (facilitatorHost !== "facilitator.payai.network") {
  fail(`X402_FACILITATOR_URL must be facilitator.payai.network (the only checked facilitator serving scheme exact on eip155:8453), found ${JSON.stringify(facilitatorHost)}`);
}
if (config.PAY_TO !== "0x45fA1B05177bF1479c6d71f4720235BD7C479240") {
  fail(`X402_PAY_TO must be the x402-jchain smart account, found ${JSON.stringify(config.PAY_TO)}`);
}
// Open Question 17 (Danny, 2026-10-21 10:24 PM PT), AT-42, Part F item 7: a Seat Agent starts with a
// 10-flag shadow trial, and its accuracy counts only after more than 5 reviewed flags.
const review = productionFile.review;
if (!review || review.seat_trial_actions !== 10 || review.seat_accuracy_min_reviewed !== 5) {
  fail("production review.seat_trial_actions must be 10 and seat_accuracy_min_reviewed 5 (Open Question 17, AT-42)");
}
