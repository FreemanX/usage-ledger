/**
 * pricing: optional price rules on top of pi's own per-call cost. Pure logic plus one file read.
 * The user-facing contract is docs/pricing.md; keep the two in step.
 *
 * Base price: pi's cost for each call (usage.cost: input, output, cacheRead, cacheWrite), which
 * pi computes from its model catalog and ~/.pi/agent/models.json (`cost`, `modelOverrides`).
 * Rules: <agentDir>/pricing.json, owned by this extension (pi never reads it):
 *
 *   { "combine": "first" | "multiply",                     optional, default "first"
 *     "providers": { "<pi provider name>": { "rules": [
 *       { "name": "off-peak",                              required, shown in reports
 *         "models": ["deepseek-*"],                         optional, default every model; * wildcard
 *         "timeZone": "America/Los_Angeles",                required with window or dates (IANA)
 *         "window": { "from": "21:00", "to": "06:00",      optional; to < from crosses midnight
 *                     "days": ["mon", "tue"] },             optional; the day the window STARTS
 *         "dates": { "from": "2026-12-01", "to": "2026-12-31" },   optional, inclusive
 *         "multiplier": 0.5 | { "input": 0.5, "output": 0.5, "cacheRead": 1, "cacheWrite": 1 },
 *         "rates": { "input": 1, "output": 2, "cacheRead": 0.1, "cacheWrite": 1.25 }   USD / 1M
 *       } ] } } }
 *
 * A rule has exactly one of `multiplier` or `rates`. Invalid rules are reported (problems) and
 * ignored; the valid rest still applies.
 */
import { readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const PARTS = ["input", "output", "cacheRead", "cacheWrite"];
const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const RULE_KEYS = ["name", "models", "timeZone", "window", "dates", "multiplier", "rates"];
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isNum = (v) => typeof v === "number" && Number.isFinite(v) && v >= 0;
const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

export function isValidDate(s) {
  if (typeof s !== "string" || !DATE.test(s)) return false;
  const [y, m, d] = s.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function expandTilde(p) {
  if (p === "~") return homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) return join(homedir(), p.slice(2));
  return p;
}

export function pricingPath(env = process.env) {
  const dir = env.PI_CODING_AGENT_DIR ? expandTilde(env.PI_CODING_AGENT_DIR) : join(homedir(), ".pi", "agent");
  return join(dir, "pricing.json");
}

function validZone(tz) {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** "*" is the only wildcard; case-insensitive, whole id. */
function globMatch(glob, id) {
  const re = new RegExp("^" + glob.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*") + "$", "i");
  return re.test(id);
}

function checkRule(rule, where) {
  const problems = [];
  const bad = (m) => problems.push(`${where}: ${m}`);
  if (!isObj(rule)) return [`${where}: a rule must be an object`];
  for (const k of Object.keys(rule)) if (!RULE_KEYS.includes(k)) bad(`unknown key "${k}" (keys: ${RULE_KEYS.join(", ")})`);
  if (typeof rule.name !== "string" || !rule.name.trim()) bad("`name` is required");
  if (rule.models !== undefined && (!Array.isArray(rule.models) || !rule.models.length || rule.models.some((m) => typeof m !== "string" || !m))) bad("`models` must be a non-empty list of model ids or globs");
  const timed = rule.window !== undefined || rule.dates !== undefined;
  if (rule.timeZone !== undefined && (typeof rule.timeZone !== "string" || !validZone(rule.timeZone))) bad(`\`timeZone\` "${rule.timeZone}" is not an IANA time zone (e.g. America/Los_Angeles)`);
  else if (timed && rule.timeZone === undefined) bad("`timeZone` is required with `window` or `dates` (the zone the provider states its hours in)");
  if (rule.window !== undefined) {
    const w = rule.window;
    if (!isObj(w)) bad("`window` must be { from, to, days? }");
    else {
      for (const k of Object.keys(w)) if (!["from", "to", "days"].includes(k)) bad(`window: unknown key "${k}"`);
      if (!HHMM.test(w.from ?? "") || !HHMM.test(w.to ?? "")) bad("window `from` and `to` must be HH:MM (24-hour)");
      else if (w.from === w.to) bad("window `from` equals `to` (for all day, leave `window` out)");
      if (w.days !== undefined && (!Array.isArray(w.days) || !w.days.length || w.days.some((d) => !DAYS.includes(String(d).toLowerCase())))) bad(`window \`days\` must list ${DAYS.join(", ")}`);
    }
  }
  if (rule.dates !== undefined) {
    const d = rule.dates;
    if (!isObj(d) || (d.from === undefined && d.to === undefined)) bad("`dates` must be { from?, to? } with at least one");
    else {
      for (const k of Object.keys(d)) if (!["from", "to"].includes(k)) bad(`dates: unknown key "${k}"`);
      for (const k of ["from", "to"]) if (d[k] !== undefined && !isValidDate(d[k])) bad(`dates \`${k}\` must be a valid YYYY-MM-DD`);
      if (isValidDate(d.from) && isValidDate(d.to) && d.from > d.to) bad("dates `from` is after `to`");
    }
  }
  const hasM = rule.multiplier !== undefined;
  const hasR = rule.rates !== undefined;
  if (hasM === hasR) bad("a rule needs exactly one of `multiplier` or `rates`");
  if (hasM) {
    const m = rule.multiplier;
    if (isObj(m)) {
      for (const k of Object.keys(m)) if (!PARTS.includes(k)) bad(`multiplier: unknown part "${k}" (${PARTS.join(", ")})`);
      if (!Object.keys(m).length || Object.values(m).some((v) => !isNum(v))) bad("multiplier parts must be numbers, 0 or more");
    } else if (!isNum(m)) bad("`multiplier` must be a number 0 or more, or { input?, output?, cacheRead?, cacheWrite? }");
  }
  if (hasR) {
    const r = rule.rates;
    if (!isObj(r) || PARTS.some((k) => !isNum(r[k]))) bad(`\`rates\` needs all of ${PARTS.join(", ")} (USD per 1M tokens, 0 or more)`);
    else for (const k of Object.keys(r)) if (!PARTS.includes(k)) bad(`rates: unknown part "${k}"`);
  }
  return problems;
}

/** Validate parsed pricing.json: { combine, providers: {name: [rule]}, problems }. Invalid rules are dropped. */
export function validatePricing(json) {
  const out = { combine: "first", providers: {}, problems: [] };
  if (!isObj(json)) return { ...out, problems: ["pricing.json must be a JSON object"] };
  for (const k of Object.keys(json)) if (!["combine", "providers", "$comment", "_comment"].includes(k)) out.problems.push(`unknown top-level key "${k}" (combine, providers)`);
  if (json.combine !== undefined) {
    if (json.combine === "first" || json.combine === "multiply") out.combine = json.combine;
    else out.problems.push(`combine must be "first" or "multiply", not ${JSON.stringify(json.combine)} (using "first")`);
  }
  if (json.providers === undefined) return out;
  if (!isObj(json.providers)) return { ...out, problems: [...out.problems, "`providers` must be an object of provider -> { rules: [...] }"] };
  for (const [provider, block] of Object.entries(json.providers)) {
    if (!isObj(block) || !Array.isArray(block.rules)) {
      out.problems.push(`providers.${provider}: must be { "rules": [...] }`);
      continue;
    }
    for (const k of Object.keys(block)) {
      if (k !== "rules") out.problems.push(`providers.${provider}: unknown key "${k}" (rules)`);
    }
    const key = provider.toLowerCase();
    if (Object.hasOwn(out.providers, key)) {
      out.problems.push(`providers.${provider}: duplicate provider "${key}" (case-insensitive): ignored`);
      continue;
    }
    const kept = [];
    block.rules.forEach((rule, i) => {
      const where = `providers.${provider}.rules[${i}]${isObj(rule) && typeof rule.name === "string" ? ` "${rule.name}"` : ""}`;
      const p = checkRule(rule, where);
      if (p.length) out.problems.push(...p, `${where}: ignored`);
      else kept.push(rule);
    });
    out.providers[key] = kept;
  }
  return out;
}

/**
 * Read and validate the rules file. Never throws: a missing file is "no rules" (exists false);
 * unreadable JSON is one problem. Cached by mtime+size, so an edit applies without a restart.
 */
const cache = new Map();
export function loadPricing(path = pricingPath()) {
  let st;
  try {
    st = statSync(path);
  } catch (err) {
    cache.delete(path);
    if (err && typeof err === "object" && err.code === "ENOENT") {
      return { path, exists: false, combine: "first", providers: {}, problems: [] };
    }
    return { path, exists: true, combine: "first", providers: {}, problems: [`cannot read ${path}: ${err instanceof Error ? err.message : err}`] };
  }
  const sig = `${st.mtimeMs}:${st.size}`;
  const hit = cache.get(path);
  if (hit && hit.sig === sig) return hit.value;
  let value;
  try {
    value = { path, exists: true, ...validatePricing(JSON.parse(readFileSync(path, "utf8"))) };
  } catch (err) {
    value = { path, exists: true, combine: "first", providers: {}, problems: [`cannot read ${path}: ${err instanceof Error ? err.message : err}`] };
  }
  cache.set(path, { sig, value });
  return value;
}

/** Wall-clock parts of `ms` in `timeZone`: { date "YYYY-MM-DD", day "mon", minutes since 00:00 }. */
export function zonedParts(ms, timeZone) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", weekday: "short",
  }).formatToParts(new Date(ms));
  const p = (t) => parts.find((x) => x.type === t)?.value ?? "";
  return { date: `${p("year")}-${p("month")}-${p("day")}`, day: p("weekday").toLowerCase().slice(0, 3), minutes: Number(p("hour")) * 60 + Number(p("minute")) };
}

