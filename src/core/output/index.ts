/**
 * Output channel (out object) for command handlers.
 *
 * Provides a structured output abstraction that handlers use instead of
 * raw `console.log`. The channel respects TTY vs piped contexts and
 * supports verbosity levels (quiet mode suppresses `info`).
 *
 * The {@linkcode Out} interface (the contract handlers depend on) lives in
 * `src/core/schema/command.ts`. This module provides the implementation.
 *
 * @module dreamcli/core/output
 */

import type { Colors } from 'ansispeck';
import { createColors, isColorSupported } from 'ansispeck';
import { padEnd, visibleWidth } from '#internals/core/help/ansi.ts';
import { includesBeforeSeparator } from '#internals/core/parse/argv-boundaries.ts';
import type {
	ActivityEvent,
	ProgressHandle,
	ProgressOptions,
	SpinnerHandle,
	SpinnerOptions,
	TableColumn,
	TableOptions,
} from '#internals/core/schema/activity.ts';
import type { Out } from '#internals/core/schema/command.ts';
import { outBrand } from '#internals/core/schema/command.ts';
import type { TerminalSize } from '#internals/runtime/adapter.ts';
import { CaptureProgressHandle, CaptureSpinnerHandle } from './activity.ts';
import { ActivityBlock } from './activity-block.ts';
import { bindMethods } from './bind.ts';
import type { OutputPolicy, Verbosity } from './contracts.ts';
import {
	resolveOutputPolicy,
	resolveProgressPolicy,
	resolveSpinnerPolicy,
	resolveTableFormat,
	resolveTableTextStream,
	resolveTextStream,
	shouldEmitInfo,
} from './contracts.ts';
import { formatDisplayValue } from './display-value.ts';
import { colorJson } from './json.ts';
import {
	createProgressHandleFromPolicy,
	createSpinnerHandleFromPolicy,
	resolveWriterForStream,
} from './renderers.ts';
import type { WriteFn } from './writer.ts';
import { writeLine } from './writer.ts';

// --- Options

/**
 * Configuration for creating an output channel.
 *
 * Every field is optional — sensible defaults are applied when omitted.
 */
interface OutputOptions {
	/**
	 * Writer for stdout-bound messages (`log`, `info`, `json`).
	 * Defaults to `process.stdout.write` when running in Node/Bun.
	 */
	readonly stdout?: WriteFn;

	/**
	 * Writer for stderr-bound messages (`warn`, `error`).
	 * In JSON mode, `log` and `info` are also redirected here so that
	 * stdout contains only structured JSON output.
	 * Defaults to `process.stderr.write` when running in Node/Bun.
	 */
	readonly stderr?: WriteFn;

	/**
	 * Whether stdout is connected to a TTY.
	 * When `false`, output may omit ANSI codes and decorations.
	 * Defaults to `false` (safe default — non-TTY until proven otherwise).
	 */
	readonly isTTY?: boolean;

	/** Terminal dimensions captured on the output channel for custom rendering. */
	readonly terminalSize?: TerminalSize;

	/**
	 * Read the terminal's current dimensions before concurrent activity redraws.
	 * `.run()` supplies the runtime adapter's getter. Without usable dimensions,
	 * concurrent activities emit static start and completion messages.
	 */
	readonly getTerminalSize?: () => TerminalSize | undefined;

	/**
	 * Verbosity level.
	 * - `'normal'` (default) — emit all messages
	 * - `'quiet'` — suppress `info` messages
	 */
	readonly verbosity?: Verbosity;

	/**
	 * Enable JSON output mode.
	 *
	 * When `true`, `log` and `info` messages are redirected to stderr
	 * so that stdout is reserved exclusively for structured `json()` output.
	 * `warn` and `error` continue to write to stderr as normal.
	 *
	 * @defaultValue `false`
	 */
	readonly jsonMode?: boolean;

	/**
	 * Explicitly enable or disable ANSI colors on `out.color`.
	 *
	 * When set, this wins over the auto-gate — use it to force colors in
	 * captured test output or when embedding into a host that manages its
	 * own color policy.
	 *
	 * @defaultValue auto — enabled when `isTTY` is `true`, `jsonMode` is
	 *   `false`, and the environment supports color (`NO_COLOR`,
	 *   `FORCE_COLOR`, `--no-color`, `--color`, `CI` are respected).
	 */
	readonly color?: boolean;

