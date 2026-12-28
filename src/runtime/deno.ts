/**
 * Deno runtime adapter implementation.
 *
 * Bridges the platform-agnostic {@linkcode RuntimeAdapter} interface to Deno's
 * namespace APIs (`Deno.args`, `Deno.env`, `Deno.cwd()`, etc.).
 *
 * Deno requires explicit permissions for some operations. The adapter
 * handles missing permissions gracefully:
 *
 * - **`--allow-env`**: a full grant snapshots the whole environment. A scoped
 *   grant (`--allow-env=WASM_PATH`) reads each granted variable on demand,
 *   and no grant reads none; variables without a grant resolve as unset
 *   (inputs bound to them fall through to later sources). The adapter
 *   queries permission state first, so it never triggers a permission
 *   prompt.
 * - **`--allow-read`**: needed for `Deno.readTextFile()`. Without it,
 *   `readFile` returns `null` (same as file-not-found).
 *
 * No permissions are needed for `Deno.args`, `Deno.stdout`, `Deno.stderr`,
 * `Deno.stdin`, `Deno.exit()`, or TTY detection.
 *
 * @module @kjanat/dreamcli/runtime/deno
 */

import type { WriteFn } from '#internals/core/output/index.ts';
import type { EnvAccessHint } from '#internals/core/resolve/env-access.ts';
import { ENV_ACCESS_HINT } from '#internals/core/resolve/env-access.ts';
import type { RuntimeAdapter, TerminalSize } from './adapter.ts';
import { importConfigModule, importFreshConfigModule } from './config-module.ts';
import { createInputReader } from './input.ts';
import { resolveConfigDirectory, resolveHomeDirectory } from './paths.ts';

// --- Minimal Deno namespace shape — avoids @types/deno dependency

/**
 * Minimal subset of the Deno namespace needed by the adapter.
 *
 * We avoid `@types/deno` to keep the core runtime-agnostic at the type level.
 * This interface declares only what `createDenoAdapter` actually reads.
 *
 * Reading `env` requires `--allow-env` permission. The adapter checks
 * `permissions` before reading, so a missing or scoped grant leaves the
 * ungranted variables unset instead of failing or prompting.
 */
interface DenoNamespace {
	/** Build target metadata (OS detection). */
	readonly build: {
		readonly os:
			| 'darwin'
			| 'linux'
			| 'android'
			| 'windows'
			| 'freebsd'
			| 'netbsd'
			| 'aix'
			| 'solaris'
			| 'illumos';
	};
	/** Deno version info — used for minimum-version guard. */
	readonly version?: {
		readonly deno?: string;
	};
	/** Raw command-line args (excludes the binary/script — Deno pre-strips them). */
	readonly args: readonly string[];

	/** Permission state queries; read without prompting the user. */
	readonly permissions?: {
		/** Query one permission's state synchronously. */
		querySync?(descriptor: { readonly name: 'env'; readonly variable?: string }): {
			readonly state: 'granted' | 'denied' | 'prompt';
		};
	};

	/** Environment variable access (requires `--allow-env`). */
	readonly env: {
		/** Get a single env var. Returns `undefined` if unset or permission denied. */
		get(key: string): string | undefined;
		/** Get all env vars as a plain object. Throws on permission denied. */
		toObject(): Record<string, string>;
	};

	/** Current working directory (may throw if `--allow-read` is denied for cwd). */
	cwd(): string;

	/** Standard output — synchronous byte writer with TTY detection. */
	readonly stdout: {
		/** Write raw bytes to stdout synchronously. */
		writeSync(p: Uint8Array): number;
		/** Whether stdout is connected to a TTY. */
		isTerminal(): boolean;
	};

	/** Current console dimensions. */
	consoleSize?(): { readonly columns: number; readonly rows: number };

	/** Register a native signal listener. */
	addSignalListener?(signal: 'SIGWINCH', listener: () => void): void;

	/** Remove a native signal listener. */
	removeSignalListener?(signal: 'SIGWINCH', listener: () => void): void;

	/** Standard error — synchronous byte writer. */
	readonly stderr: {
		/** Whether stderr is connected to a terminal. */
		isTerminal?(): boolean;
		/** Write raw bytes to stderr synchronously. */
		writeSync(p: Uint8Array): number;
	};

	/** Standard input — TTY detection and readable byte stream. */
	readonly stdin: {
		/** Toggle raw terminal input; disabling restores the saved terminal configuration. */
		setRaw?(mode: boolean): void;
		/** Whether stdin is connected to a TTY. */
		isTerminal(): boolean;
		/** Readable stream for stdin bytes. */
		readonly readable: ReadableStream<Uint8Array>;
	};

