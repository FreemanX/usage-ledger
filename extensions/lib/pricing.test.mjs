// pricing.mjs: price rules (pricing.json) on top of pi's per-call cost.
// Each case names the careless change it catches. Run: node pricing.test.mjs
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadPricing, priceCall, pricingPath, ruleApplies, validatePricing, zonedParts, describeRules } from "./pricing.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
let passed = 0;
const failures = [];
const eq = (name, got, want) => {
  if (JSON.stringify(got) === JSON.stringify(want)) passed += 1;
  else failures.push(`${name}\n     -> got ${JSON.stringify(got)}\n     want ${JSON.stringify(want)}`);
};
const near = (name, got, want) => eq(name, Math.round(got * 1e9) / 1e9, Math.round(want * 1e9) / 1e9);
const at = (iso) => Date.parse(iso);
// pi's usage for one call: 1M input, 1M output, 1M cache read, 1M cache write (0.5M of it 1h), at
// list rates 3 / 15 / 0.3 / 3.75 (pi already priced it: cost parts are pi's numbers).
const usage = {
  input: 1e6, output: 1e6, cacheRead: 1e6, cacheWrite: 1e6, cacheWrite1h: 5e5,
  cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 1.875 + 3, total: 3 + 15 + 0.3 + 4.875 },
};
const rule = (r) => ({ name: "r", ...r });
const P = (rules, combine = "first", provider = "acme") => validatePricing({ combine, providers: { [provider]: { rules } } });

// --- validation: invalid rules are reported and ignored, the rest applies ---
{
  const v = validatePricing({ providers: { acme: { rules: [
    rule({ multiplier: 0.5 }),
    { multiplier: 0.5 },
    rule({ multiplier: 0.5, rates: { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 } }),
    rule({ window: { from: "21:00", to: "06:00" }, multiplier: 0.5 }),
    rule({ timeZone: "Mars/Olympus", window: { from: "21:00", to: "06:00" }, multiplier: 0.5 }),
    rule({ timeZone: "UTC", window: { from: "9:00", to: "17:00" }, multiplier: 0.5 }),
    rule({ timeZone: "UTC", window: { from: "09:00", to: "09:00" }, multiplier: 0.5 }),
    rule({ multipler: 0.5 }),
    rule({ rates: { input: 1, output: 1 } }),
    rule({ multiplier: { input: 0.5, outptu: 0.5 } }),
    rule({ timeZone: "UTC", dates: { from: "2026-12-31", to: "2026-12-01" }, multiplier: 1 }),
    rule({ timeZone: "UTC", dates: { from: "2026-02-31" }, multiplier: 1 }),
  ] } } });
  eq("only the valid rule is kept", v.providers.acme.length, 1);
  const has = (s) => v.problems.some((p) => p.includes(s));
  // Catches: silently dropping a typo'd rule (the user believes the discount applies).
  eq("each problem is reported", [has("`name` is required"), has("exactly one of"), has("`timeZone` is required"), has("not an IANA time zone"), has("must be HH:MM"), has("`from` equals `to`"), has('unknown key "multipler"'), has("needs all of"), has('unknown part "outptu"'), has("`from` is after `to`"), has("valid YYYY-MM-DD")], Array(11).fill(true));
  eq("a bad combine is reported and falls back to first", [validatePricing({ combine: "sum" }).combine, validatePricing({ combine: "sum" }).problems.length], ["first", 1]);
  // Catches: misplaced keys inside a provider block (e.g. combine) or duplicate providers by case.
  const extraKey = validatePricing({ providers: { acme: { combine: "multiply", rules: [rule({ multiplier: 0.5 })] } } });
  eq("unknown key inside provider block is reported", extraKey.problems.some((p) => p.includes('unknown key "combine"')), true);
  const dupProvider = validatePricing({ providers: { Acme: { rules: [rule({ name: "first", multiplier: 0.5 })] }, acme: { rules: [rule({ name: "second", multiplier: 0.8 })] } } });
  eq("case-insensitive duplicate provider is reported and ignored", [dupProvider.providers.acme.map((r) => r.name), dupProvider.problems.some((p) => p.includes("duplicate provider"))], [["first"], true]);
  eq("leap day accepted, non-leap Feb 29 rejected", [
    validatePricing({ providers: { acme: { rules: [rule({ timeZone: "UTC", dates: { from: "2028-02-29" }, multiplier: 0.5 })] } } }).problems.length,
    validatePricing({ providers: { acme: { rules: [rule({ timeZone: "UTC", dates: { from: "2026-02-29" }, multiplier: 0.5 })] } } }).problems.length > 0,
  ], [0, true]);
  // Catches: PI_CODING_AGENT_DIR with leading ~ not expanding like Pi's getAgentDir().
  eq("pricingPath expands leading tilde", [pricingPath({ PI_CODING_AGENT_DIR: "~/.pi-custom" }), pricingPath({ PI_CODING_AGENT_DIR: "~" })], [join(homedir(), ".pi-custom", "pricing.json"), join(homedir(), "pricing.json")]);
}