	/**
	 * Resolved OSC 8 hyperlink support for `out.isHyperlinkSupported`.
	 *
	 * When set, this wins over the `isTTY` fallback. Callers pass the
	 * `NO_HYPERLINKS`/`FORCE_HYPERLINKS` (and `--no-hyperlinks`/`--hyperlinks`)
	 * decision here via {@linkcode resolveHyperlinkOverride}, keeping `process`
	 * access out of the output layer.
	 *
	 * @defaultValue `isTTY`
	 */
	readonly hyperlinks?: boolean;
}

// --- Resolved options (all fields required, filled from defaults)

/** Output options after defaults have been applied. */
interface ResolvedOutputOptions {
	readonly getTerminalSize?: () => TerminalSize | undefined;
	readonly terminalSize?: TerminalSize;
	readonly stdout: WriteFn;
	readonly stderr: WriteFn;
	readonly isTTY: boolean;
	readonly verbosity: Verbosity;
	readonly jsonMode: boolean;
	readonly color: boolean;
	readonly isHyperlinkSupported: boolean;
}

/**
 * A noop writer used as fallback when no writer is provided and
 * platform defaults aren't available. Silently discards output.
 */
const noopWrite: WriteFn = () => {};

const requestedExitCodes = new WeakMap<Out, number>();

function validateExitCode(code: number): number {
	if (!Number.isInteger(code) || code < 0 || code > 255) {
		throw new RangeError('Exit code must be an integer from 0 to 255');
	}
	return code;
}

/** Store the exit code requested through an output channel. @internal */
function setRequestedExitCode(out: Out, code: number): void {
	requestedExitCodes.set(out, validateExitCode(code));
}

/** Read the exit code requested through an output channel. @internal */
function getRequestedExitCode(out: Out): number | undefined {
	return requestedExitCodes.get(out);
}

/** Clear a previously requested exit code from an output channel. @internal */
function clearRequestedExitCode(out: Out): void {
	requestedExitCodes.delete(out);
}

/**
 * Forced hyperlink decision from the `--no-hyperlinks`/`--hyperlinks` argv
 * flags, then `NO_HYPERLINKS`, then `FORCE_HYPERLINKS`; `undefined` when unset.
 *
 * Pure over its inputs — callers pass the adapter's `env`/`argv` so the
 * output layer never touches `process` directly.
 *
 * @see https://no-hyperlinks.org/
 */
function resolveHyperlinkOverride(
	env: Readonly<Record<string, string | undefined>>,
	argv: readonly string[],
): boolean | undefined {
	if (includesBeforeSeparator(argv, '--no-hyperlinks')) return false;
	if (includesBeforeSeparator(argv, '--hyperlinks')) return true;
	if (env.NO_HYPERLINKS) return false;
	if (env.FORCE_HYPERLINKS) return true;
	return undefined;
}

/** Merge user-supplied options with defaults. */
function resolveOptions(options?: OutputOptions): ResolvedOutputOptions {
	const isTTY = options?.isTTY ?? false;
	const jsonMode = options?.jsonMode ?? false;
	const terminalSize =
		options?.terminalSize === undefined ? undefined : { ...options.terminalSize };
	return {
		...(options?.getTerminalSize !== undefined ? { getTerminalSize: options.getTerminalSize } : {}),
		...(terminalSize !== undefined ? { terminalSize } : {}),
		stdout: options?.stdout ?? noopWrite,
		stderr: options?.stderr ?? noopWrite,
		isTTY,
		verbosity: options?.verbosity ?? 'normal',
		jsonMode,
		// Explicit `color` wins; otherwise gate on TTY, JSON mode, and
		// environment support (NO_COLOR/FORCE_COLOR/--no-color/--color/CI).
		color: options?.color ?? (isTTY && !jsonMode && isColorSupported),
		// Explicit `hyperlinks` (the caller-resolved env/argv override) wins;
		// otherwise fall back to TTY.
		isHyperlinkSupported: options?.hyperlinks ?? isTTY,
	};
}

// --- OutputChannel — the concrete Out implementation