const toMin = (hhmm) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
const prevDay = (d) => DAYS[(DAYS.indexOf(d) + 6) % 7];

/** Does a (valid) rule apply to this call? `when` is the call's time in ms. */
export function ruleApplies(rule, model, when) {
  if (rule.models && !rule.models.some((g) => globMatch(g, model))) return false;
  if (!rule.window && !rule.dates) return true;
  if (!Number.isFinite(when)) return false;
  const z = zonedParts(when, rule.timeZone);
  if (rule.dates) {
    if (rule.dates.from && z.date < rule.dates.from) return false;
    if (rule.dates.to && z.date > rule.dates.to) return false;
  }
  if (rule.window) {
    const from = toMin(rule.window.from), to = toMin(rule.window.to);
    let startDay;
    if (from < to) {
      if (z.minutes < from || z.minutes >= to) return false;
      startDay = z.day;
    } else if (z.minutes >= from) startDay = z.day; // the window started today
    else if (z.minutes < to) startDay = prevDay(z.day); // it started yesterday, crossing midnight
    else return false;
    if (rule.window.days && !rule.window.days.map((d) => String(d).toLowerCase()).includes(startDay)) return false;
  }
  return true;
}

function multiplierFor(rule, part) {
  const m = rule.multiplier;
  return typeof m === "number" ? m : m[part] ?? 1;
}

/**
 * Price one call. usage: pi's usage (tokens + cost). Returns
 *   { list: {input, output, cacheRead, cacheWrite, total}, cost: total after rules, rules: [names] }
 * combine "first": the first matching rule applies. "multiply": the first matching `rates`
 * rule (if any) sets the base, then every matching `multiplier` rule multiplies it.
 * A total without a per-part split (usage.cost.totalFromProvider, e.g. OpenRouter, or a usage that
 * carries only cost.total): only a plain-number multiplier applies to it; `rates` and per-part
 * multipliers are skipped.
 */