// --- time zones: the rule's zone, never the machine's ---
{
  // Australia user, US provider whose off-peak is 21:00-06:00 Los Angeles time.
  const offPeak = P([rule({ timeZone: "America/Los_Angeles", window: { from: "21:00", to: "06:00" }, multiplier: 0.5 })]);
  const r = offPeak.providers.acme[0];
  eq("06:00Z is 22:00 in LA (PST): in the window", ruleApplies(r, "m", at("2026-11-12T06:00:00Z")), true);
  eq("20:00Z is 12:00 in LA: outside", ruleApplies(r, "m", at("2026-11-12T20:00:00Z")), false);
  // Catches: evaluating in the machine's zone (TZ=Australia/Sydney here) instead of the rule's.
  const child = spawnSync(process.execPath, ["--input-type=module", "-e",
    `import { validatePricing, ruleApplies } from ${JSON.stringify(join(HERE, "pricing.mjs"))};
     const v = validatePricing({ providers: { acme: { rules: [{ name: "r", timeZone: "America/Los_Angeles", window: { from: "21:00", to: "06:00" }, multiplier: 0.5 }] } } });
     console.log(ruleApplies(v.providers.acme[0], "m", Date.parse("2026-11-12T06:00:00Z")));`],
    { env: { ...process.env, TZ: "Australia/Sydney" }, encoding: "utf8" });
  eq("same answer with the machine in Sydney", child.stdout.trim(), "true");
  // DST: LA springs forward on 2026-03-08; 10:30Z is 03:30 PDT (in), 14:30Z is 07:30 PDT (out).
  eq("DST day: 03:30 PDT in, 07:30 PDT out", [ruleApplies(r, "m", at("2026-03-08T10:30:00Z")), ruleApplies(r, "m", at("2026-03-08T14:30:00Z"))], [true, false]);
  eq("zonedParts", zonedParts(at("2026-11-12T06:00:00Z"), "America/Los_Angeles"), { date: "2026-11-11", day: "wed", minutes: 22 * 60 });
}