	/** Exit the process with the given code. */
	exit(code: number): never;

	/** Read a file as UTF-8 text (requires `--allow-read`). */
	readTextFile(path: string): Promise<string>;

	/** Probe a filesystem path (requires `--allow-read`). */
	stat(path: string): Promise<{ readonly isDirectory: boolean }>;

	/** Create a directory (requires `--allow-write`). */
	mkdir(path: string, options?: { readonly recursive?: boolean }): Promise<void>;
}

// --- Permission-safe helpers

/**
 * Detect whether an unknown thrown value is a Deno error by name.
 *
 * @internal
 */
function isDenoErrorNamed(err: unknown, name: string): boolean {
	if (typeof err !== 'object' || err === null || !('name' in err)) return false;
	// After the `in` check, TS narrows err to `object & Record<'name', unknown>`.
	const candidate: { name: unknown } = err;
	return typeof candidate.name === 'string' && candidate.name === name;
}

/**
 * Whether a thrown value is a Deno permission failure: `NotCapable` on
 * current Deno, `PermissionDenied` on earlier releases.
 *
 * @internal
 */
function isDenoPermissionError(err: unknown): boolean {
	return isDenoErrorNamed(err, 'NotCapable') || isDenoErrorNamed(err, 'PermissionDenied');
}

/**
 * Whether env access is granted, for the whole environment or one variable.
 * `undefined` when the namespace cannot answer without being asked.
 *
 * @internal
 */
function envGranted(deno: DenoNamespace, variable?: string): boolean | undefined {
	const query = deno.permissions?.querySync;
	if (query === undefined) return undefined;
	const descriptor =
		variable === undefined ? { name: 'env' as const } : { name: 'env' as const, variable };
	return query.call(deno.permissions, descriptor).state === 'granted';
}

/**
 * Read one variable, or `undefined` when it is unset or not granted.
 *
 * @internal
 */
function readGrantedEnv(deno: DenoNamespace, name: string): string | undefined {
	if (envGranted(deno, name) === false) return undefined;
	try {
		return deno.env.get(name);
	} catch (err: unknown) {
		if (isDenoPermissionError(err)) return undefined;
		throw err;
	}
}

/**
 * An env view that reads each variable on first access, for a scoped grant
 * or none. `Deno.env.toObject()` needs access to every variable, so a grant
 * for `WASM_PATH` alone would otherwise lose `WASM_PATH` too. The view lists
 * no keys, since it cannot learn the names it was not granted.
 *
 * @internal
 */
function scopedDenoEnv(deno: DenoNamespace): Readonly<Record<string, string | undefined>> {
	const cache = new Map<string, string | undefined>();
	const read = (name: string): string | undefined => {
		if (!cache.has(name)) cache.set(name, readGrantedEnv(deno, name));
		return cache.get(name);
	};
	// Diagnostics name the grant to add, never the value.
	const hint: EnvAccessHint = (name) =>
		envGranted(deno, name) === false
			? `Deno has not granted access to ${name}; run with --allow-env=${name}`
			: undefined;
	return new Proxy(Object.create(null) as Record<string, string | undefined>, {
		get: (_target, key) =>
			typeof key === 'string' ? read(key) : key === ENV_ACCESS_HINT ? hint : undefined,
		has: (_target, key) => typeof key === 'string' && read(key) !== undefined,
		getOwnPropertyDescriptor: (_target, key) => {
			if (typeof key !== 'string') return undefined;
			const value = read(key);
			return value === undefined
				? undefined
				: { value, writable: false, enumerable: true, configurable: true };
		},
		ownKeys: () => [],
		set: () => false,
		defineProperty: () => false,
		deleteProperty: () => false,
	});
}

/**
 * Read the environment the process may see: a snapshot under a full
 * `--allow-env` grant, otherwise a {@link scopedDenoEnv} view of the
 * variables it was granted. Never prompts for permission.
 *
 * @internal
 */
function readDenoEnv(deno: DenoNamespace): Readonly<Record<string, string | undefined>> {
	if (envGranted(deno) !== false) {
		try {
			return deno.env.toObject();
		} catch (err: unknown) {
			if (!isDenoPermissionError(err)) throw err;
		}
	}
	return scopedDenoEnv(deno);
}

/**
 * Safely get the current working directory. Returns `/` if the cwd is
 * inaccessible due to missing permissions.
 *
 * @internal
 */
function safeCwd(deno: DenoNamespace): string {
	try {
		return deno.cwd();
	} catch (err: unknown) {
		if (isDenoPermissionError(err)) return '/';
		throw err;
	}
}

// --- Deno adapter factory

