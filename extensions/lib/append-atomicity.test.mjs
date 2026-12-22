/**
 * A2: several pi processes on this machine append records to the same local ledger file.
 * Checks that concurrent single-write appends (as the extension does) never interleave on the
 * filesystem holding ~/.pi/pi-usage. Run: node append-atomicity.test.mjs
 */
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const PROCS = 8, EACH = 300;
const dir = mkdtempSync(join(homedir(), ".pi-usage-ledger-append-test-")); // same filesystem as ~/.pi/pi-usage
const file = join(dir, "host.jsonl");
const writer = `
  const { appendFileSync } = require("node:fs");
  const pad = "x".repeat(300);
  for (let i = 0; i < ${EACH}; i++) appendFileSync(${JSON.stringify(file)}, JSON.stringify({ p: process.argv[1], i, pad }) + "\\n");
`;
try {
  await Promise.all(Array.from({ length: PROCS }, (_, p) =>
    new Promise((resolve) => spawn("node", ["-e", writer, String(p)]).on("exit", resolve))));
  const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
  let bad = 0;
  const seen = new Set();
  for (const l of lines) { try { const r = JSON.parse(l); seen.add(`${r.p}:${r.i}`); } catch { bad++; } }
  const ok = lines.length === PROCS * EACH && bad === 0 && seen.size === PROCS * EACH;
  console.log(`A2 ${ok ? "PASS" : "FAIL"}: ${lines.length} lines, ${bad} unparsable, ${seen.size} distinct records (want ${PROCS * EACH})`);
  process.exitCode = ok ? 0 : 1;
} finally {
  rmSync(dir, { recursive: true, force: true });
}