/**
 * Concrete implementation of the {@linkcode Out} interface.
 *
 * Routes messages to the appropriate writer (stdout vs stderr) and
 * respects the configured verbosity level.
 *
 * Handlers interact with this via the {@linkcode Out} interface — they never see
 * {@linkcode OutputChannel} directly, which keeps the coupling minimal.
 * Prefer {@link createOutput} unless you are extending the output layer.
 *
 * @internal
 */
class OutputChannel implements Out {
	declare readonly [outBrand]: never;

	/** @internal Resolved configuration. */
	readonly options: ResolvedOutputOptions;

	/** Semantic output policy snapshot shared by routing helpers. */
	readonly policy: OutputPolicy;

	/** Whether JSON output mode is active. */
	readonly jsonMode: boolean;

	/** Active verbosity level for informational output and activity rendering. */
	readonly verbosity: Verbosity;

	/**
	 * Whether stdout is connected to a TTY.
	 *
	 * When `jsonMode` is active, this reflects the underlying TTY status
	 * but decorative output should still be suppressed (jsonMode takes
	 * precedence).
	 */
	readonly isTTY: boolean;

	/** Terminal dimensions available when this channel was created. */
	readonly terminalSize: TerminalSize | undefined;

	/**
	 * Context-aware ANSI color palette.
	 *
	 * Enabled per the resolved `color` option — identity functions when
	 * colors are off, so handlers can style unconditionally.
	 */
	readonly color: Colors;

	/**
	 * Whether OSC 8 hyperlinks should be emitted for this channel.
	 *
	 * Honors `NO_HYPERLINKS`/`FORCE_HYPERLINKS` and the
	 * `--no-hyperlinks`/`--hyperlinks` argv flags, falling back to `isTTY`.
	 */
	readonly isHyperlinkSupported: boolean;

	private readonly activityWrite: WriteFn;

	constructor(options: ResolvedOutputOptions) {
		this.activityWrite = options.stderr;
		this.options = {
			...options,
			stdout: (text) => this.writeMessage(options.stdout, text),
			stderr: (text) => this.writeMessage(options.stderr, text),
		};
		this.policy = resolveOutputPolicy(options);
		this.jsonMode = options.jsonMode;
		this.verbosity = this.policy.verbosity;
		this.isTTY = options.isTTY;
		this.terminalSize = options.terminalSize;
		this.color = createColors(options.color, options.isHyperlinkSupported);
		this.isHyperlinkSupported = options.isHyperlinkSupported;

		// Bind methods to the instance so they keep working when destructured
		// off `out` (e.g. `const { log } = out`). Resolves subclass overrides
		// (spinner/progress in CaptureOutputChannel) automatically.
		bindMethods(this);
	}

	/**
	 * Write to stdout (normal output). Always emitted.
	 *
	 * In JSON mode, redirected to stderr so stdout is reserved for
	 * structured `json()` output only.
	 */
	log(message: string): void {
		const writer = resolveWriterForStream(this.options, resolveTextStream(this.policy));
		writeLine(writer, message);
	}

	/**
	 * Informational message to stdout.
	 * Suppressed when verbosity is `'quiet'`.
	 *
	 * In JSON mode, redirected to stderr.
	 */
	info(message: string): void {
		if (!shouldEmitInfo(this.policy)) return;
		const writer = resolveWriterForStream(this.options, resolveTextStream(this.policy));
		writeLine(writer, message);
	}

	/**
	 * Status line to stderr (stdout stays clean for piping).
	 * Suppressed when verbosity is `'quiet'`.
	 */
	status(message: string): void {
		if (!shouldEmitInfo(this.policy)) return;
		writeLine(this.options.stderr, message);
	}

	/** Warning to stderr. Always emitted. */
	warn(message: string): void {
		writeLine(this.options.stderr, message);
	}

	/** Error to stderr. Always emitted. */
	error(message: string): void {
		writeLine(this.options.stderr, message);
	}

	/** Request a successful-process exit code without writing error output. */
	setExitCode(code: number): void {
		setRequestedExitCode(this, code);
	}

	/**
	 * Emit a structured JSON value to stdout.
	 *
	 * Serialises `value` with `JSON.stringify` and writes to stdout
	 * regardless of JSON mode — `json()` always targets stdout.
	 */
	json(value: unknown): void {
		const pretty = this.isTTY && !this.jsonMode;
		const serialized = JSON.stringify(value, null, pretty ? 2 : undefined);
		writeLine(
			this.options.stdout,
			pretty && serialized !== undefined ? colorJson(serialized, this.color) : serialized,
		);
	}

