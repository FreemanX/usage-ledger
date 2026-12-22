/**
 * pi-usage-ledger core: per-model-call records of pi's own calls (tokens, pi's list cost, the cost
 * after pricing.json rules), local-day grouping (machine time zone, detected at runtime),
 * per-model summaries, file naming, merging and re-pricing ledger files.
 * Tests: node pi-usage-ledger.test.mjs
 */

import { isValidDate, PARTS, priceCall } from "./pricing.mjs";

const TOKEN_FIELDS = ["input", "output", "cacheRead", "cacheWrite", "cacheWrite1h", "reasoning"];
/** Record kinds pi itself writes; anything else in a ledger file is not pi usage and is ignored. */
export const PI_KINDS = ["assistant", "compaction", "branch_summary"];
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : 0);

/**
 * This machine's IANA time zone, read at call time (honours TZ). Falls back to "UTC"
 * when the runtime reports none.
 */
export function localTimeZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

/** Calendar day of `ms` in `timeZone` (default: this machine's zone), "YYYY-MM-DD". */
export function localDay(ms, timeZone = localTimeZone()) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(new Date(ms));
  const part = (type) => parts.find((p) => p.type === type).value;
  return `${part("year")}-${part("month")}-${part("day")}`;
}

function tokens(usage) {
  return Object.fromEntries(TOKEN_FIELDS.map((k) => [k, num(usage?.[k])]));
}

/** pi's own cost of a call (usage.cost, from its catalog and models.json), per part plus total. */
function listCostOf(usage) {
  const c = usage?.cost ?? {};
  const out = Object.fromEntries(PARTS.map((k) => [k, num(c[k])]));
  out.total = num(c.total) || PARTS.reduce((t, k) => t + out[k], 0);
  if (c.totalFromProvider === true) out.totalFromProvider = true;
  return out;
}

/**
 * One record. `whenMs` is the call's time (the message timestamp): it names the day folder and
 * decides time-window price rules. `pricing` is a loaded pricing.json (pricing.mjs); the cost is
 * fixed here, at record time (/usage recompute re-prices on request).
 */
function record(kind, provider, model, usage, stopReason, meta, whenMs, timeZone, pricing) {
  const t = tokens(usage);
  if (!(t.input || t.output || t.cacheRead || t.cacheWrite)) return null;
  const listCost = listCostOf(usage);
  const priced = priceCall(pricing, { provider, model, when: whenMs, usage: { ...t, cost: listCost } });
  return {
    ts: new Date(whenMs).toISOString(),
    day: localDay(whenMs, timeZone),
    tz: timeZone,
    kind,
    provider: provider ?? "unknown",
    model: model ?? "unknown",
    ...t,
    listCost,
    cost: priced.cost,
    pricedBy: priced.rules,
    stopReason: stopReason ?? null,
    ...meta,
  };
}

/** One model call: an assistant response (errored and aborted ones were billed too). */
export function recordFromMessage(message, meta, atMs, timeZone = localTimeZone(), pricing = null) {
  if (message?.role !== "assistant") return null;
  const when = Number.isFinite(message.timestamp) ? message.timestamp : atMs;
  return record("assistant", message.provider, message.model, message.usage, message.stopReason, meta, when, timeZone, pricing);
}

/**
 * A summary call - "compaction" or "branch_summary" (/tree). The entry has no model, so the
 * session's model is used.
 */
export function recordFromSummaryEntry(kind, entry, model, meta, atMs, timeZone = localTimeZone(), pricing = null) {
  const when = Date.parse(entry?.timestamp ?? "") || atMs;
  return record(kind, model?.provider, model?.id, entry?.usage, null, meta, when, timeZone, pricing);
}

/**
 * Re-price the records in one ledger file's text with the current rules (/usage recompute).
 * Records without a stored list cost (written before pricing existed) are left as they are.
 * Returns { text, records, changed, skipped }; lines that are not pi records stay byte-identical.
 */
export function repriceText(text, pricing) {
  let records = 0, changed = 0, skipped = 0;
  const out = text.split("\n").map((line) => {
    if (!line.trim()) return line;
    let r;
    try {
      r = JSON.parse(line);
    } catch {
      return line; // a torn line: keep it
    }
    if (!PI_KINDS.includes(r?.kind)) return line;
    records++;
    if (!r.listCost || typeof r.listCost !== "object") {
      skipped++;
      return line;
    }
    const when = Date.parse(r.ts ?? "");
    if (!Number.isFinite(when)) {
      skipped++;
      return line;
    }
    const p = priceCall(pricing, { provider: r.provider, model: r.model, when, usage: { ...tokens(r), cost: r.listCost } });
    if (p.cost === r.cost && JSON.stringify(p.rules) === JSON.stringify(r.pricedBy ?? [])) return line;
    changed++;
    return JSON.stringify({ ...r, cost: p.cost, pricedBy: p.rules });
  });
  return { text: out.join("\n"), records, changed, skipped };
}