/**
 * Create a runtime adapter backed by the Deno namespace.
 *
 * Reads `Deno.args`, `Deno.env`, `Deno.cwd()`, and wraps Deno's stream-based
 * I/O into the {@linkcode WriteFn}/{@linkcode ReadFn} functions expected by the framework.
 *
 * Unlike Node/Bun, Deno strips the binary and script path from `Deno.args`.
 * The adapter prepends synthetic entries (`['deno', 'run']`) so the argv
 * shape matches the {@linkcode RuntimeAdapter} contract (binary + script + user args).
 *
 * @param ns - Override the Deno namespace (useful for testing the adapter itself).
 * @returns A {@linkcode RuntimeAdapter} backed by Deno's namespace APIs.
 *
 * @example
 * ```ts
 * import { cli } from '@kjanat/dreamcli';
 * import { createDenoAdapter } from '@kjanat/dreamcli/runtime';
 *
 * cli('mycli')
 *   .command(deploy)
 *   .run({ adapter: createDenoAdapter() });
 * ```
 */
function createDenoAdapter(ns?: DenoNamespace): RuntimeAdapter {
	const d = ns ?? getDenoNamespace();
	const encoder = new TextEncoder();

	// --- Synthetic argv: Deno.args has user args only (no binary/script) ---
	const argv: readonly string[] = ['deno', 'run', ...d.args];

	// --- Environment (permission-safe, never prompts) ---
	const env = readDenoEnv(d);

	// --- CWD (permission-safe) ---
	const cwd = safeCwd(d);

	// --- I/O writers ---
	const stdoutWrite: WriteFn = (data) => {
		d.stdout.writeSync(encoder.encode(data));
	};
	const stderrWrite: WriteFn = (data) => {
		d.stderr.writeSync(encoder.encode(data));
	};

	// --- Stdin line reading ---
	const input = createDenoInput(d);

	// --- Filesystem ---
	const readFile = async (path: string): Promise<string | null> => {
		try {
			return await d.readTextFile(path);
		} catch (err: unknown) {
			// NotFound = file doesn't exist → null (expected for config probing)
			if (isDenoErrorNamed(err, 'NotFound')) return null;
			// NotCapable/PermissionDenied = --allow-read not granted → treat as not found
			// (config discovery is opt-in; failing silently is the graceful path)
			if (isDenoPermissionError(err)) return null;
			throw err; // Other I/O errors propagate
		}
	};

	const stat = async (path: string): Promise<'file' | 'directory' | null> => {
		try {
			const info = await d.stat(path);
			return info.isDirectory ? 'directory' : 'file';
		} catch (err: unknown) {
			// NotFound = nothing at this path → null (expected for path checks)
			if (isDenoErrorNamed(err, 'NotFound')) return null;
			// PermissionDenied propagates — unlike config probing (readFile),
			// a path check runs on an explicitly provided value, and reporting
			// "does not exist" for a permission failure would mislead. Node
			// behaves the same (EACCES throws).
			throw err;
		}
	};

	// --- Home directory ---
	const homedir = resolveDenoHomedir(env, d.build.os === 'windows');

	// --- Config directory ---
	const configDir = resolveDenoConfigDir(env, homedir, d.build.os === 'windows');

	const stdinIsTTY = d.stdin.isTerminal();

	return {
		argv,
		env,
		cwd,
		stdout: stdoutWrite,
		stderr: stderrWrite,
		stdin: input.readLine,
		...(input.readSecret !== undefined ? { readSecret: input.readSecret } : {}),
		readStdin: () => readDenoStdinAll(d, stdinIsTTY),
		isTTY: d.stdout.isTerminal(),
		stderrIsTTY: d.stderr.isTerminal?.() ?? false,
		stdinIsTTY,
		getTerminalSize: () => readDenoTerminalSize(d),
		onTerminalResize: (listener) => onDenoTerminalResize(d, listener),
		exit: (code) => d.exit(code),
		readFile,
		configFileExists: async (path, explicit) => {
			try {
				return (await stat(path)) === 'file';
			} catch (error) {
				if (!explicit && isDenoPermissionError(error)) return false;
				throw error;
			}
		},
		importConfigModule,
		importFreshConfigModule,
		stat,
		mkdir: (path) => d.mkdir(path, { recursive: true }),
		homedir,
		configDir,
		userConfigDirs:
			d.build.os === 'darwin' ? [configDir, `${homedir}/Library/Application Support`] : [configDir],
		systemConfigDirs: d.build.os === 'windows' ? [] : ['/etc'],
	};
}

