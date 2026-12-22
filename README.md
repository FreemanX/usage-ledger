# Pi Usage Ledger

A Pi extension that records the token usage and estimated cost of every Pi model call in a local daily JSONL ledger. Inspect your session and daily totals with `/usage`, and optionally apply plan discounts, off-peak hours and promotions through pricing rules.

## What it does

- Records every Pi model call in a local ledger on your machine, so you can see where your tokens and estimated cost go.
- Adds `/usage` to Pi. It shows this session's token cost (Pi's list cost across all entries in the session, matching Pi's footer and `/session`) plus the day's per-model ledger totals (requests, sessions, tokens, `list cost`, `cost` and `rules`). The report is a rendered Markdown transcript entry, not sent to the model, and it names the time zone used and the ledger location.
- Optionally applies plan discounts, off-peak hours and promotions through `pricing.json` rules, on top of Pi's model catalog prices. `/usage pricing` shows resolved model prices and the rules, and `/usage recompute` re-prices stored records.
- Groups records by calendar day in the machine's time zone (it honours `TZ`).
- Safe across concurrent Pi sessions on the same machine via single-write appends.

## Install

```sh
pi install git:github.com/FreemanX/pi-usage-ledger
```

The package registers its extension through `pi.extensions` (`./extensions/pi-usage-ledger.ts`).

## Usage

![Real Pi TUI from a session with only pi-usage-ledger installed, showing an OK reply and then the /usage report: this session's token cost and the day's per-model ledger table](docs/screenshot.png)

A real Pi session with only `pi-usage-ledger` installed: one model call is recorded, then `/usage` shows the session token cost and the day's per-model ledger table.

The extension registers one slash command, `/usage`:

| Command | What it does |
|---|---|
| `/usage` | Shows this session's token cost plus today's per-model ledger totals. |
| `/usage YYYY-MM-DD` | Shows this session's token cost plus the ledger totals for that calendar day. |
| `/usage pricing` | Lists the prices of models you can use (Pi's resolved catalog, including `models.json` and tiers), then `pricing.json` rules, their combine mode and any problems. |
| `/usage recompute YYYY-MM-DD` | Re-prices the stored ledger records for one day with the current `pricing.json` rules. |
| `/usage recompute all` | Re-prices all stored ledger records with the current rules. |

Any other argument (including impossible calendar dates such as `2026-02-31`) shows the usage hint. `/usage pricing` and `recompute` are case-insensitive; a bare `/usage recompute` without a day or `all` is invalid. Tab completion suggests `pricing`, `recompute`, `recompute all`, and today's date.

### Report columns

The daily table has one row per `provider` + `model`, sorted by total tokens (highest first), plus a `total` row:

- `requests` and `sessions`: model calls and distinct session ids for that provider + model.
- `input`, `output`, `cache read`, `cache write`, `reasoning`, `total`: token counts. `reasoning` is included in `output`; `total` is `input + output + cache read + cache write`.
- `list cost`: Pi's price from its catalog and `models.json`.
- `cost`: the price after the `pricing.json` rules in force when each call was made.
- `rules`: each rule name and how many records it priced.

The footer shows the estimated cost, Pi's list price, savings when `list cost` is higher, and the ledger sources line. Small non-zero costs under `$0.01` keep up to 6 decimal places so tiny calls remain visible. Records written before pricing existed show `n/a` and are skipped by recompute.

### Ledger location

Records are stored per machine per day at:

```bash
~/.pi/pi-usage/ledger/<YYYY-MM-DD>/<host>.jsonl
```

Pi processes on the same machine share the local file. See [Design](#design) for the record format and how reads merge files.

### Recompute

`/usage recompute <YYYY-MM-DD | all>` re-prices stored assistant, compaction and branch-summary records with the current rules:

- Every file it changes is first copied, unchanged, to `~/.pi/pi-usage/backup/recompute-<time>/<day>/`.
- Each changed file is rewritten atomically (temp file + rename).
- Before the rename the file size is checked again; if another Pi process appended while recompute was running, the file is re-read and re-priced (up to 3 tries). If it keeps growing, the file is left unchanged and the command reports an error.
- If nothing changes, no backup is made.
- Run it when no Pi session is busy for a hard guarantee. The window between the last size check and the rename is small but not zero.
- Records without a stored `listCost` (written before pricing existed) or without a valid timestamp are skipped and counted.

## Requirements

- Pi coding agent. The extension imports the host packages `@earendil-works/pi-coding-agent` and `@earendil-works/pi-tui`.
- `node` on `PATH`: the extension runs `pi-usage-ledger-worker.mjs` with `node` (not the Pi executable path, because Pi may run under Bun or as a compiled binary), and the `pricing.mjs check` CLI also runs with Node. No other npm dependencies are declared.
- Write access to `~/.pi/pi-usage/` and optional read access to the agent directory for `pricing.json`.
- `extensions/shared/load-lib.ts` stages `lib/` in a per-user private temp directory (`0700`, verified with `process.getuid`) on POSIX so `/reload` picks up `.mjs` edits. Where `process.getuid` does not exist (such as Windows), it imports directly from `extensions/lib/` without staging (edits then require a Pi restart instead of `/reload`).
- The ledger append model assumes single-write appends on the local filesystem holding `~/.pi/pi-usage`.

## Configuration

### Pricing rules (`pricing.json`)

Pricing rules live in `~/.pi/agent/pricing.json`. When `PI_CODING_AGENT_DIR` (or `--agent-dir`) is set, the path is `$PI_CODING_AGENT_DIR/pricing.json` (leading `~` is expanded). Pi never reads this file. If it is missing, Pi's own prices apply unchanged. Edits apply without a restart (the file is cached by modification time and size).

The full reference with examples is in [docs/pricing.md](docs/pricing.md). Rules build on Pi's base prices, which come from Pi's model catalog and `~/.pi/agent/models.json` (`cost` and `modelOverrides`).

```json
{
  "combine": "first",
  "providers": {
    "<pi provider name>": {
      "rules": [
        { "name": "team plan", "multiplier": 0.8 },
        {
          "name": "off-peak",
          "models": ["claude-*"],
          "timeZone": "America/Los_Angeles",
          "window": { "from": "22:00", "to": "06:00", "days": ["mon", "tue", "wed", "thu", "fri"] },
          "multiplier": { "output": 0.5 }
        }
      ]
    }
  }
}
```

- `combine` (optional, default `"first"`): when several rules match a call, `"first"` applies only the first matching rule; `"multiply"` applies every matching rule. Under `"multiply"`, the first matching `rates` rule sets the base prices, then every matching `multiplier` multiplies them.
- `providers` is keyed by Pi's provider name (the first column of `pi --list-models`), case-insensitive. `rules` are tried in the order written.
- A rule needs a `name` and exactly one of `multiplier` or `rates`:
  - `multiplier`: a number, or an object with optional `input`, `output`, `cacheRead`, `cacheWrite` parts (missing parts stay at 1). `0.6` is 40 % off; `0` is free. This covers plan discounts and time-based discounts.
  - `rates`: replaces Pi's prices with `{ input, output, cacheRead, cacheWrite }` in USD per 1M tokens (all four required). 1-hour cache writes cost 2 x `input`, as in Pi; tiers do not apply. This covers promotions with their own prices.
- `models` (optional): model ids or globs; `*` is the only wildcard, case-insensitive, the whole id must match. Default: every model of the provider.
- `timeZone` (required with `window` or `dates`): IANA zone the provider states its hours in, such as `America/Los_Angeles`, `Asia/Shanghai` or `UTC`. There is no default.
- `window` (optional): daily hours `{ "from": "HH:MM", "to": "HH:MM", "days": [...] }` in 24-hour clock in the rule's `timeZone`. `from` is inclusive and `to` is exclusive. If `to` is earlier than `from`, the window crosses midnight. `days` (`sun`, `mon`, `tue`, `wed`, `thu`, `fri`, `sat`) names the day the window starts.
- `dates` (optional): `{ "from": "YYYY-MM-DD", "to": "YYYY-MM-DD" }`, either end optional, both inclusive, in the rule's `timeZone`. With both `window` and `dates`, both must hold.
- A rule with neither `window` nor `dates` always applies (a plan discount). Off-peak rules combine `window` with `timeZone`; promotions use `dates` with `multiplier` or `rates`.

The call's time is the message timestamp, converted into the rule's `timeZone`, so daylight saving time is handled by the zone. Rules are applied when a call is recorded; changing `pricing.json` later does not change past days until `/usage recompute` runs. `/usage pricing` shows each rule, whether it is active now, and any problems.

Providers that report only a total with no per-part split (for example OpenRouter) have no parts to adjust: only a plain-number `multiplier` scales the total; per-part multipliers and `rates` are skipped.

A rule with a mistake is ignored and the others still apply. Unknown keys are mistakes too. Problems are reported by a warning at session start, in `/usage pricing`, and by the check CLI (exit 0 when clean):

```sh
node ~/.pi/agent/git/github.com/FreemanX/pi-usage-ledger/extensions/lib/pricing.mjs check [pricing.json]
```

(If installed from npm instead of git, the path is `~/.pi/agent/npm/node_modules/pi-usage-ledger/extensions/lib/pricing.mjs`.)

### Environment variables

- `PI_CODING_AGENT_DIR`: agent directory used for `pricing.json` instead of `~/.pi/agent` (also set by Pi's `--agent-dir`; leading `~` is expanded).
- `PI_USAGE_LEDGER=0`: disables the extension on load.
- `TZ`: the local calendar day and stored `tz` follow the runtime time zone.

## Design

![Architecture](docs/architecture.svg)

### How calls are recorded

- Records every Pi model call from session events: assistant responses on `message_end` (errored and aborted calls included), compactions on `session_compact`, and `/tree` branch summaries on `session_tree`. Compaction and branch-summary calls use the session model.
- Groups records by calendar day in the machine's time zone, detected at runtime with `Intl.DateTimeFormat().resolvedOptions().timeZone` (it honours `TZ`). The day folder and stored `tz` are fixed when a record is written.
- Applies optional price rules from `~/.pi/agent/pricing.json` through `extensions/lib/pricing.mjs`. `/usage pricing` lists model prices plus the rules, and `/usage recompute` re-prices stored records with backups.
- Adds `/usage` reports to Pi. The result is a rendered Markdown transcript entry (`usage-report`), not sent to the model. It starts with this session's token cost (Pi's list cost across all entries in the session, matching Pi's footer and `/session`) and then shows the day's per-model table with requests, sessions, tokens, `list cost`, `cost` and `rules`. It names the time zone used and the ledger location.
- Reads the local ledger in a separate `node` worker (`extensions/lib/pi-usage-ledger-worker.mjs`) with a 20 s kill timeout, so a hung filesystem does not block the session. In the TUI a cancellable progress loader shows the read status; Esc cancels.
- Any Pi process that loads this extension appends directly to the same daily ledger file; a fork's copied history fires no events, so nothing is counted twice.

### Files and modules

- `extensions/pi-usage-ledger.ts`: Pi extension entry point and `/usage` command.
- `extensions/shared/load-lib.ts`: stages `lib/` in a private temp directory on POSIX for `/reload`, or imports directly where `process.getuid` is unavailable.
- `extensions/lib/pi-usage-ledger.mjs`: ledger and report logic.
- `extensions/lib/pi-usage-ledger-worker.mjs`: reads the local ledger in a separate `node` process.
- `extensions/lib/ledger-recompute.mjs`: backup and atomic rewrite for `/usage recompute`.
- `extensions/lib/pricing.mjs`: pricing rules and the `check` CLI.
- `docs/pricing.md`, `docs/architecture.svg`, `docs/screenshot.png`: pricing reference and visuals.
- Tests (`npm test`): `extensions/lib/pricing.test.mjs`, `pi-usage-ledger.test.mjs`, `pi-usage-ledger-worker.test.mjs`, `append-atomicity.test.mjs`, and `extensions/pi-usage-ledger.test.mjs`.

### Ledger format

- Writes one JSON line per model call. Fields include token counts (`input`, `output`, `cacheRead`, `cacheWrite`, `cacheWrite1h`, `reasoning`), Pi's list cost, the cost after pricing rules, the rule names that priced the call, `stopReason`, and session metadata (`sessionId`, `sessionName`, `host`, `cwd`, `agent`, `ts`, `day`, `tz`).
- Records are stored per machine per day at `~/.pi/pi-usage/ledger/<YYYY-MM-DD>/<host>.jsonl`. There is one JSON object per line, appended with a single write per record. Pi processes on the same machine share the local file; reads merge the `.jsonl` files for the day, keep the largest read of each file name, and ignore torn lines and records whose `kind` is not `assistant`, `compaction` or `branch_summary`.

### Limits

- Estimates only: token counts times unit prices (or your rules). Cost is not your bill. Flat-fee subscriptions are not modelled.
- `# This session` shows Pi's list cost (before `pricing.json` rules) across all entries in the current session, including `toolResult.usage` and `usage` entries; the daily ledger applies `pricing.json` rules to `assistant`, `compaction` and `branch_summary` calls.
- Cache-warming and `pi.appendUsage()` usage entries, nested `toolResult.usage`, and in-process model calls made by extensions (`modelRegistry.complete` / `modelRegistry.stream*`) have no ledger event and are not recorded in the daily ledger.
- Compaction and branch-summary calls are attributed to the session model.
- Records written before pricing existed show `n/a` cost and cannot be re-priced.
- Time-window rules use the message timestamp; a request that starts before a boundary and ends after it is priced at its message time.
- A hung filesystem read is stopped by the 20 s worker timeout and reported as an unreachable source; the ledger is not read further for that report.
- Recompute's last size check and rename are not atomic with other Pi processes appending to today's file; run it when no session is busy for a hard guarantee.
- Invalid pricing rules are ignored, never fatal; review the problems reported by `/usage pricing` or the check CLI.

## License

MIT. See [LICENSE](LICENSE).
