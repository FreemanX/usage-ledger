/**
 * pi-usage-ledger: records the token usage of every pi model call, for later cost calculation.
 * pi only: no other app's usage is read or imported.
 *
 *   ~/.pi/pi-usage/ledger/<day>/<host>.jsonl   one line per model call; the file is named after the host that wrote it.
 *
 * - One file per machine per day: pi processes share the local file through
 *   single-write appends, which do not interleave on local disk.
 * - Each pi process records only its own calls: assistant responses (message_end, errored
 *   and aborted included), compactions (session_compact) and /tree branch summaries
 *   (session_tree). Any pi process that loads this extension appends to the same local
 *   ledger, and a fork's copied history fires no events, so nothing is counted twice.
 * - Days are calendar days in this machine's time zone, detected at runtime
 *   (Intl.DateTimeFormat().resolvedOptions().timeZone, which honours TZ). A record's day
 *   folder is fixed when it is written (each record also stores its `tz`); changing the
 *   zone later does not move old records.
 * - Cost: each record stores pi's own cost of the call (listCost: from pi's catalog and
 *   ~/.pi/agent/models.json) and the cost after the rules in ~/.pi/agent/pricing.json
 *   (lib/pricing.mjs; docs/pricing.md), fixed when the call is recorded. The message
 *   timestamp decides time-window rules. /usage recompute re-prices stored records.
 * - /usage [YYYY-MM-DD] computes a day's per-model totals, read-only, from the local
 *   ledger, read in a worker process (lib/pi-usage-ledger-worker.mjs) with a 20 s kill
 *   timeout so a hung filesystem never blocks the session. /usage pricing lists the
 *   prices of models you can use (Pi's resolved catalog, including models.json and tiers)
 *   and then any pricing.json rules and problems. A cancellable progress loader runs in
 *   the TUI. The result is a rendered Markdown entry in the transcript, not sent to the
 *   model; it names the time zone used. The report starts with this session's token cost
 *   (Pi's list cost across all entries in the session, matching the footer and /session).
 *
 * Known limits: cache-warming and pi.appendUsage() usage entries, tool-result nested
 * usage, and in-process extension calls (modelRegistry.complete / stream*) have no
 * ledger event and are not recorded in the daily ledger; compaction and branch-summary
 * calls are attributed to the session model.
 * Logic: lib/pi-usage-ledger.mjs, lib/pi-usage-ledger-worker.mjs, lib/pricing.mjs, lib/ledger-recompute.mjs.
 */