/** Normalize terminal dimensions and discard unusable values. @internal */
function normalizeTerminalSize(
	columns: number | undefined,
	rows: number | undefined,
): TerminalSize | undefined {
	if (columns === undefined || rows === undefined) return undefined;
	if (!Number.isFinite(columns) || !Number.isFinite(rows)) return undefined;
	if (columns <= 0 || rows <= 0) return undefined;
	return { columns, rows };
}

/** Read native Deno terminal dimensions. @internal */
function readDenoTerminalSize(deno: DenoNamespace): TerminalSize | undefined {
	if (!deno.stdout.isTerminal() || deno.consoleSize === undefined) return undefined;

	try {
		const size = deno.consoleSize();
		return normalizeTerminalSize(size.columns, size.rows);
	} catch {
		return undefined;
	}
}

/** Subscribe to native Deno resize signals where SIGWINCH exists. @internal */
function onDenoTerminalResize(deno: DenoNamespace, listener: () => void): (() => void) | undefined {
	if (!deno.stdout.isTerminal()) return undefined;
	if (deno.build.os === 'windows') return undefined;
	if (deno.addSignalListener === undefined || deno.removeSignalListener === undefined) {
		return undefined;
	}

	try {
		deno.addSignalListener('SIGWINCH', listener);
	} catch {
		return undefined;
	}

	return () => {
		deno.removeSignalListener?.('SIGWINCH', listener);
	};
}

// --- Deno namespace access — isolated for testability

/**
 * Access the global `Deno` namespace.
 *
 * Cast through `unknown` to avoid TypeScript errors when Deno types
 * aren't installed. Safe because this adapter is only used on Deno
 * where `globalThis.Deno` is always defined.
 *
 * @internal
 */
function getDenoNamespace(): DenoNamespace {
	return (globalThis as unknown as { Deno: DenoNamespace }).Deno;
}

// --- Stdin reading — line (prompts) and full (piped data)

/**
 * Read all of stdin as a single string (for piped data).
 *
 * Returns `null` immediately if stdin is a TTY — the user is typing
 * interactively, so there's no piped data to consume. When stdin is
 * piped, collects all chunks via the `ReadableStream` until EOF and
 * returns the decoded string, which may be empty for an empty pipe.
 *
 * @internal
 */
async function readDenoStdinAll(deno: DenoNamespace, stdinIsTTY: boolean): Promise<string | null> {
	if (stdinIsTTY) return null;

	const reader = deno.stdin.readable.getReader();
	const decoder = new TextDecoder();
	const chunks: string[] = [];

	try {
		for (;;) {
			const { value, done } = await reader.read();
			if (done) {
				// Flush any trailing bytes held by the streaming decoder
				chunks.push(decoder.decode());
				break;
			}
			chunks.push(decoder.decode(value, { stream: true }));
		}
	} finally {
		reader.releaseLock();
	}

	return chunks.join('');
}

/**
 * Read a single line from Deno's stdin.
 *
 * Uses the `ReadableStream` API with a manual buffer to read until
 * a newline character is found. Returns `null` on EOF.
 *
 * This is intentionally simple — the terminal prompter handles retries
 * and validation.
 *
 * @internal
 */
function createDenoInput(deno: DenoNamespace): ReturnType<typeof createInputReader> {
	const decoder = new TextDecoder();
	let done = false;
	return createInputReader(
		async () => {
			if (done) return null;
			const reader = deno.stdin.readable.getReader();
			try {
				const chunk = await reader.read();
				if (chunk.done) {
					done = true;
					return decoder.decode() || null;
				}
				return decoder.decode(chunk.value, { stream: true });
			} finally {
				reader.releaseLock();
			}
		},
		deno.stdin.isTerminal() && deno.stdin.setRaw !== undefined
			? () => {
					deno.stdin.setRaw?.(true);
					return () => {
						deno.stdin.setRaw?.(false);
					};
				}
			: undefined,
	);
}

// --- Home / config directory resolution

/**
 * Resolve the user's home directory from environment variables.
 *
 * Deno doesn't expose `os.homedir()` without `--allow-sys`, so we derive
 * it from env vars — same approach as the Node adapter.
 *
 * @internal
 */
function resolveDenoHomedir(
	env: Readonly<Record<string, string | undefined>>,
	isWindows: boolean,
): string {
	return resolveHomeDirectory(env, isWindows);
}

/**
 * Resolve the platform-specific user configuration directory.
 *
 * Uses `Deno.build.os` for platform detection, then applies the same fallback
 * chain as the Node adapter.
 *
 * @internal
 */
function resolveDenoConfigDir(
	env: Readonly<Record<string, string | undefined>>,
	homedir: string,
	isWindows: boolean,
): string {
	return resolveConfigDirectory(env, isWindows, homedir);
}

// --- Exports

export type { DenoNamespace };
export { createDenoAdapter };