	/**
	 * Render tabular data.
	 *
	 * Default behavior matches the current output mode:
	 * - normal mode → text table to stdout
	 * - jsonMode → JSON array to stdout
	 *
	 * Per-call options can force text/json rendering and route text tables to
	 * stdout or stderr.
	 */
	table<T extends Record<string, unknown>>(rows: readonly T[], options: TableOptions): void;
	table<T extends Record<string, unknown>>(
		rows: readonly T[],
		columns?: readonly TableColumn<T>[],
		options?: TableOptions,
	): void;
	table<T extends Record<string, unknown>>(
		rows: readonly T[],
		columnsOrOptions?: readonly TableColumn<T>[] | TableOptions,
		options?: TableOptions,
	): void {
		const { columns, options: tableOptions } = resolveTableArgs(columnsOrOptions, options);
		const format = resolveTableFormat(this.policy, tableOptions);
		const resolved = columns ?? inferColumns(rows);

		if (format === 'json') {
			writeLine(this.options.stdout, JSON.stringify(projectTableRows(rows, resolved)));
			return;
		}

		const text = formatTable(rows, resolved);
		if (text.length === 0) return;

		writeLine(resolveTextTableWriter(this.options, this.policy, format, tableOptions), text);
	}

	private readonly activeCleanups = new Map<object, () => void>();
	private concurrent = false;
	private activityBlock: ActivityBlock | undefined;

	private writeMessage(writer: WriteFn, text: string): void {
		if (this.activityBlock === undefined) writer(text);
		else this.activityBlock.writeMessage(writer, text);
	}

	/** Stop every active spinner and progress handle. */
	stopActive(): void {
		for (const cleanup of [...this.activeCleanups.values()]) cleanup();
		this.activeCleanups.clear();
	}

	protected startActivity<T>(
		concurrent: boolean,
		create: (onStop: () => void) => { handle: T; cleanup: (() => void) | undefined },
	): T {
		if (this.activeCleanups.size > 0 && (!concurrent || !this.concurrent)) this.stopActive();
		this.concurrent = concurrent;
		const token = {};
		const rendered = create(() => this.activeCleanups.delete(token));
		if (rendered.cleanup !== undefined) this.activeCleanups.set(token, rendered.cleanup);
		return rendered.handle;
	}

	private concurrentLine(label?: string) {
		this.activityBlock ??= new ActivityBlock(this.activityWrite, this.options.getTerminalSize);
		return this.activityBlock.line(label);
	}

	/**
	 * Create a spinner handle.
	 *
	 * Mode dispatch:
	 * - quiet or `jsonMode` → noop (informational activity suppressed)
	 * - `isTTY` → animated TTY spinner (braille frames, ANSI overwrite)
	 * - `!isTTY && fallback: 'static'` → plain text at lifecycle boundaries
	 * - `!isTTY && fallback: 'silent'` (default) → noop
	 *
	 * All activity output (transient frames, terminal messages) routes to
	 * stderr so stdout remains clean for structured data and piping.
	 *
	 * With `concurrent: true`, activities share a block of terminal lines.
	 * Otherwise, starting a handle stops the previous activities.
	 *
	 * @virtual
	 */
	spinner(text: string, options?: SpinnerOptions): SpinnerHandle {
		const policy = resolveSpinnerPolicy(this.policy, options?.fallback ?? 'silent');
		if (policy.mode === 'noop') {
			return createSpinnerHandleFromPolicy(policy, text, this.activityWrite).handle;
		}
		return this.startActivity(options?.concurrent ?? false, (onStop) =>
			createSpinnerHandleFromPolicy(
				policy,
				text,
				this.activityWrite,
				onStop,
				options?.concurrent && policy.mode === 'tty' ? this.concurrentLine(text) : undefined,
			),
		);
	}