/**
 * Per provider+model totals of pi records, most tokens first. `listCost` is pi's price, `cost`
 * the price after pricing.json rules; either is null when a record has none (written before
 * pricing existed). `rules` counts the records each rule priced.
 */
export function summarize(records) {
  const rows = new Map();
  for (const r of records) {
    if (!PI_KINDS.includes(r?.kind)) continue;
    const key = `${r.provider}\u0000${r.model}`;
    let row = rows.get(key);
    if (!row) {
      row = { provider: r.provider, model: r.model, requests: 0, sessionIds: new Set(), ...tokens({}), listCost: 0, cost: 0, rules: {} };
      rows.set(key, row);
    }
    row.requests++;
    row.sessionIds.add(r.sessionId);
    for (const k of TOKEN_FIELDS) row[k] += num(r[k]);
    const list = r.listCost?.total;
    row.listCost = row.listCost === null || typeof list !== "number" ? null : row.listCost + list;
    row.cost = row.cost === null || typeof r.cost !== "number" ? null : row.cost + r.cost;
    for (const name of r.pricedBy ?? []) row.rules[name] = (row.rules[name] ?? 0) + 1;
  }
  return [...rows.values()]
    .map(({ sessionIds, ...row }) => ({ ...row, sessions: sessionIds.size, total: row.input + row.output + row.cacheRead + row.cacheWrite }))
    .sort((a, b) => b.total - a.total);
}

const fmt = (n) => n.toLocaleString("en-US");
const usd = (n) => (n === null ? "n/a" : n.toLocaleString("en-US", { style: "currency", currency: "USD" }));
const cell = (s) => String(s ?? "").replace(/\|/g, "\\|").replace(/[\r\n]+/g, " ");

/** Small stored costs must stay visible: currency rounding would show $0.00. */
const exactUsd = (n) => {
  if (n === null) return "n/a";
  if (Math.abs(n) >= 1e-6 && Math.abs(n) < 0.01) {
    const sign = n < 0 ? "-" : "";
    return `${sign}$${Math.abs(n).toFixed(6).replace(/0+$/, "").replace(/\.$/, "")}`;
  }
  return usd(n);
};

/** Distinct session ids across pi records (a session using two models counts once). */
export function distinctSessions(records) {
  return new Set(records.filter((r) => PI_KINDS.includes(r?.kind)).map((r) => r.sessionId)).size;
}

/**
 * Human-readable report (Markdown); the ledger keeps raw integers. `scope` says what was
 * read; `timeZone` is the zone whose calendar day this is.
 */
export function renderDaily(day, rows, scope, totalSessions, timeZone) {
  const header =
    "| provider | model | requests | sessions | input | output | cache read | cache write | reasoning | total | list cost | cost | rules |\n" +
    "|---|---|---|---|---|---|---|---|---|---|---|---|---|\n";
  const rulesText = (r) => Object.entries(r.rules).map(([n, c]) => `${cell(n)} (${c})`).join(", ") || "-";
  const body = rows
    .map((r) => `| ${cell(r.provider)} | ${cell(r.model)} | ${fmt(r.requests)} | ${fmt(r.sessions)} | ${fmt(r.input)} | ${fmt(r.output)} | ${fmt(r.cacheRead)} | ${fmt(r.cacheWrite)} | ${fmt(r.reasoning)} | ${fmt(r.total)} | ${exactUsd(r.listCost)} | ${exactUsd(r.cost)} | ${rulesText(r)} |`)
    .join("\n");
  const col = (k) => rows.reduce((s, r) => (s === null || r[k] === null ? null : s + r[k]), 0);
  const sum = (k) => rows.reduce((s, r) => s + r[k], 0);
  const tally = rows.length
    ? `| total |  | ${fmt(sum("requests"))} | ${fmt(totalSessions)} | ${fmt(sum("input"))} | ${fmt(sum("output"))} | ${fmt(sum("cacheRead"))} | ${fmt(sum("cacheWrite"))} | ${fmt(sum("reasoning"))} | ${fmt(sum("total"))} | ${exactUsd(col("listCost"))} | ${exactUsd(col("cost"))} |  |\n`
    : "";
  const list = col("listCost"), cost = col("cost");
  const saved = list !== null && cost !== null && list > cost ? exactUsd(list - cost) : "";
  const savedNote = saved && saved !== "$0.00" ? `, rules saved ${saved}` : "";
  const totals = list === null || cost === null
    ? "\nSome records predate pricing (no stored cost): their rows show n/a.\n"
    : `\nEstimated cost: ${exactUsd(cost)} (pi's list price ${exactUsd(list)}${savedNote}).\n`;
  return (
    `# pi token usage - ${day}\n\n` +
    `Calendar day in ${timeZone}, ${scope}.\n` +
    "`reasoning` is included in `output`. `total` = input + output + cache read + cache write. " +
    "`list cost` is pi's price (its catalog and models.json); `cost` applies the pricing.json rules in force when each call was made (`rules`: records each rule priced).\n\n" +
    header + body + "\n" + tally + totals
  );
}

