/**
 * pi-usage-ledger worker: ledger reads happen here, in a separate node process the
 * extension runs with a kill timeout (execFile `timeout`), so a hung filesystem can
 * never block a pi session.
 *
 *   node pi-usage-ledger-worker.mjs read <root> <day>
 *       print {status, files: [{name, content}]} for one location's ledger/<day>
 *
 * Tests: node pi-usage-ledger-worker.test.mjs
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const isDir = (p) => { try { return statSync(p).isDirectory(); } catch { return false; } };

/**
 * Regular files in dir, plus a count of .jsonl names that are not files.
 * A missing dir has no files; any other listing failure is returned as `listError`.
 */
function statDir(dir) {
  const files = [];
  let odd = 0;
  let names = [];
  try { names = readdirSync(dir); } catch (err) { return { files, odd, listError: err.code === "ENOENT" ? null : (err.code ?? err.message) }; }
  for (const name of names) {
    try {
      const st = statSync(join(dir, name));
      if (st.isFile()) files.push(name);
      else if (name.endsWith(".jsonl")) odd++;
    } catch { /* vanished between readdir and stat */ }
  }
  return { files, odd };
}

function read(root, day) {
  if (!isDir(root)) return { status: "missing", files: [] };
  const dir = join(root, "ledger", day);
  const { files: listed, odd, listError } = statDir(dir);
  if (listError) return { status: `error: cannot list day folder (${listError})`, files: [] };
  const files = [];
  let unreadable = odd;
  for (const name of listed.filter((n) => n.endsWith(".jsonl"))) {
    try { files.push({ name, content: readFileSync(join(dir, name), "utf8") }); }
    catch { unreadable++; }
  }
  return { status: unreadable ? `error: ${unreadable} unreadable` : "ok", files };
}

const [cmd, ...args] = process.argv.slice(2);
if (cmd === "read" && args.length === 2) process.stdout.write(JSON.stringify(read(args[0], args[1])));
else {
  console.error("usage: pi-usage-ledger-worker.mjs read <root> <day>");
  process.exit(2);
}