	/**
	 * Create a progress handle.
	 *
	 * Mode dispatch:
	 * - quiet or `jsonMode` → noop (informational activity suppressed)
	 * - `isTTY` → animated TTY progress bar (determinate or indeterminate)
	 * - `!isTTY && fallback: 'static'` → plain text at lifecycle boundaries
	 * - `!isTTY && fallback: 'silent'` (default) → noop
	 *
	 * All activity output (transient frames, terminal messages) routes to
	 * stderr so stdout remains clean for structured data and piping.
	 *
	 * With `concurrent: true`, activities share a block of terminal lines.
	 * Otherwise, starting a handle stops the previous activities.
	 *
	 * @virtual
	 */
	progress(opts: ProgressOptions): ProgressHandle {
		const policy = resolveProgressPolicy(this.policy, opts.fallback ?? 'silent');
		if (policy.mode === 'noop') {
			return createProgressHandleFromPolicy(policy, opts, this.activityWrite).handle;
		}
		return this.startActivity(opts.concurrent ?? false, (onStop) =>
			createProgressHandleFromPolicy(
				policy,
				opts,
				this.activityWrite,
				onStop,
				opts.concurrent && policy.mode === 'tty' ? this.concurrentLine(opts.label) : undefined,
			),
		);
	}
}

// --- CaptureOutputChannel — testkit subclass that records activity events

/**
 * Output channel variant that returns capture handles for spinner/progress.
 *
 * Extends {@linkcode OutputChannel} to override `spinner()` and `progress()`, routing
 * activity events into a shared {@linkcode ActivityEvent | ActivityEvent[]} for testkit assertion.
 * Text output (log/info/warn/error) is handled by the parent class.
 *
 * @internal
 */
class CaptureOutputChannel extends OutputChannel {
	constructor(
		options: ResolvedOutputOptions,
		private readonly activity: ActivityEvent[],
	) {
		super(options);
	}

	/**
	 * Return a {@link CaptureSpinnerHandle} that records events into the activity log.
	 * @override
	 */
	override spinner(text: string, options?: SpinnerOptions): SpinnerHandle {
		return this.startActivity(options?.concurrent ?? false, (onStop) => {
			const handle = new CaptureSpinnerHandle(text, this.activity, onStop);
			return { handle, cleanup: handle.stop };
		});
	}

	/**
	 * Return a {@link CaptureProgressHandle} that records events into the activity log.
	 * @override
	 */
	override progress(opts: ProgressOptions): ProgressHandle {
		return this.startActivity(opts.concurrent ?? false, (onStop) => {
			const handle = new CaptureProgressHandle(opts, this.activity, onStop);
			return { handle, cleanup: handle.done };
		});
	}
}

// --- Table formatting

/**
 * Infer column descriptors from the keys of the first row.
 *
 * When no explicit columns are provided, all keys from the first row
 * become columns in insertion order. This is a convenience — callers
 * who need stable ordering should provide explicit columns.
 *
 * @param rows - Data rows to derive columns from.
 * @returns Column descriptors, one per key of the first row (empty if `rows` is empty).
 */
function inferColumns<T extends Record<string, unknown>>(
	rows: readonly T[],
): readonly TableColumn<T>[] {
	const first = rows[0];
	if (first === undefined) return [];
	return Object.keys(first).map((key) => ({ key: key as keyof T & string }));
}

/**
 * Type guard: is `value` a {@link TableColumn} array (not {@link TableOptions})?
 *
 * @param value - The ambiguous argument to discriminate.
 * @returns `true` when `value` is a column descriptor array.
 */
function isTableColumns<T extends Record<string, unknown>>(
	value: readonly TableColumn<T>[] | TableOptions | undefined,
): value is readonly TableColumn<T>[] {
	return Array.isArray(value);
}

/**
 * Disambiguate the overloaded `table()` arguments.
 *
 * @param columnsOrOptions - Either column descriptors or table options (from the 2-arg overload).
 * @param options - Explicit table options (from the 3-arg overload).
 * @returns Separated `columns` and `options`, each possibly `undefined`.
 */
function resolveTableArgs<T extends Record<string, unknown>>(
	columnsOrOptions?: readonly TableColumn<T>[] | TableOptions,
	options?: TableOptions,
): {
	readonly columns: readonly TableColumn<T>[] | undefined;
	readonly options: TableOptions | undefined;
} {
	if (options !== undefined) {
		return {
			columns: isTableColumns(columnsOrOptions) ? columnsOrOptions : undefined,
			options,
		};
	}

	if (isTableColumns(columnsOrOptions)) {
		return { columns: columnsOrOptions, options };
	}

	return { columns: undefined, options: columnsOrOptions };
}

