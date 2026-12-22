# Changelog

## [1.0.0] - 2026-12-19

- Initial release of `pi-usage-ledger`:
  - Records Pi assistant responses, compactions, and `/tree` branch summaries to a local daily JSONL ledger (`~/.pi/pi-usage/ledger/<YYYY-MM-DD>/<host>.jsonl`).
  - Adds `/usage [YYYY-MM-DD]`, `/usage pricing`, and `/usage recompute <YYYY-MM-DD | all>` with argument autocomplete.
  - Supports optional `pricing.json` discount, off-peak time-window, date-range, and custom rate rules with a standalone `pricing.mjs check` CLI.
  - Reads the ledger in a cancellable, 20 s timeout worker process and backs up files before atomic recompute rewrites.
