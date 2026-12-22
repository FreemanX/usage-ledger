/**
 * Tests for the pi-usage-ledger core. Run: node pi-usage-ledger.test.mjs
 * Cases: L, Z (time zones), A, F, M, R, C (cost and pricing rules), K (recompute), U, T, P, W, X (pi only).
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { localDay, localTimeZone, recordFromMessage, recordFromSummaryEntry, summarize, renderDaily, renderPricing, renderModelPrices, sessionUsage, renderSessionUsage, repriceText, ledgerFileName, mergeLedgerFiles, sourcesReport, usageStatusLine, parseUsageArgs, distinctSessions } from "./pi-usage-ledger.mjs";
import { validatePricing, describeRules, loadPricing } from "./pricing.mjs";
import { recomputeLedger } from "./ledger-recompute.mjs";
import { appendFileSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
const HERE = dirname(fileURLToPath(import.meta.url));
const LA = "America/Los_Angeles", SYD = "Australia/Sydney";

let pass = 0, fail = 0;
const failures = [];
const eq = (label, got, want) => {
  if (JSON.stringify(got) === JSON.stringify(want)) pass++;
  else { fail++; failures.push(`  ${label}\n     -> got ${JSON.stringify(got)}\n     want ${JSON.stringify(want)}`); }
};

const meta = { sessionId: "s1", sessionName: "demo", host: "laptop.local", cwd: "/w", agent: "pi" };
const usage = { input: 10, output: 20, cacheRead: 300, cacheWrite: 40, cacheWrite1h: 5, reasoning: 7, cost: { total: 0 } };
const at = Date.parse("2026-09-24T18:00:00Z");

// L1 assistant response -> one record, errored included
{
  const r = recordFromMessage({ role: "assistant", provider: "anthropic", model: "claude-opus-5-5", stopReason: "error", usage }, meta, at, LA);
  eq("L1 record fields", r, { ts: "2026-09-24T18:00:00.000Z", day: "2026-09-24", tz: LA, kind: "assistant", provider: "anthropic", model: "claude-opus-5-5",
    input: 10, output: 20, cacheRead: 300, cacheWrite: 40, cacheWrite1h: 5, reasoning: 7, listCost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, cost: 0, pricedBy: [], stopReason: "error", sessionId: "s1", sessionName: "demo", host: "laptop.local", cwd: "/w", agent: "pi" });
}
// L2 no usage / zero usage / not an assistant -> null
eq("L2 no usage", recordFromMessage({ role: "assistant", provider: "p", model: "m" }, meta, at), null);
eq("L2 all zeros", recordFromMessage({ role: "assistant", provider: "p", model: "m", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }, meta, at), null);
eq("L2 user message", recordFromMessage({ role: "user", usage }, meta, at), null);
// L3 compaction and R1 branch summary -> tagged, use the session model
{
  const r = recordFromSummaryEntry("compaction", { usage }, { provider: "acme", id: "acme-latest" }, meta, at);
  eq("L3 compaction kind/model", [r.kind, r.provider, r.model, r.input], ["compaction", "acme", "acme-latest", 10]);
  const b = recordFromSummaryEntry("branch_summary", { usage }, { provider: "anthropic", id: "claude-opus-5-5" }, meta, at);
  eq("R1 branch summary kind/model", [b.kind, b.provider, b.model], ["branch_summary", "anthropic", "claude-opus-5-5"]);
  eq("R1 summary without usage -> none", recordFromSummaryEntry("branch_summary", {}, { provider: "p", id: "m" }, meta, at), null);
}
// Z1 the day is the calendar day in the zone passed in; two zones, same instant
{
  const t = Date.parse("2026-09-25T06:30:00Z"); // 23:30 PDT Sep 24, 16:30 AEST Sep 25
  eq("Z1 LA 23:30 stays on its day", localDay(t, LA), "2026-09-24");
  eq("Z1 LA 00:30 is the next day", localDay(Date.parse("2026-09-25T07:30:00Z"), LA), "2026-09-25");
  eq("Z1 Sydney: same instant, next day", localDay(t, SYD), "2026-09-25");
  eq("Z1 Sydney 23:59 AEST stays on its day", localDay(Date.parse("2026-09-25T13:59:00Z"), SYD), "2026-09-25");
  eq("Z1 Sydney 00:00 AEST is the next day", localDay(Date.parse("2026-09-25T14:00:00Z"), SYD), "2026-09-26");
  eq("Z1 UTC", localDay(t, "UTC"), "2026-09-25");
  // the record's day and tz follow the zone passed in
  const r = recordFromMessage({ role: "assistant", provider: "p", model: "m", usage }, meta, t, SYD);
  eq("Z1 record day/tz in Sydney", [r.day, r.tz], ["2026-09-25", SYD]);
  const c = recordFromSummaryEntry("compaction", { usage }, { provider: "p", id: "m" }, meta, t, LA);
  eq("Z1 summary record day/tz in LA", [c.day, c.tz], ["2026-09-24", LA]);
}
// Z2 DST change days: boundaries move with the offset (LA spring forward 2026-03-08, a
// 23-hour day; Sydney DST ends 2026-04-05, a 25-hour day)
{
  eq("Z2 LA 23:59 PST before spring forward", localDay(Date.parse("2026-03-08T07:59:00Z"), LA), "2026-03-07");
  eq("Z2 LA midnight PST starts the DST day", localDay(Date.parse("2026-03-08T08:00:00Z"), LA), "2026-03-08");
  eq("Z2 LA 23:59 PDT ends the DST day", localDay(Date.parse("2026-03-09T06:59:00Z"), LA), "2026-03-08");
  eq("Z2 LA midnight PDT is the next day (23 h later)", localDay(Date.parse("2026-03-09T07:00:00Z"), LA), "2026-03-09");
  eq("Z2 Sydney midnight AEDT starts the DST-end day", localDay(Date.parse("2026-04-04T13:00:00Z"), SYD), "2026-04-05");
  eq("Z2 Sydney 23:59 AEST ends it", localDay(Date.parse("2026-04-05T13:59:00Z"), SYD), "2026-04-05");
  eq("Z2 Sydney midnight AEST is the next day (25 h later)", localDay(Date.parse("2026-04-05T14:00:00Z"), SYD), "2026-04-06");
}
// Z4 the default zone is the machine's, read at runtime from Intl (honours TZ)
{
  eq("Z4 default zone is Intl's", localTimeZone(), Intl.DateTimeFormat().resolvedOptions().timeZone);
  eq("Z4 default day uses it", localDay(at), localDay(at, localTimeZone()));
  const probe = (tz) => spawnSync(process.execPath, ["--input-type=module", "-e",
    `import { localTimeZone, localDay } from ${JSON.stringify(pathToFileURL(join(HERE, "pi-usage-ledger.mjs")).href)};` +
    `process.stdout.write(JSON.stringify([localTimeZone(), localDay(${Date.parse("2026-09-25T06:30:00Z")})]));`],
    { encoding: "utf8", env: { ...process.env, TZ: tz } });
  const syd = probe(SYD), la = probe(LA);
  eq("Z4 TZ=Australia/Sydney", [syd.status, syd.stdout], [0, JSON.stringify([SYD, "2026-09-25"])]);
  eq("Z4 TZ=America/Los_Angeles", [la.status, la.stdout], [0, JSON.stringify([LA, "2026-09-24"])]);
}


// L5 summary per provider+model with request/session counts; C1 list cost and cost per row
const lc = (total) => ({ input: total, output: 0, cacheRead: 0, cacheWrite: 0, total });
const recs = [
  { kind: "assistant", provider: "acme", model: "acme-latest", sessionId: "a", input: 1, output: 2, cacheRead: 3, cacheWrite: 4, cacheWrite1h: 0, reasoning: 1, listCost: lc(2), cost: 1, pricedBy: ["off-peak"] },
  { kind: "compaction", provider: "acme", model: "acme-latest", sessionId: "b", input: 1, output: 2, cacheRead: 3, cacheWrite: 4, cacheWrite1h: 0, reasoning: 1, listCost: lc(2), cost: 2, pricedBy: [] },
  { kind: "branch_summary", provider: "anthropic", model: "claude-opus-5-5", sessionId: "a", input: 100, output: 200, cacheRead: 3000, cacheWrite: 400, cacheWrite1h: 10, reasoning: 50, listCost: lc(10), cost: 10, pricedBy: [] },
];
const rows = summarize(recs);
eq("L5 rows grouped by provider+model, most tokens first", rows.map((r) => [r.provider, r.model, r.requests, r.sessions, r.input, r.output, r.cacheRead, r.cacheWrite, r.reasoning, r.total]),
  [["anthropic", "claude-opus-5-5", 1, 1, 100, 200, 3000, 400, 50, 3700], ["acme", "acme-latest", 2, 2, 2, 4, 6, 8, 2, 20]]);
eq("L5 no app column", "app" in rows[0], false);
eq("C1 list cost, cost and rule counts per row", rows.map((r) => [r.listCost, r.cost, r.rules]), [[10, 10, {}], [4, 3, { "off-peak": 1 }]]);
// Catches: counting a record that predates pricing as $0 (it has no stored cost: unknown, not free).
eq("C2 a record without a stored cost makes the row n/a", summarize([...recs, { ...recs[2], listCost: undefined, cost: undefined, pricedBy: undefined }]).map((r) => [r.listCost, r.cost]), [[null, null], [4, 3]]);
{
  const md = renderDaily("2026-09-24", rows, "local ledger", 2, SYD);
  eq("W6b scope wording", renderDaily("d", rows, "this machine only", 2, LA).includes("this machine only"), true);
  eq("Z5 report names the zone", md.includes("Calendar day in Australia/Sydney, local ledger."), true);
  eq("C3 header: list cost, cost, rules", md.includes("| provider | model | requests | sessions | input | output | cache read | cache write | reasoning | total | list cost | cost | rules |"), true);
  eq("C3 row", md.includes("| acme | acme-latest | 2 | 2 | 2 | 4 | 6 | 8 | 2 | 20 | $4.00 | $3.00 | off-peak (1) |"), true);
  eq("C3 numbers with thousands separators", md.includes("| anthropic | claude-opus-5-5 | 1 | 1 | 100 | 200 | 3,000 | 400 | 50 | 3,700 | $10.00 | $10.00 | - |"), true);
  eq("C3 totals line names the saving", md.includes("Estimated cost: $13.00 (pi's list price $14.00, rules saved $1.00)."), true);
  const na = renderDaily("d", summarize([{ ...recs[2], listCost: undefined, cost: undefined }]), "x", 1, LA);
  eq("C2 n/a cells and the explanation", [na.includes("| 3,700 | n/a | n/a |"), na.includes("predate pricing")], [true, true]);
  // Catches: rounding small non-zero costs in the daily table to $0.00 (mismatching # This session).
  const tiny = renderDaily("d", summarize([{ ...recs[0], listCost: lc(0.000375), cost: 0.000188, pricedBy: ["plan|50%\noff"] }]), "local ledger", 1, SYD);
  eq("C3 small daily costs keep precision and escape pipe/newline", [tiny.includes("$0.000375"), tiny.includes("$0.000188"), tiny.includes("plan\\|50% off (1)")], [true, true, true]);
}

// C4 recording: pi's list cost is stored, the rules apply at the call's own time (message timestamp)
{
  const pricing = validatePricing({ providers: { acme: { rules: [
    { name: "night", timeZone: "America/Los_Angeles", window: { from: "21:00", to: "06:00" }, multiplier: 0.5 },
  ] } } });
  const u = { input: 1e6, output: 0, cacheRead: 0, cacheWrite: 0, cost: { input: 3, output: 0, cacheRead: 0, cacheWrite: 0, total: 3 } };
  const night = Date.parse("2026-11-12T06:00:00Z"); // 22:00 in LA
  const noon = Date.parse("2026-11-12T20:00:00Z"); // 12:00 in LA
  // Catches: pricing by the time the record is written (Date.now) instead of the message timestamp.
  const r = recordFromMessage({ role: "assistant", provider: "acme", model: "m", usage: u, timestamp: night }, meta, noon, SYD, pricing);
  eq("C4 message timestamp decides: night rate", [r.ts, r.listCost.total, r.cost, r.pricedBy], ["2026-11-12T06:00:00.000Z", 3, 1.5, ["night"]]);
  eq("C4 the day folder follows the call too", r.day, "2026-11-12");
  const d = recordFromMessage({ role: "assistant", provider: "acme", model: "m", usage: u, timestamp: noon }, meta, night, SYD, pricing);
  eq("C4 daytime call: list price", [d.cost, d.pricedBy], [3, []]);
  const c = recordFromSummaryEntry("compaction", { usage: u, timestamp: "2026-11-12T06:00:00.000Z" }, { provider: "acme", id: "m" }, meta, noon, LA, pricing);
  eq("C4 summary entries use their own timestamp", c.cost, 1.5);
  eq("C4 no pricing: list price", recordFromMessage({ role: "assistant", provider: "acme", model: "m", usage: u, timestamp: night }, meta, noon, SYD).cost, 3);
}

// C5 repriceText: current rules, other lines untouched, pre-pricing or bad-ts records skipped
{
  const pricing = validatePricing({ providers: { acme: { rules: [{ name: "half", timeZone: "UTC", window: { from: "00:00", to: "12:00" }, multiplier: 0.5 }] } } });
  const priced = { kind: "assistant", provider: "acme", model: "m", ts: "2026-11-12T06:00:00.000Z", input: 1e6, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, reasoning: 0, listCost: lc(3), cost: 3, pricedBy: [] };
  const old = { ...priced, listCost: undefined, cost: undefined, pricedBy: undefined };
  const badTs = { ...priced, ts: "not-a-timestamp" };
  const text = [JSON.stringify(priced), JSON.stringify(old), JSON.stringify(badTs), "{torn", JSON.stringify({ kind: "other" }), ""].join("\n");
  const r = repriceText(text, pricing);
  const lines = r.text.split("\n");
  eq("C5 counts", [r.records, r.changed, r.skipped], [3, 1, 2]);
  eq("C5 re-priced record", [JSON.parse(lines[0]).cost, JSON.parse(lines[0]).pricedBy], [1.5, ["half"]]);
  eq("C5 everything else byte-identical", lines.slice(1), text.split("\n").slice(1));
  eq("C5 unchanged rules: nothing changes", repriceText(r.text, pricing).changed, 0);
}

// K1 recomputeLedger: backup first, atomic rewrite, a day or all days
{
  const root = mkdtempSync(join(tmpdir(), "ledger-recompute-"));
  try {
    const rec = (ts) => JSON.stringify({ kind: "assistant", provider: "acme", model: "m", ts, input: 1e6, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, reasoning: 0, listCost: lc(3), cost: 3, pricedBy: [] });
    for (const day of ["2026-11-11", "2026-11-12"]) {
      mkdirSync(join(root, "ledger", day), { recursive: true });
      writeFileSync(join(root, "ledger", day, "host.jsonl"), rec(`${day}T06:00:00.000Z`) + "\n");
    }
    const pricing = validatePricing({ providers: { acme: { rules: [{ name: "half", multiplier: 0.5 }] } } });
    const one = recomputeLedger({ root, scope: "2026-11-12", pricing, stamp: "S1" });
    eq("K1 one day: counts", [one.days, one.files, one.records, one.changed], [1, 1, 1, 1]);
    eq("K1 the other day is untouched", JSON.parse(readFileSync(join(root, "ledger", "2026-11-11", "host.jsonl"), "utf8")).cost, 3);
    // Catches: rewriting history with no way back.
    eq("K1 the original is backed up, unchanged", JSON.parse(readFileSync(join(root, "backup", "recompute-S1", "2026-11-12", "host.jsonl"), "utf8")).cost, 3);
    eq("K1 the file holds the new cost", JSON.parse(readFileSync(join(root, "ledger", "2026-11-12", "host.jsonl"), "utf8")).cost, 1.5);
    const all = recomputeLedger({ root, scope: "all", pricing, stamp: "S2" });
    eq("K1 all days: only the stale one changes", [all.days, all.changed], [2, 1]);
    const none = recomputeLedger({ root, scope: "all", pricing, stamp: "S3" });
    eq("K1 nothing to change: no backup made", [none.changed, none.backup, readdirSync(join(root, "backup")).sort()], [0, null, ["recompute-S1", "recompute-S2"]]);
    eq("K1 no temp files left", readdirSync(join(root, "ledger", "2026-11-12")), ["host.jsonl"]);
    eq("K1 missing day: nothing", recomputeLedger({ root, scope: "2020-01-01", pricing, stamp: "S4" }).days, 0);
    // Catches: losing a record another pi process appends while recompute runs.
    const f = join(root, "ledger", "2026-11-11", "host.jsonl");
    const live = validatePricing({ providers: { acme: { rules: [{ name: "third", multiplier: 1 / 3 }] } } });
    let appended = false;
    const appendDuring = { ...live, providers: { acme: live.providers.acme.map((r) => ({ ...r, get name() { if (!appended) { appended = true; appendFileSync(f, rec("2026-11-11T07:00:00.000Z") + "\n"); } return "third"; } })) } };
    const r2 = recomputeLedger({ root, scope: "2026-11-11", pricing: appendDuring, stamp: "S5" });
    const lines = readFileSync(f, "utf8").trim().split("\n");
    eq("K1 an append during recompute is kept and priced", [lines.length, lines.every((l) => JSON.parse(l).pricedBy[0] === "third"), r2.changed], [2, true, 2]);
    // Catches: crashing recompute on stray non-dir day files or non-file .jsonl directories.
    writeFileSync(join(root, "ledger", "2026-11-13"), "not a directory");
    mkdirSync(join(root, "ledger", "2026-11-12", "broken.jsonl"));
    const safe = recomputeLedger({ root, scope: "all", pricing: live, stamp: "S6" });
    eq("K1 stray non-dir day and non-file .jsonl are skipped safely", [safe.days, safe.files], [2, 2]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// X1 pi only: records of unknown kinds are ignored by summarize, distinctSessions and mergeLedgerFiles
{
  const r = (kind, sessionId) => ({ kind, provider: "p", model: "m", sessionId, input: 5, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, reasoning: 0, listCost: lc(0), cost: 0 });
  const mixed = [r("assistant", "a"), r("other_a", "b"), r("other_b", "c"), r(undefined, "d")];
  eq("X1 summarize counts pi kinds only", summarize(mixed).map((x) => [x.requests, x.sessions, x.input]), [[1, 1, 5]]);
  eq("X1 distinctSessions counts pi kinds only", distinctSessions(mixed), 1);
  const file = { name: "h.other.jsonl", content: mixed.map((x) => JSON.stringify(x)).join("\n") + "\n" };
  eq("X1 mergeLedgerFiles keeps pi records only", mergeLedgerFiles([file]).map((x) => x.sessionId), ["a"]);
}

// R3 rows sort by total tokens desc
{
  const rr = (model, input) => ({ kind: "assistant", provider: "p", model, sessionId: "a", input, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, reasoning: 0, listCost: lc(0), cost: 0 });
  eq("R3 tokens desc", summarize([rr("small", 1), rr("big", 100), rr("mid", 10)]).map((r) => [r.model, r.total]),
    [["big", 100], ["mid", 10], ["small", 1]]);
}

// F1-F2 sources: the local ledger; scope names the local ledger
{
  const ok = (n) => ({ status: "ok", files: Array.from({ length: n }, (_, i) => ({ name: `f${i}`, content: "" })) });
  const r1 = sourcesReport([{ path: "~/pi-usage", result: ok(1) }]);
  eq("F1 local scope", r1.scope, "local ledger");
  eq("F1 sources line singular", r1.sources, "~/pi-usage: 1 file");
  eq("F1 sources line plural", sourcesReport([{ path: "~/pi-usage", result: ok(2) }]).sources, "~/pi-usage: 2 files");
  const r0 = sourcesReport([{ path: "~/pi-usage", result: { status: "error: cannot list day folder (EIO)", files: [] } }]);
  eq("F2 unreadable local", r0.sources, "~/pi-usage: error: cannot list day folder (EIO)");
}

// A1 one file per day, named after the host: <host>.jsonl (path separators sanitized)
eq("A1 file name", ledgerFileName("laptop.local"), "laptop.local.jsonl");
eq("A1 sanitized host", [ledgerFileName("a/b\\c"), ledgerFileName("..")], ["a_b_c.jsonl", "unknown.jsonl"]);

// M1 combine ledger files: same name once, largest read wins, unique files kept; identical
// pi records in two files are both kept
{
  const line = (n) => JSON.stringify({ n, kind: "assistant" }) + "\n";
  const files = [
    { name: "h1_a.jsonl", content: line(1) },
    { name: "h1_a.jsonl", content: line(1) + line(2) },
    { name: "h2_b.jsonl", content: line(3) },
    { name: "h1_a.jsonl", content: line(1) + line(2) + "{torn" },
    { name: "h3.jsonl", content: line(3) },
  ];
  eq("M1 merged records", mergeLedgerFiles(files).map((r) => r.n).sort(), [1, 2, 3, 3]);
}

// P1 /usage status line: the zone and the local read
{
  eq("P1 pending", usageStatusLine({ day: "2026-09-27", timeZone: SYD, local: { pending: true } }), "2026-09-27 (Australia/Sydney) - local reading (Esc to cancel)");
  eq("P1 settled", usageStatusLine({ day: "2026-09-27", timeZone: LA, local: { status: "ok", files: [{}, {}, {}] } }), "2026-09-27 (America/Los_Angeles) - local 3 files (Esc to cancel)");
  eq("P1 one file", usageStatusLine({ day: "d", timeZone: "UTC", local: { status: "ok", files: [{}] } }), "d (UTC) - local 1 file (Esc to cancel)");
  eq("P1 failed read", usageStatusLine({ day: "d", timeZone: LA, local: { status: "unreachable (timed out or failed)", files: [] } }), "d (America/Los_Angeles) - local unreachable (timed out or failed) (Esc to cancel)");
}

// U5 /usage arguments: empty (today), a date, pricing, recompute <day|all>, else invalid
{
  eq("U5 empty means today", parseUsageArgs("", "2026-09-27"), { kind: "day", day: "2026-09-27" });
  eq("U5 date", parseUsageArgs("2026-09-24", "2026-09-27"), { kind: "day", day: "2026-09-24" });
  eq("U5 pricing", parseUsageArgs("  pricing ", "2026-09-27"), { kind: "pricing" });
  eq("U5 recompute a day / all", [parseUsageArgs("recompute 2026-09-24", "x"), parseUsageArgs("recompute ALL", "x")], [{ kind: "recompute", scope: "2026-09-24" }, { kind: "recompute", scope: "all" }]);
  // Catches: a bare "recompute" rewriting everything by accident.
  eq("U5 bare recompute is invalid", parseUsageArgs("recompute", "x"), { kind: "invalid" });
  eq("U5 impossible calendar dates are invalid", [parseUsageArgs("2026-02-31", "x").kind, parseUsageArgs("recompute 2026-99-99", "x").kind, parseUsageArgs("2028-02-29", "x")], ["invalid", "invalid", { kind: "day", day: "2028-02-29" }]);
  eq("U5 unknown arguments are invalid", [parseUsageArgs("price", "x").kind, parseUsageArgs("tomorrow", "x").kind], ["invalid", "invalid"]);
}

// U6 /usage pricing report: the file, combine mode, rules, problems
{
  const dir = mkdtempSync(join(tmpdir(), "usage-pricing-"));
  try {
    const f = join(dir, "pricing.json");
    eq("U6 no file: pi's prices apply", renderPricing(loadPricing(f), []).includes("none: pi's own prices apply unchanged"), true);
    writeFileSync(f, JSON.stringify({ combine: "multiply", providers: { acme: { rules: [{ name: "plan", multiplier: 0.8 }, { multiplier: 2 }] } } }));
    const p = loadPricing(f);
    const md = renderPricing(p, describeRules(p));
    eq("U6 combine explained, rule listed, problem shown", [md.includes("Combine: `multiply`"), md.includes("| acme | plan | all models | always | x0.8 | yes |"), md.includes("Problems (invalid rules are ignored):"), md.includes("docs/pricing.md in the pi-usage-ledger package.")], [true, true, true, true]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// T1 total row sums equal the rows; T2 overlapping sessions count once; T4 no total row without rows
{
  const trec = (provider, model, sessionId, input, output) => ({ kind: "assistant", provider, model, sessionId, input, output, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, reasoning: 0, listCost: lc(1), cost: 1, pricedBy: [] });
  const mix = [trec("p", "a", "s1", 10, 1), trec("p", "b", "s1", 20, 2), trec("acme", "m", "s2", 40, 4)];
  eq("T2 distinct sessions across rows", distinctSessions(mix), 2);
  const md = renderDaily("d", summarize(mix), "x", distinctSessions(mix), LA);
  eq("T1 total row sums", md.includes("| total |  | 3 | 2 | 70 | 7 | 0 | 0 | 0 | 77 | $3.00 | $3.00 |  |"), true);
  eq("T4 no total row without rows", renderDaily("d", [], "x", 0, LA).includes("| total |  |"), false);
}

// R5 no text line directly follows a table row: Markdown would read it as one more table row
{
  const glued = (md) => md.split("\n").some((l, i, a) => i > 0 && a[i - 1].startsWith("|") && l.trim() !== "" && !l.startsWith("|"));
  eq("R5 detector can fail", glued("| a |\nnote\n"), true);
  const p = validatePricing({ providers: { acme: { rules: [{ name: "plan", multiplier: 0.8 }] } } });
  eq("R5 nothing glued to a table", [glued(renderDaily("d", rows, "x", 2, LA)), glued(renderPricing({ ...p, path: "x", exists: true }, describeRules(p)))], [false, false]);
}

// P1 model prices: a tier must appear, a flat model must not invent one, a missing cost must not throw.
{
  const grok = { provider: "xai", id: "grok-4.7", cost: { input: 2, output: 6, cacheRead: 0.5, cacheWrite: 0, tiers: [{ inputTokensAbove: 200000, input: 4, output: 12, cacheRead: 1, cacheWrite: 0 }] } };
  const flat = { provider: "acme", id: "flat", cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0.2 } };
  const md = renderModelPrices([grok, flat], { provider: "xai", id: "grok-4.7" });
  eq("P1 tier row is present", md.includes("> 200,000") && md.includes("$4.00") && md.includes("$1.00"), true);
  eq("P1 base band is present", md.includes("<= 200,000") && md.includes("$2.00") && md.includes("$0.50"), true);
  eq("P1 flat model has no invented threshold", md.includes("| acme | flat | all |"), true);
  eq("P1 active model is marked", md.includes("| xai | grok-4.7 | <= 200,000 | $2.00 | $0.50 | $6.00 | $0.00 | yes |"), true);
  eq("P1 missing cost does not throw", renderModelPrices([{ provider: "xai", id: "bare" }]).includes("| xai | bare |"), true);
  eq("P1 empty list says none", renderModelPrices([]).includes("No models you can use"), true);
}

// S1 this session: user text is not a call; compaction cost counts; a missing cost is not $0.
{
  const entries = [
    { type: "message", message: { role: "user", content: "hi" } },
    { type: "message", message: { role: "assistant", provider: "xai", model: "grok-4.7", usage: { input: 100, output: 20, cacheRead: 5, cacheWrite: 0, cost: { total: 0.001 } } } },
    { type: "compaction", usage: { input: 50, output: 10, cacheRead: 0, cacheWrite: 0, cost: { total: 0.0004 } } },
    { type: "message", message: { role: "assistant", provider: "xai", model: "grok-4.7", usage: { input: 3, output: 1, cacheRead: 0, cacheWrite: 0 } } },
  ];
  const s = sessionUsage(entries);
  eq("S1 ignores the user message", s.calls, 3);
  eq("S1 sums tokens", [s.input, s.output, s.cacheRead], [153, 31, 5]);
  eq("S1 known cost excludes the call with no cost", s.cost, 0.0014);
  eq("S1 missing cost is not treated as free", s.costKnown, false);
  const md = renderSessionUsage(s);
  eq("S1 report names the session and does not print $0.00 as the only cost", md.includes("This session") && md.includes("$0.0014") && !md.includes("| $0.00 |"), true);
  eq("S1 empty session", renderSessionUsage(sessionUsage([])).includes("No model calls in this session yet"), true);
}

console.log(`\n${pass} passed, ${fail} failed`);
if (failures.length) { console.log("\nFAILURES:\n" + failures.join("\n")); process.exit(1); }