/**
 * Find the object along a row's prototype chain that carries a key.
 *
 * @param row - Source data row.
 * @param key - Column key to locate.
 * @returns The owning object, or `null` when nothing in the chain carries it.
 */
function cellKeyHolder(row: object, key: string): object | null {
	for (let holder: object | null = row; holder !== null; holder = Object.getPrototypeOf(holder)) {
		if (Object.hasOwn(holder, key)) return holder;
	}
	return null;
}

/**
 * Read one cell out of a row.
 *
 * `Object.prototype` answers a lookup for a column key such as `toString` on
 * every row, so a key it alone carries reads as absent. A key held anywhere
 * earlier in the chain is the row's own data, which is where a class getter or
 * an `Object.create(defaults)` fallback lives.
 *
 * @param row - Source data row.
 * @param key - Column key to read.
 * @returns The cell value, or `undefined` when only `Object.prototype` carries the key.
 */
function cellValue<T extends Record<string, unknown>>(row: T, key: keyof T & string): unknown {
	const holder = cellKeyHolder(row, key);
	return holder === null || holder === Object.prototype ? undefined : row[key];
}

/**
 * Keep only the keys listed in `columns`, preserving column order.
 *
 * @param rows - Source data rows.
 * @param columns - Column descriptors controlling which keys to retain.
 * @returns Projected rows containing only the specified keys.
 */
function projectTableRows<T extends Record<string, unknown>>(
	rows: readonly T[],
	columns: readonly TableColumn<T>[],
): Record<string, unknown>[] {
	return rows.map((row) => Object.fromEntries(columns.map((c) => [c.key, cellValue(row, c.key)])));
}

/**
 * Determine the concrete table format (`'text'` or `'json'`).
 *
 * Resolves `'auto'` / `undefined` by falling back to the channel's `jsonMode`.
 *
 * @param jsonMode - Whether the channel is in JSON output mode.
 * @param options - Per-call table options (may specify an explicit format).
 * @returns `'text'` or `'json'`.
 */
/**
 * Pick the {@link WriteFn} for a text-mode table.
 *
 * Respects `tableOptions.stream` when present; otherwise falls back to
 * the channel's default policy-owned text stream.
 *
 * @param options - Resolved channel options.
 * @param format - Resolved table format.
 * @param tableOptions - Per-call table options (may specify a stream override).
 * @returns The writer to use.
 */
function resolveTextTableWriter(
	options: ResolvedOutputOptions,
	policy: OutputPolicy,
	format: 'text' | 'json',
	tableOptions?: TableOptions,
): WriteFn {
	if (format === 'json') {
		return options.stdout;
	}

	return resolveWriterForStream(options, resolveTableTextStream(policy, tableOptions));
}

/**
 * Convert a cell value to a display string.
 *
 * - `null` / `undefined` → `''`
 * - Primitives → `String(value)`
 * - Objects / arrays → JSON
 *
 * @param value - The raw cell value.
 * @returns Display string for the cell.
 */
function cellToString(value: unknown): string {
	return formatDisplayValue(value);
}

/**
 * Format rows as an aligned text table.
 *
 * Returns the full table string (without trailing newline — the caller
 * adds that via `writeLine`). Returns `''` when rows is empty.
 *
 * Column widths are computed as the max of header and all cell values.
 * Cells are left-aligned, padded with spaces. Columns are separated by
 * two spaces.
 *
 * @param rows - Data rows to render.
 * @param columns - Column descriptors controlling key, header, and order.
 * @returns The formatted table string, or `''` when there is nothing to render.
 */