// --- windows across midnight and their days: the day the window STARTS ---
{
  const mon = P([rule({ timeZone: "UTC", window: { from: "21:00", to: "06:00", days: ["mon"] }, multiplier: 0.5 })]).providers.acme[0];
  // 2026-11-16 is a Monday.
  eq("Mon 22:00: in (started Mon)", ruleApplies(mon, "m", at("2026-11-16T22:00:00Z")), true);
  eq("Tue 02:00: in (started Mon)", ruleApplies(mon, "m", at("2026-11-17T02:00:00Z")), true);
  // Catches: checking the call's own day for the after-midnight part.
  eq("Mon 02:00: out (that window started Sun)", ruleApplies(mon, "m", at("2026-11-16T02:00:00Z")), false);
  eq("boundaries: from is in, to is out", [ruleApplies(mon, "m", at("2026-11-16T21:00:00Z")), ruleApplies(mon, "m", at("2026-11-17T06:00:00Z"))], [true, false]);
  const day = P([rule({ timeZone: "UTC", window: { from: "09:00", to: "17:00" }, multiplier: 0.5 })]).providers.acme[0];
  eq("same-day window", [ruleApplies(day, "m", at("2026-11-16T12:00:00Z")), ruleApplies(day, "m", at("2026-11-16T18:00:00Z"))], [true, false]);
  const promo = P([rule({ timeZone: "Australia/Sydney", dates: { from: "2026-12-01", to: "2026-12-31" }, multiplier: 0.5 })]).providers.acme[0];
  // 2026-11-30T14:00Z is 2026-12-01 01:00 in Sydney (AEDT): inside, although it is still Nov 30 in UTC.
  eq("dates: inclusive, in the rule's zone", [ruleApplies(promo, "m", at("2026-11-30T14:00:00Z")), ruleApplies(promo, "m", at("2026-12-31T12:00:00Z")), ruleApplies(promo, "m", at("2026-12-31T14:00:00Z"))], [true, true, false]);
}

// --- models and providers ---
{
  const p = P([rule({ models: ["deepseek-*"], multiplier: 0.5 })], "first", "DeepSeek");
  eq("model glob, case-insensitive", [ruleApplies(p.providers.deepseek[0], "DeepSeek-Chat", 0), ruleApplies(p.providers.deepseek[0], "other-chat", 0)], [true, false]);
  eq("provider name is case-insensitive", priceCall(p, { provider: "deepseek", model: "deepseek-chat", when: 0, usage }).rules, ["r"]);
  eq("another provider is not touched", priceCall(p, { provider: "acme", model: "deepseek-chat", when: 0, usage }).rules, []);
}

// --- priceCall ---
{
  const none = priceCall(validatePricing({}), { provider: "acme", model: "m", when: 0, usage });
  eq("no rules: pi's list cost", [none.cost, none.list.total, none.rules], [usage.cost.total, usage.cost.total, []]);
  near("plain multiplier scales every part", priceCall(P([rule({ multiplier: 0.5 })]), { provider: "acme", model: "m", when: 0, usage }).cost, usage.cost.total / 2);
  near("per-part multiplier; unnamed parts stay", priceCall(P([rule({ multiplier: { output: 0.4 } })]), { provider: "acme", model: "m", when: 0, usage }).cost, usage.cost.total - 15 + 6);
  // Catches: skipping a 0 multiplier because 0 is falsy.
  eq("multiplier 0 is free, not ignored", priceCall(P([rule({ multiplier: 0 })]), { provider: "acme", model: "m", when: 0, usage }).cost, 0);
  // rates: pi's formula with the rule's rates (1h cache write at 2x the input rate).
  near("rates replace pi's prices", priceCall(P([rule({ rates: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1.25 } })]), { provider: "acme", model: "m", when: 0, usage }).cost, 1 + 2 + 0.1 + (1.25 * 0.5 + 1 * 2 * 0.5));
  const two = [rule({ name: "plan", multiplier: 0.8 }), rule({ name: "off-peak", multiplier: 0.5 })];
  // Catches: combining when the user asked for first-match (or not combining when they asked).
  eq("first: only the first match", priceCall(P(two, "first"), { provider: "acme", model: "m", when: 0, usage }).rules, ["plan"]);
  near("multiply: 0.8 x 0.5", priceCall(P(two, "multiply"), { provider: "acme", model: "m", when: 0, usage }).cost, usage.cost.total * 0.4);
  const mix = [rule({ name: "half", multiplier: 0.5 }), rule({ name: "promo", rates: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1.25 } })];
  const m = priceCall(P(mix, "multiply"), { provider: "acme", model: "m", when: 0, usage });
  near("multiply: rates set the base, multipliers apply on top", m.cost, (1 + 2 + 0.1 + 1.625) * 0.5);
  eq("multiply: rules named in order applied", m.rules, ["promo", "half"]);
  const reported = { ...usage, cost: { total: 10, totalFromProvider: true } };
  // Catches: multiplying parts that are all 0 when only a total is known (the call became free).
  eq("total without parts: a plain multiplier scales the total", priceCall(P([rule({ multiplier: 0.5 })]), { provider: "acme", model: "m", when: 0, usage: { input: 1, cost: { total: 2 } } }).cost, 1);
  eq("provider-reported total: plain multiplier only", [priceCall(P([rule({ multiplier: 0.5 })]), { provider: "acme", model: "m", when: 0, usage: reported }).cost, priceCall(P([rule({ multiplier: { output: 0.5 } })]), { provider: "acme", model: "m", when: 0, usage: reported }).cost], [5, 10]);
  // Catches: crashing on NaN timestamps or prototype provider names, or negative cacheWrite when cacheWrite1h > cacheWrite.
  const timed = P([rule({ timeZone: "UTC", window: { from: "21:00", to: "06:00" }, multiplier: 0.5 })]).providers.acme[0];
  eq("NaN timestamp does not throw in ruleApplies", ruleApplies(timed, "m", Number.NaN), false);
  eq("prototype provider name is safe", priceCall(validatePricing({}), { provider: "constructor", model: "m", when: 0, usage }).rules, []);
  near("rates clamp cacheWrite1h > cacheWrite", priceCall(P([rule({ rates: { input: 1, output: 0, cacheRead: 0, cacheWrite: 10 } })]), { provider: "acme", model: "m", when: 0, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 5e5, cacheWrite1h: 1e6, cost: { total: 0 } } }).cost, 2);
}

