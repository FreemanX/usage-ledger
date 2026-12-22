/**
 * Worker tests: run the real worker process against a temp directory.
 * Run: node pi-usage-ledger-worker.test.mjs. Cases: W4 (read), F1, F2, X1 (unknown subcommand).
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const WORKER = join(dirname(fileURLToPath(import.meta.url)), "pi-usage-ledger-worker.mjs");
let pass = 0, fail = 0;
const failures = [];
const eq = (label, got, want) => {
  if (JSON.stringify(got) === JSON.stringify(want)) pass++;
  else { fail++; failures.push(`  ${label}\n     -> got ${JSON.stringify(got)}\n     want ${JSON.stringify(want)}`); }
};

const D = "2026-09-24";
const rec = (n) => JSON.stringify({ n, day: D, kind: "assistant", provider: "p", model: "m", sessionId: `s${n}`, input: n, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, reasoning: 0 }) + "\n";
const put = (root, name, content) => { mkdirSync(join(root, "ledger", D), { recursive: true }); writeFileSync(join(root, "ledger", D, name), content); };
const run = (...args) => spawnSync(process.execPath, [WORKER, ...args], { encoding: "utf8", timeout: 60_000 });

const base = mkdtempSync(join(tmpdir(), "pi-usage-ledger-worker-test-"));
try {
  const t1 = join(base, "t1"), t2 = join(base, "t2-missing");
  mkdirSync(t1);
  put(t1, "h_a.jsonl", rec(1) + rec(2));
  put(t1, "h_b.jsonl", rec(3) + rec(4) + rec(5));
  put(t1, "h_c.jsonl", rec(6));
  put(t1, "notes.txt", "not a ledger file");

  // W4 read one location: all ledger files for the day; unreadable entries reported, not fatal
  mkdirSync(join(t1, "ledger", D, "broken.jsonl"));
  const r = run("read", t1, D);
  eq("read exit code", r.status, 0);
  const out = JSON.parse(r.stdout);
  eq("W4 files read (.jsonl only)", out.files.map((f) => f.name).sort(), ["h_a.jsonl", "h_b.jsonl", "h_c.jsonl"]);
  eq("W4 content intact", out.files.find((f) => f.name === "h_c.jsonl").content, rec(6));
  eq("W4 unreadable entry reported", out.status, "error: 1 unreadable");
  eq("W4 missing location", JSON.parse(run("read", t2, D).stdout).status, "missing");

  // F1 a missing day folder is ok with no files; F2 a day folder that cannot be listed is an error
  eq("F1 missing day folder", JSON.parse(run("read", t1, "2020-01-01").stdout), { status: "ok", files: [] });
  writeFileSync(join(t1, "ledger", "2020-01-02"), "not a folder");
  eq("F2 unlistable day folder", JSON.parse(run("read", t1, "2020-01-02").stdout).status, "error: cannot list day folder (ENOTDIR)");

  // X1 unknown command is a usage error and writes nothing
  const x = run("unknown-cmd", join(base, "local"), "host", D);
  eq("X1 unknown command is a usage error", [x.status, x.stdout, /usage: pi-usage-ledger-worker\.mjs read <root> <day>$/m.test(x.stderr)], [2, "", true]);
  eq("X1 nothing written", existsSync(join(base, "local")), false);
} finally {
  rmSync(base, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${fail} failed`);
if (failures.length) { console.log("\nFAILURES:\n" + failures.join("\n")); process.exit(1); }