const rate = (n) => (typeof n === "number" && Number.isFinite(n)
  ? n.toLocaleString("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 4 })
  : "-");

const addMoney = (a, b) => Math.round((a + b) * 1e10) / 1e10;

/**
 * Prices of the models the user can select, already resolved by Pi (catalog and models.json).
 * A tier row is the rate when input + cache read + cache write exceeds that threshold.
 */
export function renderModelPrices(models, active) {
  const list = (Array.isArray(models) ? models : []).filter((m) => m && m.provider && m.id);
  const lines = [
    "# Model prices",
    "",
    "Models you can use, the same set as /model. Rates are USD per 1M tokens from the model Pi resolved (its catalog and models.json). A tier prices the whole request when input + cache read + cache write exceeds the threshold. The highest matching tier wins.",
    "",
  ];
  if (!list.length) {
    lines.push("No models you can use.", "");
    return lines.join("\n");
  }
  lines.push("| provider | model | when | input | cached input | output | cache write | active |");
  lines.push("|---|---|---|---|---|---|---|---|");
  const sorted = [...list].sort((a, b) => {
    const ka = `${a.provider}\0${a.id}`, kb = `${b.provider}\0${b.id}`;
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
  for (const m of sorted) {
    const cost = m.cost && typeof m.cost === "object" ? m.cost : {};
    const tiers = (Array.isArray(cost.tiers) ? cost.tiers : [])
      .filter((t) => t && typeof t.inputTokensAbove === "number" && Number.isFinite(t.inputTokensAbove))
      .sort((a, b) => a.inputTokensAbove - b.inputTokensAbove);
    const on = active && active.provider === m.provider && active.id === m.id ? "yes" : "";
    const when = tiers.length ? `<= ${fmt(tiers[0].inputTokensAbove)}` : "all";
    const row = (whenText, rates) => `| ${cell(m.provider)} | ${cell(m.id)} | ${whenText} | ${rate(rates.input)} | ${rate(rates.cacheRead)} | ${rate(rates.output)} | ${rate(rates.cacheWrite)} | ${on} |`;
    lines.push(row(when, cost));
    for (const t of tiers) lines.push(row(`> ${fmt(t.inputTokensAbove)}`, t));
  }
  lines.push("");
  return lines.join("\n");
}

function packedUsage(usage) {
  if (!usage || typeof usage !== "object") return null;
  const input = num(usage.input);
  const output = num(usage.output);
  const cacheRead = num(usage.cacheRead);
  const cacheWrite = num(usage.cacheWrite);
  if (!(input || output || cacheRead || cacheWrite)) return null;
  const total = usage.cost && typeof usage.cost.total === "number" && Number.isFinite(usage.cost.total) ? usage.cost.total : null;
  return { input, output, cacheRead, cacheWrite, cost: total };
}

/** One call's tokens from a session entry, or null when the entry is not a model call. */
export function usageFromEntry(entry) {
  if (!entry || typeof entry !== "object") return null;
  if (entry.type === "message") {
    const m = entry.message;
    if (!m || (m.role !== "assistant" && m.role !== "toolResult")) return null;
    return packedUsage(m.usage);
  }
  if (entry.type === "compaction" || entry.type === "branch_summary" || entry.type === "usage") return packedUsage(entry.usage);
  return null;
}

/** Token cost of this session. A call with no stored cost does not count as $0. */
export function sessionUsage(entries) {
  const out = { calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, costKnown: true };
  for (const entry of entries ?? []) {
    const u = usageFromEntry(entry);
    if (!u) continue;
    out.calls++;
    out.input += u.input;
    out.output += u.output;
    out.cacheRead += u.cacheRead;
    out.cacheWrite += u.cacheWrite;
    if (u.cost === null) out.costKnown = false;
    else out.cost = addMoney(out.cost, u.cost);
  }
  if (!out.calls) out.costKnown = true;
  return out;
}

/** Markdown for this session's token cost. */
export function renderSessionUsage(stats) {
  const s = stats && typeof stats === "object" ? stats : { calls: 0 };
  if (!s.calls) return "# This session\n\nNo model calls in this session yet.\n";
  const lines = [
    "# This session",
    "",
    "Token cost of this pi agent. Cost is Pi's estimate from the model it used (catalog and models.json, including context-size tiers). It is not your bill.",
    "",
    "| calls | input | output | cache read | cache write | cost |",
    "|---|---|---|---|---|---|",
    `| ${fmt(s.calls)} | ${fmt(s.input)} | ${fmt(s.output)} | ${fmt(s.cacheRead)} | ${fmt(s.cacheWrite)} | ${exactUsd(s.cost)} |`,
    "",
  ];
  if (!s.costKnown) lines.push("Some calls have tokens but no stored cost, so the cost above is only the calls that have one.", "");
  return lines.join("\n");
}

/** /usage pricing (Markdown): the rules file, its combine mode, each rule, and any problems. */
export function renderPricing(pricing, described) {
  const lines = [`# pi pricing rules\n`, `File: ${pricing.path}${pricing.exists ? "" : " (none: pi's own prices apply unchanged)"}`];
  if (pricing.exists) {
    lines.push(`Combine: \`${pricing.combine}\` (${pricing.combine === "first" ? "the first matching rule applies" : "a matching rates rule sets the base, then every matching multiplier applies"})\n`);
    if (described.length) {
      lines.push("| provider | rule | models | when | effect | active now |", "|---|---|---|---|---|---|");
      for (const r of described) lines.push(`| ${cell(r.provider)} | ${cell(r.name)} | ${cell(r.models)} | ${cell(r.when)} | ${cell(r.effect)} | ${r.activeNow ? "yes" : "no"} |`);
    } else lines.push("No valid rules.");
  }
  if (pricing.problems.length) lines.push("", "Problems (invalid rules are ignored):", ...pricing.problems.map((p) => `- ${p}`));
  lines.push("", "Format and examples: docs/pricing.md in the pi-usage-ledger package.");
  return lines.join("\n") + "\n";
}

/**
 * /usage arguments: empty (today), YYYY-MM-DD, `pricing` (show the rules), or
 * `recompute <YYYY-MM-DD | all>` (re-price stored records with the current rules); anything
 * else is invalid (the caller shows the usage hint).
 */
export function parseUsageArgs(args, today) {
  const a = args.trim();
  if (!a) return { kind: "day", day: today };
  if (/^pricing$/i.test(a)) return { kind: "pricing" };
  const m = /^recompute\s+(all|\d{4}-\d{2}-\d{2})$/i.exec(a);
  if (m) {
    const scope = m[1].toLowerCase();
    return scope === "all" || isValidDate(scope) ? { kind: "recompute", scope } : { kind: "invalid" };
  }
  if (isValidDate(a)) return { kind: "day", day: a };
  return { kind: "invalid" };
}

/** Live /usage status line from {day, timeZone, local}: local is a read result ({status, files}) or {pending: true}. */
export function usageStatusLine({ day, timeZone, local }) {
  const read = local.pending
    ? "local reading"
    : local.status === "ok"
      ? `local ${local.files.length} file${local.files.length === 1 ? "" : "s"}`
      : `local ${local.status}`;
  return `${day} (${timeZone}) - ${read} (Esc to cancel)`;
}

/**
 * Scope and sources line for a /usage report from the locations read (the local
 * ledger only).
 */
export function sourcesReport(locations) {
  const sources = locations
    .map((l) => `${l.path}: ${l.result.status === "ok" ? `${l.result.files.length} file${l.result.files.length === 1 ? "" : "s"}` : l.result.status}`)
    .join(" \u00b7 ");
  return { scope: "local ledger", sources };
}

/**
 * Ledger file for a day: <host>.jsonl, named after the machine that wrote it.
 * Its pi processes share it through single-write appends to local disk, which do not
 * interleave (append-atomicity.test.mjs). Each record carries its session id.
 */
export function ledgerFileName(host) {
  const safe = String(host || "unknown").replace(/[/\\\0]+/g, "_").replace(/^\.+$/, "unknown");
  return `${safe}.jsonl`;
}

/**
 * pi records from the ledger files read for one report ({name, content} each): each
 * name counts once, using the largest read (files are append-only); torn lines and
 * records of other kinds (not written by pi) are skipped.
 */
export function mergeLedgerFiles(files) {
  const best = new Map();
  for (const c of files) if ((best.get(c.name)?.length ?? -1) < c.content.length) best.set(c.name, c.content);
  const records = [];
  for (const content of best.values()) {
    for (const line of content.split("\n")) {
      if (!line.trim()) continue;
      try {
        const r = JSON.parse(line);
        if (PI_KINDS.includes(r?.kind)) records.push(r);
      } catch {
        // torn last line from an in-flight append
      }
    }
  }
  return records;
}