// --- the file: missing, broken, edited (cache), and the check CLI ---
{
  const dir = mkdtempSync(join(tmpdir(), "pricing-"));
  try {
    const f = join(dir, "pricing.json");
    eq("missing file: no rules, no problems", [loadPricing(f).exists, loadPricing(f).problems], [false, []]);
    writeFileSync(f, "{ not json");
    eq("unreadable file: one problem", loadPricing(f).problems.length, 1);
    writeFileSync(f, JSON.stringify({ providers: { acme: { rules: [rule({ multiplier: 0.5 })] } } }));
    // Catches: a stale cache after the user edits the file.
    eq("an edit applies without a restart", loadPricing(f).providers.acme.length, 1);
    eq("describeRules: always-on rule", describeRules(loadPricing(f)).map((r) => [r.provider, r.name, r.when, r.effect, r.activeNow]), [["acme", "r", "always", "x0.5", true]]);
    const ok = spawnSync(process.execPath, [join(HERE, "pricing.mjs"), "check", f], { encoding: "utf8" });
    writeFileSync(f, JSON.stringify({ providers: { acme: { rules: [{ multiplier: 2 }] } } }));
    const bad = spawnSync(process.execPath, [join(HERE, "pricing.mjs"), "check", f], { encoding: "utf8" });
    eq("check CLI: 0 when valid, 1 with problems", [ok.status, bad.status, bad.stdout.includes("PROBLEM")], [0, 1, true]);
    rmSync(f);
    eq("deleted file invalidates cache", [loadPricing(f).exists, loadPricing(f).problems], [false, []]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Catches: a CLI main check that throws while the module loads inside pi, where argv[1] is a
// virtual path (/$bunfs/root/pi): the whole extension went inert.
{
  const r = spawnSync(process.execPath, ["--input-type=module", "-e",
    `process.argv[1] = "/$bunfs/root/pi"; const m = await import(${JSON.stringify(join(HERE, "pricing.mjs"))}); console.log(typeof m.priceCall);`], { encoding: "utf8" });
  eq("loads when argv[1] is a virtual path", [r.status, r.stdout.trim()], [0, "function"]);
}

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) {
  console.log("\nFAILURES:\n  " + failures.join("\n  "));
  process.exit(1);
}