import { DynamicBorder, type ExtensionAPI, type ExtensionContext, getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import { type AutocompleteItem, CancellableLoader, Container, Markdown } from "@earendil-works/pi-tui";
import { execFile } from "node:child_process";
import { appendFileSync, mkdirSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { stageLib } from "./shared/load-lib.ts";

const SELF = fileURLToPath(import.meta.url);
const LIB = join(dirname(SELF), "lib");
const WORKER = join(LIB, "pi-usage-ledger-worker.mjs");
type Core = typeof import("./lib/pi-usage-ledger.mjs");
type PricingCore = typeof import("./lib/pricing.mjs");
type RecomputeCore = typeof import("./lib/ledger-recompute.mjs");

const HOME = homedir();
const HOME_PREFIX = HOME.endsWith(sep) ? HOME : HOME + sep;
const LOCAL = join(HOME, ".pi", "pi-usage");
const READ_TIMEOUT_MS = 20_000;
const HOST = hostname();
const tilde = (p: string) => (p === HOME || p.startsWith(HOME_PREFIX) ? "~" + p.slice(HOME.length) : p);

type CollectEvent = { type: "read"; result: ReadResult };

type ReadResult = { status: string; files: Array<{ name: string; content: string }> };

function workerErrorStatus(err: NodeJS.ErrnoException & { killed?: boolean }, aborted: boolean): string {
	if (aborted) return "cancelled";
	if (err.code === "ENOENT") return "error: node not found on PATH";
	if (err.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return "error: ledger exceeds read buffer";
	if (err.killed) return "unreachable (timed out)";
	return "unreachable (failed)";
}

/** Read one location's ledger for a day in a killable, cancellable worker. */
function readLocation(root: string, day: string, signal: AbortSignal): Promise<ReadResult> {
	return new Promise((resolve) => {
		// "node" on PATH, not process.execPath: pi itself may run under Bun or as a compiled binary.
		execFile("node", [WORKER, "read", root, day], { signal, timeout: READ_TIMEOUT_MS, killSignal: "SIGKILL", maxBuffer: 64 * 1024 * 1024 }, (err, stdout) => {
			if (err) return resolve({ status: workerErrorStatus(err, signal.aborted), files: [] });
			try {
				resolve(JSON.parse(stdout) as ReadResult);
			} catch {
				resolve({ status: "unreadable output", files: [] });
			}
		});
	});
}

function ledgerNote(): string {
	return "The ledger lives in ~/.pi/pi-usage.";
}

export default async function (pi: ExtensionAPI) {
	if (process.env.PI_USAGE_LEDGER === "0") return;
	const lib = stageLib(LIB);
	const [core, pricing, recompute] = await Promise.all([
		lib.load<Core>("pi-usage-ledger.mjs"),
		lib.load<PricingCore>("pricing.mjs"),
		lib.load<RecomputeCore>("ledger-recompute.mjs"),
	]);
	// The rules file is read per record but cached by mtime+size: an edit applies at once.
	const rules = () => pricing.loadPricing(pricing.pricingPath());

	const meta = (ctx: ExtensionContext) => ({
		sessionId: ctx.sessionManager.getSessionId(),
		sessionName: pi.getSessionName() ?? null,
		host: HOST,
		cwd: ctx.cwd,
		agent: "pi",
	});

	const save = (rec: ReturnType<Core["recordFromMessage"]>) => {
		if (!rec) return;
		try {
			const dir = join(LOCAL, "ledger", rec.day);
			mkdirSync(dir, { recursive: true });
			appendFileSync(join(dir, core.ledgerFileName(HOST)), JSON.stringify(rec) + "\n"); // one write: atomic append
		} catch (err) {
			console.error("[pi-usage-ledger] failed to write record:", err);
		}
	};

	/** The local read; its settlement is reported for the live status line. Costs are already in the records. */
	const collect = async (day: string, signal: AbortSignal, onEvent?: (e: CollectEvent) => void) => {
		const local = await readLocation(LOCAL, day, signal);
		onEvent?.({ type: "read", result: local });
		const { scope, sources } = core.sourcesReport([{ path: tilde(LOCAL), result: local }]);
		const merged = core.mergeLedgerFiles(local.files);
		return {
			rows: core.summarize(merged),
			scope,
			sources,
			localStatus: local.status,
			cancelled: signal.aborted,
			totalSessions: core.distinctSessions(merged),
		};
	};

	// A broken rule must not fail silently (the user would believe a discount applies).
	pi.on("session_start", (_event, ctx) => {
		const p = rules();
		if (!p.problems.length || !ctx.hasUI) return;
		const ignored = p.problems.filter((m) => m.endsWith(": ignored")).length;
		ctx.ui.notify(`pricing.json has problems${ignored ? ` (${ignored} rule(s) ignored, the others apply)` : ""}: /usage pricing shows them.`, "warning");
	});

	pi.on("message_end", (event, ctx) => save(core.recordFromMessage(event.message, meta(ctx), Date.now(), core.localTimeZone(), rules())));

	pi.on("session_compact", (event, ctx) =>
		save(core.recordFromSummaryEntry("compaction", event.compactionEntry, ctx.model, meta(ctx), Date.now(), core.localTimeZone(), rules())),
	);

	pi.on("session_tree", (event, ctx) =>
		save(core.recordFromSummaryEntry("branch_summary", event.summaryEntry, ctx.model, meta(ctx), Date.now(), core.localTimeZone(), rules())),
	);

	// TUI-only report: a custom entry (not in LLM context) rendered with pi's Markdown theme.
	pi.registerEntryRenderer("usage-report", (entry) => {
		const data = entry.data as { markdown?: string } | undefined;
		return new Markdown(data?.markdown ?? "", 1, 0, getMarkdownTheme());
	});

	const usableModels = (ctx: ExtensionContext) => {
		if (ctx.scopedModels.length) return ctx.scopedModels.map((s) => s.model);
		return ctx.modelRegistry.getAvailable();
	};

	pi.registerCommand("usage", {
		description: "this session's token cost, plus today's ledger; /usage pricing lists prices of models you can use; /usage recompute <YYYY-MM-DD | all> re-prices stored records",
		getArgumentCompletions: (prefix: string): AutocompleteItem[] | null => {
			const today = core.localDay(Date.now(), core.localTimeZone());
			const trimmed = prefix.trimStart();
			const recomputeMatch = /^recompute\s+(.*)$/i.exec(trimmed);
			const items: AutocompleteItem[] = recomputeMatch
				? [
						{ value: "recompute all", label: "recompute all", description: "Re-price all stored ledger days" },
						{ value: `recompute ${today}`, label: `recompute ${today}`, description: "Re-price today's ledger" },
					]
				: [
						{ value: "pricing", label: "pricing", description: "Show model prices and pricing.json rules" },
						{ value: "recompute ", label: "recompute <YYYY-MM-DD | all>", description: "Re-price stored ledger records" },
						{ value: today, label: today, description: "Show usage for today" },
					];
			const needle = recomputeMatch ? `recompute ${recomputeMatch[1].toLowerCase()}` : trimmed.toLowerCase();
			const matches = items.filter((item) => item.value.toLowerCase().startsWith(needle));
			return matches.length ? matches : null;
		},
		handler: async (args, ctx) => {
			const timeZone = core.localTimeZone(); // read per call: honours TZ
			const today = core.localDay(Date.now(), timeZone);
			const parsed = core.parseUsageArgs(args, today);
			if (parsed.kind === "invalid") {
				if (ctx.hasUI) ctx.ui.notify(`Usage: /usage [YYYY-MM-DD | pricing | recompute <YYYY-MM-DD | all>] - "${args.trim()}" is not one of those.`, "warning");
				return;
			}
			if (parsed.kind === "pricing") {
				const p = rules();
				const models = usableModels(ctx);
				const active = ctx.model ? { provider: ctx.model.provider, id: ctx.model.id } : undefined;
				const markdown = core.renderModelPrices(models, active) + "\n" + core.renderPricing({ ...p, path: tilde(p.path) }, pricing.describeRules(p));
				pi.appendEntry("usage-report", { markdown });
				return;
			}
			if (parsed.kind === "recompute") {
				const p = rules();
				try {
					const r = recompute.recomputeLedger({ root: LOCAL, scope: parsed.scope, pricing: p });
					const what = parsed.scope === "all" ? "all days" : parsed.scope;
					const md =
						`# pi usage recompute - ${what}\n\n` +
						`Re-priced with the current rules (${tilde(p.path)}${p.exists ? "" : ", none: pi's list prices"}): ` +
						`${r.days} day(s), ${r.files} file(s), ${r.records} record(s), ${r.changed} changed` +
						(r.skipped ? `, ${r.skipped} skipped (no stored list cost or invalid timestamp)` : "") +
						`.\n\n${r.backup ? `Originals: ${tilde(r.backup)}` : "Nothing changed, so no backup was needed."}\n` +
						(p.problems.length ? `\n${p.problems.length} rule problem(s): see /usage pricing.\n` : "");
					pi.appendEntry("usage-report", { markdown: md });
				} catch (err) {
					if (ctx.hasUI) ctx.ui.notify(`/usage recompute failed: ${(err as Error).message}`, "error");
				}
				return;
			}
			const day = parsed.day;
			type Result = Awaited<ReturnType<typeof collect>>;
			const result =
				ctx.mode === "tui"
					? await ctx.ui.custom<Result | null>((tui, theme, _kb, done) => {
							const container = new Container();
							container.addChild(new DynamicBorder((s) => theme.fg("accent", s)));
							const loader = new CancellableLoader(tui, (s) => theme.fg("accent", s), (s) => theme.fg("muted", s), `Computing pi token usage for ${day} (${timeZone}, local ledger)... (Esc to cancel)`);
							container.addChild(loader);
							container.addChild(new DynamicBorder((s) => theme.fg("accent", s)));
							const ac = new AbortController();
							let finished = false;
							const finish = (val: Result | null) => {
								if (finished) return;
								finished = true;
								loader.dispose();
								done(val);
							};
							let localRead: { pending: true } | ReadResult = { pending: true };
							const refresh = () => {
								loader.setMessage(core.usageStatusLine({ day, timeZone, local: localRead }));
							};
							loader.signal.addEventListener("abort", () => {
								ac.abort();
								finish(null);
							});
							refresh();
							void collect(day, ac.signal, (e) => {
								if (finished) return;
								localRead = e.result;
								refresh();
							}).then((r) => finish(r.cancelled ? null : r));
							return {
								render: (width: number) => container.render(width),
								invalidate: () => container.invalidate(),
								handleInput: (data: string) => {
									loader.handleInput(data);
									tui.requestRender();
								},
								dispose: () => {
									loader.dispose();
									if (!finished) {
										finished = true;
										ac.abort();
									}
								},
							};
						})
					: await collect(day, new AbortController().signal);
			if (!result) {
				if (ctx.hasUI) ctx.ui.notify("/usage cancelled", "info");
				return;
			}
			const session = core.renderSessionUsage(core.sessionUsage(ctx.sessionManager.getEntries()));
			const readFailed = result.localStatus !== "ok" && result.localStatus !== "missing";
			const markdown =
				session +
				"\n" +
				(result.rows.length
					? `${core.renderDaily(day, result.rows, result.scope, result.totalSessions, timeZone)}\n`
					: `${readFailed ? "Could not read pi usage" : "No pi usage recorded"} for ${day} (calendar day in ${timeZone}, ${result.scope}).\n`) +
				`\nSources: ${result.sources}\n\n${ledgerNote()}\n`;
			pi.appendEntry("usage-report", { markdown });
		},
	});
}
