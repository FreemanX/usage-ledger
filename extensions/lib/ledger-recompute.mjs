/**
 * /usage recompute: re-price stored ledger records with the current pricing.json rules.
 * The only code that rewrites ledger history. Tests: node pi-usage-ledger.test.mjs
 *
 * - Backup first: every file it changes is copied, unchanged, to
 *   <root>/backup/recompute-<stamp>/<day>/<file> before it is rewritten.
 * - Each file is rewritten atomically (temp file + rename).
 * - Live appends: pi processes append to today's file at any time. Before the rename the file
 *   is checked again; if it grew, the new content is re-read and re-priced (up to 3 times). The
 *   window between that last check and the rename is tiny but not zero: run recompute when no
 *   pi session is busy if you need a hard guarantee.
 */
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { repriceText } from "./pi-usage-ledger.mjs";

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const isDir = (p) => { try { return statSync(p).isDirectory(); } catch { return false; } };
const isFile = (p) => { try { return statSync(p).isFile(); } catch { return false; } };

/** scope: "all" or a "YYYY-MM-DD" day. Returns { days, files, records, changed, skipped, backup }. */
export function recomputeLedger({ root, scope, pricing, stamp = new Date().toISOString().replace(/[:.]/g, "-") }) {
  const ledger = join(root, "ledger");
  const days = scope === "all"
    ? (isDir(ledger) ? readdirSync(ledger).filter((d) => DAY.test(d) && isDir(join(ledger, d))).sort() : [])
    : (isDir(join(ledger, scope)) ? [scope] : []);
  const backup = join(root, "backup", `recompute-${stamp}`);
  const total = { days: days.length, files: 0, records: 0, changed: 0, skipped: 0, backup: null };
  for (const day of days) {
    const dayDir = join(ledger, day);
    for (const name of readdirSync(dayDir).filter((n) => n.endsWith(".jsonl") && isFile(join(dayDir, n))).sort()) {
      const file = join(dayDir, name);
      total.files++;
      let result = null;
      const temp = `${file}.recompute-${process.pid}.tmp`;
      try {
        for (let attempt = 0; attempt < 3; attempt++) {
          const before = statSync(file).size;
          const text = readFileSync(file, "utf8");
          const r = repriceText(text, pricing);
          if (!r.changed) { result = r; break; }
          if (!total.backup) total.backup = backup;
          const kept = join(backup, day, name);
          if (!existsSync(kept)) {
            mkdirSync(join(backup, day), { recursive: true });
            copyFileSync(file, kept);
          }
          writeFileSync(temp, r.text);
          if (statSync(file).size !== before) continue; // a pi process appended: re-read and redo
          renameSync(temp, file);
          result = r;
          break;
        }
        if (!result) {
          throw new Error(`${file} kept growing during recompute; it is unchanged (nothing lost), try again`);
        }
      } finally {
        rmSync(temp, { force: true });
      }
      total.records += result.records;
      total.changed += result.changed;
      total.skipped += result.skipped;
    }
  }
  return total;
}
