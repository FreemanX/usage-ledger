# Pricing: what a pi call costs you

pi already prices every model call. This extension adds **price rules** on top, for what pi's list
prices do not know: plan discounts, off-peak hours, promotions (`extensions/lib/pricing.mjs`).

All costs are estimates in US dollars: tokens times unit prices. They are not your bill.

## 1. Base prices: pi's own

For each call pi multiplies the token counts the provider reports by the model's prices, in
USD per 1 million tokens, and stores the result with the message:

    input       = input tokens       x cost.input
    output      = output tokens      x cost.output
    cacheRead   = cache-read tokens  x cost.cacheRead
    cacheWrite  = 5-min cache writes x cost.cacheWrite  +  1-hour cache writes x cost.input x 2

With `cost.tiers`, the tier with the highest `inputTokensAbove` below the request's input
(input + cache read + cache write) prices the whole request. For OpenRouter, pi takes the
total the provider reports.

The prices come from pi's model catalog. To change a model's base price, or give a price to a
model that has none, use pi's own file `~/.pi/agent/models.json` (pi's models documentation,
"Model overrides"):

```json
{
  "providers": {
    "anthropic": {
      "modelOverrides": {
        "claude-opus-4-8": { "cost": { "input": 4, "output": 20 } }
      }
    }
  }
}
```

`cost` fields merge one by one: here only input and output change. A custom model sets `cost`
(input, output, cacheRead, cacheWrite, all required) on its own entry. pi reads models.json when
it starts and again when you open `/model`.

Use models.json for a price that is simply different. Use `pricing.json` (below) for a price
that depends on when you call, or that you want to see next to the list price.

## 2. The rules file: ~/.pi/agent/pricing.json

Owned by this extension: pi never reads it, so a mistake here cannot break pi. (With `PI_CODING_AGENT_DIR`
or `--agent-dir` set, it is `$PI_CODING_AGENT_DIR/pricing.json`; leading `~` is expanded.) No file means no rules: pi's prices apply
unchanged. Edits apply without a restart.

```json
{
  "combine": "first",
  "providers": {
    "<pi provider name>": {
      "rules": [ { "name": "...", "...": "..." } ]
    }
  }
}
```

- `combine` (optional, default `"first"`): what happens when several rules match a call
  (section 4).
- `providers`: keyed by **pi's provider name**, the first column of `pi --list-models`
  (`anthropic`, `openai`, `google`, `openrouter`, ...). Case does not matter; duplicate
  provider keys differing only in case are reported as a problem.
- `rules`: tried in the order written.
- `$comment` / `_comment` (optional): ignored top-level keys for notes.

### A rule

| key | required | meaning |
|---|---|---|
| `name` | yes | Shown in `/usage` and stored with each call it priced. |
| `models` | no | Model ids or globs (`*` is the only wildcard; case-insensitive; the whole id must match), e.g. `["claude-opus-*"]`. Default: every model of the provider. |
| `timeZone` | with `window` or `dates` | IANA zone the provider states its hours in, e.g. `America/Los_Angeles`, `Asia/Shanghai`, `UTC`. There is no default: you say which clock the hours are on. |
| `window` | no | Daily hours: `{ "from": "HH:MM", "to": "HH:MM", "days": [...] }`, 24-hour clock in `timeZone`. |
| `dates` | no | Calendar dates: `{ "from": "YYYY-MM-DD", "to": "YYYY-MM-DD" }`, either end optional, both inclusive, in `timeZone`. |
| `multiplier` | one of these two | A number (every part), or `{ "input": n, "output": n, "cacheRead": n, "cacheWrite": n }` (parts left out stay at 1). `0.6` = 40 % off; `0` = free. |
| `rates` | one of these two | Replaces pi's prices: `{ "input", "output", "cacheRead", "cacheWrite" }`, all four, USD per 1M tokens. 1-hour cache writes cost 2 x `input`, as in pi. Tiers do not apply. |

A rule with neither `window` nor `dates` always applies (a plan discount).

### Time windows and time zones

The call's time is the **message timestamp**. It is converted into the rule's `timeZone`, so
the rule works the same wherever you are. An Australian user calling a US provider whose
off-peak is 21:00-06:00 Pacific writes:

```json
{ "name": "off-peak", "timeZone": "America/Los_Angeles",
  "window": { "from": "21:00", "to": "06:00" }, "multiplier": 0.5 }
```

At 16:00 in Sydney in November (21:00 the day before in Los Angeles) the call is in the window;
at 15:00 (20:00 in Los Angeles) it is not.
Daylight saving time is handled by the zone: the window stays 21:00-06:00 on the provider's
clock all year.

- `from` is inside the window, `to` is not: 21:00:00 is in, 06:00:00 is out.
- `to` earlier than `from` crosses midnight (21:00-06:00). `from` equal to `to` is refused;
  for all day, leave `window` out.
- `days` (`sun`, `mon`, `tue`, `wed`, `thu`, `fri`, `sat`) names the day the window **starts**.
  With 21:00-06:00 and `["fri"]`, Friday 22:00 and Saturday 03:00 are in; Friday 03:00 is not
  (that window started on Thursday).