export function priceCall(pricing, { provider, model, when, usage }) {
  const c = usage?.cost ?? {};
  const list = Object.fromEntries(PARTS.map((k) => [k, num(c[k])]));
  list.total = num(c.total) || PARTS.reduce((s, k) => s + list[k], 0);
  const providerKey = String(provider ?? "").toLowerCase();
  const providerRules = pricing?.providers && Object.hasOwn(pricing.providers, providerKey) ? pricing.providers[providerKey] : [];
  const rules = providerRules.filter((r) => ruleApplies(r, String(model ?? ""), when));
  const chosen = pricing?.combine === "multiply" ? rules : rules.slice(0, 1);
  if (!chosen.length) return { list, cost: list.total, rules: [] };

  // No per-part split to adjust: a provider-reported total (OpenRouter), or a usage that carries
  // only a total. Then only a plain-number multiplier can apply, to the total.
  const split = PARTS.reduce((t, k) => t + list[k], 0);
  if (c.totalFromProvider === true || (split === 0 && list.total > 0)) {
    const plain = chosen.filter((r) => typeof r.multiplier === "number");
    return { list, cost: plain.reduce((t, r) => t * r.multiplier, list.total), rules: plain.map((r) => r.name) };
  }
  const rateRule = chosen.find((r) => r.rates);
  const used = [];
  let parts = { ...list };
  if (rateRule) {
    const r = rateRule.rates;
    const long = num(usage.cacheWrite1h);
    const short = Math.max(0, num(usage.cacheWrite) - long);
    // pi's own formula, with the rule's rates: a 1-hour cache write costs twice the input rate.
    parts = { input: (r.input * num(usage.input)) / 1e6, output: (r.output * num(usage.output)) / 1e6, cacheRead: (r.cacheRead * num(usage.cacheRead)) / 1e6, cacheWrite: (r.cacheWrite * short + r.input * 2 * long) / 1e6 };
    used.push(rateRule.name);
  }
  for (const rule of chosen) {
    if (rule.multiplier === undefined) continue; // a rates rule (multiplier 0 is valid: free)
    for (const k of PARTS) parts[k] *= multiplierFor(rule, k);
    used.push(rule.name);
  }
  return { list, cost: PARTS.reduce((s, k) => s + parts[k], 0), rules: used };
}

/** Human-readable rule summaries for a report: [{provider, name, models, when, effect, activeNow}]. */
export function describeRules(pricing, now = Date.now()) {
  const out = [];
  for (const [provider, rules] of Object.entries(pricing?.providers ?? {})) {
    for (const r of rules) {
      const models = r.models ? r.models.join(", ") : "all models";
      const when = [
        r.dates ? `dates ${r.dates.from ?? "…"} to ${r.dates.to ?? "…"}` : "",
        r.window ? `${r.window.from}-${r.window.to}${r.window.days ? " on " + r.window.days.join(",") : ""}` : "",
      ].filter(Boolean).join(", ");
      const effect = r.rates
        ? `rates ${PARTS.map((k) => `${k} $${r.rates[k]}`).join(", ")} per 1M`
        : typeof r.multiplier === "number" ? `x${r.multiplier}` : PARTS.filter((k) => r.multiplier[k] !== undefined).map((k) => `${k} x${r.multiplier[k]}`).join(", ");
      const timed = r.window || r.dates;
      out.push({ provider, name: r.name, models, when: timed ? `${when} (${r.timeZone})` : "always", effect, activeNow: timed ? ruleAppliesAt(r, now) : true });
    }
  }
  return out;
}
// Time-only check for "active now" (ignores the model filter).
const ruleAppliesAt = (r, now) => ruleApplies({ ...r, models: undefined }, "", now);

// Standalone CLI: node pricing.mjs check [path]
// Inside pi, argv[1] is a virtual path (e.g. /$bunfs/root/pi) that realpath cannot resolve:
// fall back to the raw path instead of throwing while the module loads.
const realOrSelf = (p) => {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
};
const isMain = !!process.argv[1] && realOrSelf(process.argv[1]) === realOrSelf(fileURLToPath(import.meta.url));
if (isMain) {
  const [cmd, path] = process.argv.slice(2);
  if (cmd !== "check") {
    console.error("usage: node pricing.mjs check [pricing.json]");
    process.exit(2);
  }
  const p = loadPricing(path || pricingPath());
  if (!p.exists) console.log(`${p.path}: no file (pi's own prices apply unchanged)`);
  else {
    console.log(`${p.path}: combine "${p.combine}"`);
    for (const r of describeRules(p)) console.log(`  ${r.provider} / ${r.name}: ${r.models}; ${r.when}; ${r.effect}${r.activeNow ? " (active now)" : ""}`);
  }
  for (const msg of p.problems) console.log(`PROBLEM ${msg}`);
  process.exit(p.problems.length ? 1 : 0);
}