function formatTable<T extends Record<string, unknown>>(
	rows: readonly T[],
	columns: readonly TableColumn<T>[],
): string {
	if (rows.length === 0 || columns.length === 0) return '';

	const SEPARATOR = '  ';

	// Resolve headers
	const headers = columns.map((c) => c.header ?? c.key);

	// Convert all cells to strings
	const cellGrid: string[][] = rows.map((row) =>
		columns.map((c) => cellToString(cellValue(row, c.key))),
	);

	// Compute column widths
	const widths: number[] = headers.map((h, i) => {
		let max = visibleWidth(h);
		for (const row of cellGrid) {
			const cell = row[i];
			if (cell !== undefined) {
				max = Math.max(max, visibleWidth(cell));
			}
		}
		return max;
	});

	// Build header line
	const headerLine = headers.map((h, i) => padEnd(h, widths[i] ?? 0)).join(SEPARATOR);

	// Build separator line (dashes under each column)
	const separatorLine = widths.map((w) => '-'.repeat(w)).join(SEPARATOR);

	// Build data lines
	const dataLines = cellGrid.map((row) =>
		row.map((cell, i) => padEnd(cell, widths[i] ?? 0)).join(SEPARATOR),
	);

	return [headerLine, separatorLine, ...dataLines].join('\n');
}

// --- Factory

/**
 * Create an output channel.
 *
 * Low-level factory: action handlers already receive `out` automatically from
 * `cli()`, `.execute()`, and `runCommand()`. Call `createOutput()` when you
 * are embedding DreamCLI primitives into a custom runtime or need a standalone
 * output implementation outside the normal command pipeline.
 *
 * @param options - Optional configuration. When omitted, output is
 *   discarded (useful for silent test runs). Pass `stdout`/`stderr`
 *   writers to direct output somewhere useful.
 *
 * @returns An {@link Out} instance backed by an {@link OutputChannel}.
 *
 * @example
 * ```ts
 * // Production (wired by the runtime adapter)
 * const out = createOutput({
 *   stdout: (s) => process.stdout.write(s),
 *   stderr: (s) => process.stderr.write(s),
 *   isTTY: process.stdout.isTTY === true,
 * });
 *
 * // Test (capture output)
 * const lines: string[] = [];
 * const out = createOutput({
 *   stdout: (s) => lines.push(s),
 *   stderr: (s) => lines.push(s),
 * });
 * ```
 */
function createOutput(options?: OutputOptions): Out {
	return new OutputChannel(resolveOptions(options));
}

// --- Test helper — captures output into arrays

/** Captured output from a `createCaptureOutput` instance. */
interface CapturedOutput {
	/**
	 * Lines written to stdout.
	 *
	 * In normal mode: `log`, `info`, and `json` output.
	 * In JSON mode: only `json` output (log/info redirected to stderr).
	 */
	readonly stdout: string[];
	/**
	 * Lines written to stderr.
	 *
	 * In normal mode: `warn` and `error` output.
	 * In JSON mode: `warn`, `error`, `log`, and `info` output.
	 */
	readonly stderr: string[];
	/**
	 * Activity events from spinner and progress handles.
	 *
	 * Captured separately from stdout/stderr to allow targeted assertions
	 * on activity lifecycle without parsing text output. Events are
	 * recorded in chronological order.
	 */
	readonly activity: ActivityEvent[];
}

/**
 * Create an output channel that captures all output into arrays.
 *
 * Useful in tests to assert on what a handler wrote without touching
 * real I/O.
 *
 * @param options - Optional {@link OutputOptions} (minus `stdout`/`stderr`,
 *   which are wired to the capture buffers automatically).
 *
 * @returns A tuple of `[out, captured]` — the {@link Out} channel and the
 *   {@link CapturedOutput} buffers.
 *
 * @example
 * ```ts
 * const [out, captured] = createCaptureOutput();
 * out.log('hello');
 * out.warn('danger');
 * expect(captured.stdout).toEqual(['hello\n']);
 * expect(captured.stderr).toEqual(['danger\n']);
 * ```
 */
function createCaptureOutput(
	options?: Omit<OutputOptions, 'stdout' | 'stderr'>,
): [out: Out, captured: CapturedOutput] {
	const captured: CapturedOutput = { stdout: [], stderr: [], activity: [] };
	const resolved = resolveOptions({
		...options,
		stdout: (s) => captured.stdout.push(s),
		stderr: (s) => captured.stderr.push(s),
	});
	const out = new CaptureOutputChannel(resolved, captured.activity);
	return [out, captured];
}

// --- Exports

export type { CapturedOutput, OutputOptions, Verbosity, WriteFn };
export {
	CaptureOutputChannel,
	clearRequestedExitCode,
	createCaptureOutput,
	createOutput,
	getRequestedExitCode,
	OutputChannel,
	resolveHyperlinkOverride,
	setRequestedExitCode,
	writeLine,
};