- `dates` and `window` together: both must hold.

## 3. What a rule does to a call

The parts of pi's price (input, output, cache read, cache write) are adjusted, then added up.

- `multiplier: 0.5`: every part at half price.
- `multiplier: { "output": 0.4 }`: output at 40 % of list, the rest unchanged.
- `rates`: the parts are recomputed from the tokens with these prices instead of pi's.

When only a total is known (the provider reported it, as OpenRouter does, or the usage carries
no per-part split), there are no parts to adjust: a plain-number `multiplier` scales the total;
per-part multipliers and `rates` are skipped.

## 4. When several rules match: `combine`

- `"first"` (default): the **first** matching rule in the provider's list applies, and only
  it. Put the most specific rule first.
- `"multiply"`: every matching rule applies. If one or more `rates` rules match, the first of
  them sets the base prices; then every matching `multiplier` multiplies.

Worked example: a plan at 20 % off (`multiplier: 0.8`) and off-peak at half price
(`multiplier: 0.5`), both matching a call whose list price is $1.00:

| combine | rules order | cost |
|---|---|---|
| `first` | plan, off-peak | $0.80 (only the plan) |
| `first` | off-peak, plan | $0.50 (only off-peak) |
| `multiply` | either | $0.40 (0.8 x 0.5) |

Check what your provider does: some discounts stack, some do not.

## 5. Where the rules apply, and when they are fixed

- **`/usage` daily ledger**: each call is priced **when it is recorded**, and the ledger keeps
  the list cost, the cost after rules, and the names of the rules that priced it. Changing
  `pricing.json` later does not change past days until you run `/usage recompute`. The daily
  table shows both columns, `list cost` and `cost`, and which rules priced how many calls.
- **`# This session` and Pi's built-in footer**: show Pi's list cost from the session's
  stored usage entries (before `pricing.json` rules).

### Commands

- `/usage pricing`: the resolved prices of models you can use (from Pi's catalog and
  `models.json`, including tiers), then the rules file, the combine mode, each rule (models,
  when, effect, whether it is active right now) and any problems.
- `/usage recompute <YYYY-MM-DD | all>`: re-price stored calls with the current rules.
  - Every file it changes is first copied, unchanged, to
    `~/.pi/pi-usage/backup/recompute-<time>/<day>/`.
  - Calls recorded before pricing existed (no stored list cost) or without a valid timestamp
    are skipped and counted.
  - Run it when no pi session is busy. Other pi processes append to today's file while you
    work; recompute re-reads a file that grew, but the window between its last check and the
    rename is not zero.

## 6. Mistakes

A rule with a mistake is **ignored**, and the others still apply. The mistakes are reported:
once when a session starts (a warning), in `/usage pricing`, and by the check below. Unknown
keys (at the top level, in a provider block, or inside a rule) are mistakes too, so a typo such
as `"multipler"` or a misplaced `"combine"` cannot fail silently.

Check the file from a shell (exit 0 when it is clean):

    node ~/.pi/agent/git/github.com/FreemanX/pi-usage-ledger/extensions/lib/pricing.mjs check

(If installed from npm instead of git, use `~/.pi/agent/npm/node_modules/pi-usage-ledger/extensions/lib/pricing.mjs`.)

## 7. Examples

Plan discount, every Anthropic model, always:

```json
{ "providers": { "anthropic": { "rules": [
  { "name": "team plan", "multiplier": 0.8 }
] } } }
```

Off-peak on the provider's clock, weekdays only, output and input only:

```json
{ "providers": { "deepseek": { "rules": [
  { "name": "off-peak", "models": ["deepseek-*"], "timeZone": "UTC",
    "window": { "from": "16:30", "to": "00:30", "days": ["mon", "tue", "wed", "thu", "fri"] },
    "multiplier": { "input": 0.5, "output": 0.5 } }
] } } }
```

A promotion with its own prices for December:

```json
{ "providers": { "openai": { "rules": [
  { "name": "december promo", "models": ["gpt-*-mini"], "timeZone": "America/Los_Angeles",
    "dates": { "from": "2026-12-01", "to": "2026-12-31" },
    "rates": { "input": 0.1, "output": 0.4, "cacheRead": 0.01, "cacheWrite": 0.1 } }
] } } }
```

Stacked: plan everywhere plus off-peak on top:

```json
{ "combine": "multiply", "providers": { "anthropic": { "rules": [
  { "name": "team plan", "multiplier": 0.8 },
  { "name": "off-peak", "timeZone": "America/Los_Angeles",
    "window": { "from": "22:00", "to": "06:00" }, "multiplier": 0.5 }
] } } }
```

## 8. Limits

- Estimates only: list price (or your rule) times tokens.
- Subscriptions with a flat fee are not modelled: calls are still priced, for your reference.
- The message timestamp decides the window. A request that starts before a boundary and ends
  after it is priced at its message time.
- Ledger records written before pricing existed show `n/a` cost and cannot be re-priced.
