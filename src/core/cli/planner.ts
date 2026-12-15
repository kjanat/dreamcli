/**
 * Internal planner contract for CLI dispatch outcomes.
 *
 * Captures the stable seam between CLI-facing invocation planning and the
 * lower-level execution pipeline. This module is now the explicit invocation
 * planner seam: it owns root interception, command dispatch, default-command
 * fallback, propagated-flag merging, and match handoff shaping.
 *
 * @module dreamcli/core/cli/planner
 * @internal
 */

import type { CompletionOptions, Shell } from '#internals/core/completion/shell.ts';
import { normalizeShell } from '#internals/core/completion/shell.ts';
import { CLIError, ParseError } from '#internals/core/errors/index.ts';
import type { HelpOptions } from '#internals/core/help/index.ts';
import type { OutputPolicy } from '#internals/core/output/contracts.ts';
import {
	adjacentArgvValue,
	argvSourceIndex,
	hasArgvBoundary,
	isHyphenOperand,
	markArgvBoundaries,
	markHyphenOperand,
	pushArgvToken,
	sliceArgv,
	sliceArgvHead,
	trackArgvToken,
} from '#internals/core/parse/argv-boundaries.ts';
import type { ParseOptions } from '#internals/core/parse/index.ts';
import {
	buildFlagLookup,
	consumesSeparateBoolean,
	flagExpectsValue,
	helpFlagMode,
	includesBeforeSeparator,
	requestedHelpMode,
	requestsHelp,
	variadicLongValueCount,
	withHyphenOperands,
} from '#internals/core/parse/index.ts';
import type { CommandMeta, CommandSchema } from '#internals/core/schema/command.ts';
import { declaredFlagNames, flagOrderOverride } from '#internals/core/schema/command.ts';
import { acceptsArgv } from '#internals/core/schema/stdin.ts';
import type { BuiltinsConfig } from './builtins.ts';
import { builtinEnabled } from './builtins.ts';
import type { CompiledCLI, CompiledCommand } from './compiled.ts';
import { extractConfigFlag } from './config-flag.ts';
import type { DispatchResult } from './dispatch.ts';
import { dispatch, findClosestCommand, followingDispatchValueCount } from './dispatch.ts';
import type { HelpOutputFlags } from './help-output-flags.ts';
import { readHelpOutputFlags } from './help-output-flags.ts';
import type { CompletionsFlagConfig } from './index.ts';
import type { CLIPlugin } from './plugin.ts';
import { collectPropagatedFlagEntries } from './propagate.ts';
import { readRootOutputFlags } from './root-output-flags.ts';

/**
 * Descriptive subset of CLISchema used by the planner.
 *
 * Decouples invocation planning from the full CLIBuilder surface so the
 * planner can be tested and reasoned about without constructing a real CLI.
 * The executable half of a program reaches the planner separately, as the
 * {@linkcode CompiledCLI} passed alongside this schema.
 * @internal
 */
interface PlannerSchemaLike {
	/** CLI program name used in help text and error messages. */
	readonly name: string;
	/** Declared version string; `undefined` disables `--version` interception. */
	readonly version: string | undefined;
	readonly versionAlias?: string | undefined;
	/** Whether the default command is also exposed as a named top-level route. */
	readonly defaultCommandRouted: boolean;
	/**
	 * Eager `--completions <shell>` flag configuration, when `.completions()`
	 * was registered with `{ as: 'flag' }`. `undefined` disables interception.
	 */
	readonly completionsFlag: CompletionsFlagConfig | undefined;
	/** Flag-parsing behavior settings (case parity) applied to flag lookups. */
	readonly flagSettings?: ParseOptions | undefined;
	/**
	 * Built-in flag state. `help: 'off'` stops root `--help`/`-h` interception
	 * and bare `help` routing, and `json`/`quiet` stop being read out of argv.
	 */
	readonly builtins: BuiltinsConfig | undefined;
}

interface InvocationArgvSchema extends PlannerSchemaLike {
	readonly configSettings?: { readonly noConfigFlag?: boolean } | undefined;
}

/** Root-level help interception outcome. */
interface RootHelpOutcome {
	/** Discriminant — argv matched `--help` / `-h` before any command. */
	readonly kind: 'root-help';
	/** Help options to render root-level usage. */
	readonly help: HelpOptions;
}

/** Root-level version interception outcome. */
interface RootVersionOutcome {
	/** Discriminant — argv matched `--version` / `-V` and schema declares a version. */
	readonly kind: 'root-version';
	/** Resolved version string to render. */
	readonly version: string;
}

/** Root-level `--completions [shell]` interception outcome. */
interface RootCompletionsOutcome {
	/** Discriminant — argv matched the eager `--completions [shell]` flag. */
	readonly kind: 'root-completions';
	/**
	 * Resolved, validated target shell, or `undefined` when the flag was given
	 * without a value and the shell should be auto-detected from the environment.
	 */
	readonly shell: Shell | undefined;
	/** Generator options captured at build time. */
	readonly options: CompletionOptions | undefined;
}

/** CLI-level dispatch failure before command execution starts. */
interface DispatchErrorOutcome {
	/** Discriminant — dispatch could not resolve a command from argv. */
	readonly kind: 'dispatch-error';
	/** Structured error with suggestion text for the caller to render. */
	readonly error: CLIError;
}

/** Successful planner handoff to the shared command execution path. */
interface PlannerMatchOutcome {
	/** Discriminant — dispatch found a matching command for argv. */
	readonly kind: 'match';
	/** Fully resolved execution plan ready for the executor pipeline. */
	readonly plan: CommandExecutionPlan;
}

/**
 * Stable planner result union for the re-foundation workstream.
 *
 * `CLIBuilder.execute()` still renders and executes these outcomes, but
 * planning itself is intentionally bounded to this union.
 */
type DispatchOutcome =
	| RootHelpOutcome
	| RootVersionOutcome
	| RootCompletionsOutcome
	| DispatchErrorOutcome
	| PlannerMatchOutcome;

/**
 * Concrete execution handoff produced by a successful planner match.
 *
 * `mergedSchema` is the exact command schema the executor sees after
 * propagated ancestor flags are collected and child definitions shadow them.
 */
interface CommandExecutionPlan {
	/** Canonical route selected by dispatch, including the leaf command. */
	readonly commandPath: readonly CommandSchema[];
	/** Compiled command node that owns the handler and execution steps. */
	readonly command: CompiledCommand;
	/** Command schema with propagated ancestor flags merged in. */
	readonly mergedSchema: CommandSchema;
	/** Remaining argv tokens after command dispatch consumed the command path. */
	readonly argv: readonly string[];
	/** CLI-level metadata (program name, bin, version) for the handler context. */
	readonly meta: CommandMeta;
	/** Plugins to run through the execution lifecycle. */
	readonly plugins: readonly CLIPlugin[];
	/** Output policy (json mode, TTY, verbosity) governing handler rendering. */
	readonly output: OutputPolicy;
	/** Help options for rendering per-command help; `undefined` when unavailable. */
	readonly help: HelpOptions | undefined;
}

interface BuildCommandExecutionPlanOptions {
	readonly command: CompiledCommand;
	readonly commandPath: readonly CommandSchema[];
	readonly argv: readonly string[];
	readonly meta: CommandMeta;
	readonly plugins: readonly CLIPlugin[];
	readonly output: OutputPolicy;
	readonly help: HelpOptions | undefined;
}

/**
 * Dispatch resolved a group command that requires a subcommand selection.
 *
 * The caller should render subcommand-level help for the matched group.
 * @internal
 */
interface NeedsSubcommandOutcome {
	/** Discriminant — group command matched but no leaf subcommand was selected. */
	readonly kind: 'needs-subcommand';
	/** The group command that was matched. */
	readonly command: CompiledCommand;
	/** Full ancestor path from root to this group, used for propagated flag collection. */
	readonly commandPath: readonly CommandSchema[];
	/** Help options scoped to the group command's bin path. */
	readonly help: HelpOptions;
}

/** Full planner result including the `needs-subcommand` variant used by CLIBuilder. @internal */
type InvocationPlan = DispatchOutcome | NeedsSubcommandOutcome;

/** Options bag for {@linkcode planInvocation}. @internal */
interface PlanInvocationOptions {
	/** CLI schema subset driving dispatch decisions. */
	readonly schema: PlannerSchemaLike;
	/** Compiled execution graph the dispatch walk resolves commands from. */
	readonly compiled: CompiledCLI;
	/** Raw argv tokens (typically `adapter.argv.slice(2)`). */
	readonly argv: readonly string[];
	/** Root-level help configuration for rendering. */
	readonly help: HelpOptions;
	/** Output policy propagated into matched execution plans. */
	readonly output: OutputPolicy;
}

function buildMeta(
	schema: PlannerSchemaLike,
	helpOptions: HelpOptions,
	commandName: string,
): CommandMeta {
	return {
		name: schema.name,
		bin: helpOptions.binName ?? schema.name,
		version: schema.version,
		command: commandName,
	};
}

/** Build a name+alias lookup map for top-level commands. @internal */
function buildRootCommandMap(
	commands: readonly CompiledCommand[],
): ReadonlyMap<string, CompiledCommand> {
	const rootCommands = new Map<string, CompiledCommand>();

	const addRoute = (route: string, command: CompiledCommand): void => {
		const existing = rootCommands.get(route);
		if (existing !== undefined) {
			throw new CLIError(
				`Duplicate root command route '${route}' (${existing.schema.name} and ${command.schema.name})`,
				{
					code: 'DUPLICATE_COMMAND',
					suggest: 'Ensure root command names and aliases are unique',
				},
			);
		}

		rootCommands.set(route, command);
	};

	for (const cmd of commands) {
		addRoute(cmd.schema.name, cmd);
		for (const alias of cmd.schema.aliases) {
			addRoute(alias, cmd);
		}
	}
	return rootCommands;
}

/**
 * Merge propagated ancestor flags into the matched command schema.
 *
 * Child flag definitions win when names collide, matching current CLI
 * dispatch semantics and the future planner contract.
 */
function mergeCommandSchema(
	command: CompiledCommand,
	commandPath: readonly CommandSchema[],
): CommandSchema {
	const propagated = collectPropagatedFlagEntries(commandPath);
	if (propagated.size === 0) {
		return command.schema;
	}

	const flags = { ...Object.fromEntries(propagated), ...command.schema.flags };
	return {
		...command.schema,
		flags,
		flagDeclarationOrder: flagOrderOverride(flags, [
			...propagated.keys(),
			...declaredFlagNames(command.schema),
		]),
	};
}

/** Build the planner handoff for a matched command invocation. */
function buildCommandExecutionPlan(
	options: BuildCommandExecutionPlanOptions,
): CommandExecutionPlan {
	return {
		command: options.command,
		commandPath: options.commandPath,
		mergedSchema: mergeCommandSchema(options.command, options.commandPath),
		argv: options.argv,
		meta: options.meta,
		plugins: options.plugins,
		output: options.output,
		help: options.help,
	};
}

/**
 * Scope root help options to a command nested below the root.
 *
 * Per-command help renders `Usage: <binName> <command>`, so a nested leaf or
 * group must carry its ancestor groups in `binName` for the usage line to show
 * a runnable path (`demo parent child`, not `demo child` — #151). The ancestor
 * names are the canonical command names, not the aliases argv used, so the
 * displayed path matches the `Commands:` tables that lead to it.
 *
 * @param options - Planner options carrying the root help configuration.
 * @param commandPath - Root → target (inclusive) schema path from dispatch.
 * @returns Root help options when the target sits at the root, otherwise a
 *   copy whose `binName` is the bin followed by the ancestor command names.
 */
function scopeHelpToCommandPath(
	options: PlanInvocationOptions,
	commandPath: readonly CommandSchema[],
): HelpOptions {
	const ancestorNames = commandPath.slice(0, -1).map((schema) => schema.name);
	if (ancestorNames.length === 0) {
		return options.help;
	}

	return {
		...options.help,
		binName: [options.help.binName ?? options.schema.name, ...ancestorNames].join(' '),
	};
}

function buildPlannerMatchOutcome(
	options: PlanInvocationOptions,
	command: CompiledCommand,
	commandPath: readonly CommandSchema[],
	argv: readonly string[],
): PlannerMatchOutcome {
	return {
		kind: 'match',
		plan: buildCommandExecutionPlan({
			command,
			commandPath,
			argv,
			meta: buildMeta(options.schema, options.help, command.schema.name),
			plugins: options.compiled.plugins,
			output: options.output,
			help: scopeHelpToCommandPath(options, commandPath),
		}),
	};
}

function canDelegateUnknownRootToDefault(command: CompiledCommand, input: string): boolean {
	return input === '' || command.schema.args.some((entry) => acceptsArgv(entry.schema));
}

function selectsDefaultCommand(result: DispatchResult, command: CompiledCommand): boolean {
	if (result.kind !== 'unknown' || result.parentPath.length !== 0) return false;
	// Explicit filesystem syntax is positional input, not a command typo (#238).
	const { input, candidates } = result;
	const pathInput = input === '.' || input === '..' || input.includes('/') || input.includes('\\');
	return (
		canDelegateUnknownRootToDefault(command, input) &&
		(input === '' || pathInput || findClosestCommand(input, candidates) === undefined)
	);
}

function findUnknownFlagBeforePositional(
	argv: readonly string[],
	flags: CommandSchema['flags'],
	parseOptions?: ParseOptions,
): string | undefined {
	const lookup = buildFlagLookup(flags, parseOptions);

	for (let index = 0; index < argv.length; index++) {
		const token = argv[index];
		if (token === undefined || token === '--') return undefined;
		if (token === '-' || !token.startsWith('-')) return undefined;

		if (token.startsWith('--')) {
			const equalsIndex = token.indexOf('=');
			const name = token.slice(2, equalsIndex === -1 ? undefined : equalsIndex);
			const entry = lookup.get(name);
			if (entry === undefined) return equalsIndex === -1 ? token : `--${name}`;
			if (entry.schema.variadic === true) {
				index += variadicLongValueCount(argv, index, lookup, equalsIndex !== -1);
			} else if (
				equalsIndex === -1 &&
				(flagExpectsValue(entry.schema) ||
					consumesSeparateBoolean(entry, adjacentArgvValue(argv, index)))
			)
				index++;
			continue;
		}

		const chars = token.slice(1);
		for (let charIndex = 0; charIndex < chars.length; charIndex++) {
			const char = chars.charAt(charIndex);
			const entry = lookup.get(char);
			if (entry === undefined) return `-${char}`;
			if (!flagExpectsValue(entry.schema)) continue;
			if (charIndex === chars.length - 1) index++;
			break;
		}
	}

	return undefined;
}

/**
 * Result of scanning the pre-`--`, `--json`-stripped head for root interception.
 * @internal
 */
interface RootHeadScan {
	/**
	 * A help mode appeared in the head before any command-dispatch token.
	 *
	 * Mirrors the global reach of `--version` (#29): a help flag preceded only by
	 * flags (no subcommand token) is a *root* help request. A help flag that
	 * follows a subcommand token is left to that command's executor, so
	 * `app sub --help` still renders the subcommand's help. Always `undefined` once
	 * the CLI releases `help` to its commands.
	 */
	readonly helpBeforeCommand: ReturnType<typeof helpFlagMode>;
	/** First command-dispatch (positional) token, or `undefined` when the head is all flags. */
	readonly firstCommandToken: string | undefined;
	/** Index of {@linkcode firstCommandToken} in the head, or `-1` when absent. */
	readonly commandTokenIndex: number;
}

/**
 * Scan the pre-`--`, `--json`-stripped head to locate the first command-dispatch
 * token and detect a root-level `--help` / `-h` ahead of it.
 *
 * Value-flag arity is honoured (via `valueFlags`) so a flag value that happens
 * to look like a command name is not mistaken for one — matching how
 * {@linkcode dispatch} reads the same argv.
 *
 * @internal
 */
function scanRootHead(
	head: readonly string[],
	valueFlags: ReturnType<typeof buildFlagLookup> | undefined,
	helpOwned: boolean,
): RootHeadScan {
	for (let index = 0; index < head.length; index++) {
		const token = head[index];
		if (token === undefined || isHyphenOperand(head, index)) continue;
		const helpMode = helpOwned ? helpFlagMode(token) : undefined;
		if (helpMode !== undefined) {
			return { helpBeforeCommand: helpMode, firstCommandToken: undefined, commandTokenIndex: -1 };
		}

		// Positional (command-dispatch) token: `-` alone or anything not flag-shaped.
		if (token === '-' || !token.startsWith('-')) {
			return { helpBeforeCommand: undefined, firstCommandToken: token, commandTokenIndex: index };
		}

		if (token.startsWith('--')) {
			index += followingDispatchValueCount(head, index, token, valueFlags);
			continue;
		}

		// Short-flag cluster: consume a trailing value-expecting flag's argument.
		const chars = token.slice(1);
		for (let charIndex = 0; charIndex < chars.length; charIndex++) {
			const entry = valueFlags?.get(chars.charAt(charIndex));
			if (entry === undefined || !flagExpectsValue(entry.schema)) continue;
			if (charIndex === chars.length - 1) index++;
			break;
		}
	}

	return { helpBeforeCommand: undefined, firstCommandToken: undefined, commandTokenIndex: -1 };
}

/**
 * Build the `Run '<scope> --help'` hint carried by a dispatch failure.
 *
 * A CLI that released `help` through `.builtins({ help: 'off' })` rejects the
 * token, so the hint is dropped rather than pointing at a flag the program
 * answers with `Unknown flag --help`.
 *
 * @param scopePath - Binary name plus any ancestor command names.
 * @param helpOwned - Whether the root still owns `--help`.
 * @returns The `suggest` field, or an empty object.
 *
 * @internal
 */
function helpHint(scopePath: string, helpOwned: boolean): { readonly suggest?: string } {
	return helpOwned ? { suggest: `Run '${scopePath} --help' for available commands` } : {};
}

/**
 * Detect and resolve the eager `--completions [shell]` flag before dispatch.
 *
 * Accepts `--completions <shell>` and `--completions=<shell>`. When no value is
 * given (`--completions` alone, or followed by another flag), the shell is left
 * `undefined` so the caller can auto-detect it from the environment. Scans only
 * before a `--` separator so a literal positional survives.
 *
 * Returns `undefined` when the flag is absent, a `root-completions` outcome
 * otherwise, or a `dispatch-error` when an explicit value names an unknown shell.
 *
 * @internal
 */
function planCompletionsFlag(
	argv: readonly string[],
	config: CompletionsFlagConfig,
): RootCompletionsOutcome | DispatchErrorOutcome | undefined {
	const separatorIndex = argv.indexOf('--');
	const scanEnd = separatorIndex === -1 ? argv.length : separatorIndex;

	for (let index = 0; index < scanEnd; index++) {
		const token = argv[index];
		if (token === undefined || isHyphenOperand(argv, index)) continue;

		let rawShell: string | undefined;
		if (token === '--completions') {
			const next = index + 1 < scanEnd ? argv[index + 1] : undefined;
			rawShell = next !== undefined && !next.startsWith('-') ? next : undefined;
		} else if (token.startsWith('--completions=')) {
			rawShell = token.slice('--completions='.length);
		} else {
			continue;
		}

		return planCompletionShell(rawShell, config);
	}

	return undefined;
}

function planCompletionShell(
	rawShell: string | undefined,
	config: CompletionsFlagConfig,
): RootCompletionsOutcome | DispatchErrorOutcome {
	// No explicit value → defer to environment auto-detection.
	if (rawShell === undefined || rawShell === '') {
		return { kind: 'root-completions', shell: undefined, options: config.options };
	}

	const shell = normalizeShell(rawShell);
	if (shell === undefined || !config.shells.includes(shell)) {
		return {
			kind: 'dispatch-error',
			error: new ParseError(`Unknown shell '${rawShell}'`, {
				code: 'INVALID_VALUE',
				suggest: `Valid shells: ${config.shells.join(', ')}`,
			}),
		};
	}

	return { kind: 'root-completions', shell, options: config.options };
}

/** Root routes include a named default only when the builder explicitly exposes it. */
function rootCommandMap(compiled: CompiledCLI, schema: PlannerSchemaLike) {
	const fallback = compiled.defaultCommand;
	return buildRootCommandMap(
		fallback !== undefined && schema.defaultCommandRouted
			? [...compiled.commands, fallback]
			: compiled.commands,
	);
}

function rootArgvHead(argv: readonly string[]): readonly string[] {
	const separator = argv.indexOf('--');
	return separator === -1 ? argv : sliceArgvHead(argv, separator);
}

function hasAdjacentHyphenTokens(argv: readonly string[]): boolean {
	for (const [index, token] of argv.entries()) {
		if (token === '--') return false;
		if (!token.startsWith('-')) continue;
		const next = adjacentArgvValue(argv, index);
		if (next?.startsWith('-') && next !== '--' && next !== '-') return true;
	}
	return false;
}

/** Test only routes whose names or aliases appear in argv, in argv order. */
function findOperandRoute(
	argv: readonly string[],
	routes: ReadonlyMap<string, CompiledCommand>,
	select: (
		command: CompiledCommand,
		path: readonly CommandSchema[],
	) => readonly string[] | undefined,
	path: readonly CommandSchema[] = [],
	start = 0,
): readonly string[] | undefined {
	if (routes.size === 0) return undefined;
	const visited = new Set<CompiledCommand>();
	for (let index = start; index < argv.length; index++) {
		const command = routes.get(argv[index] ?? '');
		if (command === undefined || visited.has(command)) continue;
		visited.add(command);
		const commandPath = [...path, command.schema];
		const marked =
			findOperandRoute(argv, command.subcommands, select, commandPath, index + 1) ??
			select(command, commandPath);
		if (marked !== undefined) return marked;
	}
	return undefined;
}

/** Resolve the flag schema for operand ownership before framework flags intercept argv. */
function invocationArgv(
	argv: readonly string[],
	compiled: CompiledCLI,
	schema: InvocationArgvSchema,
	helpOutputFlags?: HelpOutputFlags,
	withConfig = false,
): readonly string[] {
	if (!hasAdjacentHyphenTokens(argv)) return argv;

	const settings = schema.flagSettings;
	const fallback = compiled.defaultCommand;
	const routes = rootCommandMap(compiled, schema);
	const rootFlags =
		fallback === undefined ? undefined : buildFlagLookup(fallback.schema.flags, settings);
	const helpOwned = builtinEnabled(schema.builtins, 'help');
	const virtualHelp = helpOwned && !routes.has('help');
	const tracked = virtualHelp ? trackArgvToken(argv, 'help') : argv;

	const routeFor = (marked: readonly string[]): { result: DispatchResult; helpIndex?: number } => {
		const configArgv =
			withConfig && schema.configSettings !== undefined
				? extractConfigFlag(marked, schema.configSettings.noConfigFlag).filteredArgv
				: marked;
		const helpArgv =
			helpOwned && helpOutputFlags !== undefined
				? helpOutputArgv(configArgv, readHelpOutputFlags(configArgv, helpOutputFlags))
				: configArgv;
		const useHelpArgv =
			helpArgv !== configArgv &&
			isPlannedHelp(
				planInvocation({
					schema,
					compiled,
					argv: helpArgv,
					help: { binName: schema.name },
					output: { jsonMode: false, isTTY: false, verbosity: 'normal' },
				}),
				schema.builtins,
			);
		let filtered = readRootOutputFlags(useHelpArgv ? helpArgv : configArgv, schema.builtins).argv;
		let helpIndex: number | undefined;
		while (virtualHelp) {
			const head = scanRootHead(rootArgvHead(filtered), rootFlags, false);
			if (head.firstCommandToken !== 'help') break;
			helpIndex = argvSourceIndex(filtered, head.commandTokenIndex);
			filtered = sliceArgv(filtered, head.commandTokenIndex + 1);
		}
		return {
			result: dispatch(filtered, routes, [], rootFlags, settings),
			...(helpIndex !== undefined ? { helpIndex } : {}),
		};
	};
	const select = (
		flags: CommandSchema['flags'],
		accept: (result: DispatchResult) => boolean,
	): readonly string[] | undefined => {
		const marked = withHyphenOperands(tracked, flags, settings);
		if (marked === tracked) return undefined;
		const { result, helpIndex } = routeFor(marked);
		if (!accept(result)) return undefined;
		if (helpIndex === undefined) return marked;

		// Bare help discards everything preceding its route, so the target only owns the tail.
		const start = helpIndex + 1;
		const tail = sliceArgv(tracked, start);
		const markedTail = withHyphenOperands(tail, flags, settings);
		if (markedTail === tail) return undefined;
		const scoped = sliceArgv(tracked, 0);
		for (let index = 0; index < markedTail.length; index++) {
			if (isHyphenOperand(markedTail, index)) markHyphenOperand(scoped, start + index);
		}
		const checked = routeFor(scoped);
		return checked.helpIndex === helpIndex && accept(checked.result) ? scoped : undefined;
	};

	const markedRoute = findOperandRoute(argv, routes, (command, path) =>
		select(
			mergeCommandSchema(command, path).flags,
			(result) => result.kind !== 'unknown' && result.command === command,
		),
	);
	if (markedRoute !== undefined) return markedRoute;
	if (fallback !== undefined) {
		const marked = select(fallback.schema.flags, (result) =>
			selectsDefaultCommand(result, fallback),
		);
		if (marked !== undefined) return marked;
	}

	const { result } = routeFor(tracked);
	if (result.kind !== 'unknown') return argv;
	const parent = result.parentPath.at(-1);
	if (parent === undefined) return argv;
	const propagated = collectPropagatedFlagEntries(result.parentPath);
	return (
		select(
			{ ...Object.fromEntries(propagated), ...parent.flags },
			(checked) => checked.kind === 'unknown' && checked.parentPath.at(-1) === parent,
		) ?? argv
	);
}

/** Forward a bare help route while retaining the operand and boundary metadata. */
function forwardHelpArgv(argv: readonly string[]): readonly string[] {
	const result: string[] = [];
	const boundaries = new Set([argv.length]);
	for (const [index, token] of argv.entries()) {
		if (hasArgvBoundary(argv, index)) boundaries.add(index);
		pushArgvToken(result, argv, index, token);
	}
	result.push('--help');
	markArgvBoundaries(result, boundaries);
	return result;
}

/**
 * Decide what to do with an argv invocation before any command executes.
 *
 * Handles root interception (`--help`, `--version`, `--completions <shell>`,
 * bare `help` token), dispatches into the command tree, falls back to the
 * default command, and produces structured errors for unknown commands/flags.
 * @internal
 */
function planInvocation(options: PlanInvocationOptions): InvocationPlan {
	const helpOwned = builtinEnabled(options.schema.builtins, 'help');
	const rootOutputFlags = readRootOutputFlags(options.argv, options.schema.builtins);
	const filteredArgv = rootOutputFlags.argv;
	const filteredHead = rootArgvHead(filteredArgv);

	const defaultCommand = options.compiled.defaultCommand;
	const rootCommands = rootCommandMap(options.compiled, options.schema);
	// At the root, a default command's flags govern value-flag arity so a
	// space-separated value (`mycli --region eu`) is not misread as a command
	// name — both for root interception below and dispatch (see #25).
	const rootValueFlags =
		defaultCommand !== undefined
			? buildFlagLookup(defaultCommand.schema.flags, options.schema.flagSettings)
			: undefined;

	if (
		options.schema.version !== undefined &&
		(includesBeforeSeparator(options.argv, '--version') ||
			includesBeforeSeparator(options.argv, `-${options.schema.versionAlias ?? 'V'}`))
	) {
		return {
			kind: 'root-version',
			version: options.schema.version,
		};
	}

	if (options.schema.completionsFlag !== undefined) {
		const completionsOutcome = planCompletionsFlag(options.argv, options.schema.completionsFlag);
		if (completionsOutcome !== undefined) {
			return completionsOutcome;
		}
	}

	// `--help` / `-h` is intercepted at the root with the same positional reach as
	// `--version` (#29): a help flag preceded only by flags (no subcommand token)
	// is a root request, so `app --verbose --help` mirrors `app --verbose --version`.
	// A help flag *after* a subcommand token is left to that command's executor,
	// keeping `app sub --help` scoped to the subcommand (version stays global by
	// design — there is no per-command version).
	const headScan = scanRootHead(filteredHead, rootValueFlags, helpOwned);
	if (
		options.schema.completionsFlag?.alias === 'hidden' &&
		headScan.firstCommandToken === 'completions'
	) {
		const next = adjacentArgvValue(filteredHead, headScan.commandTokenIndex);
		return planCompletionShell(
			next?.startsWith('-') ? undefined : next,
			options.schema.completionsFlag,
		);
	}
	if (headScan.helpBeforeCommand !== undefined) {
		return {
			kind: 'root-help',
			help:
				headScan.helpBeforeCommand === 'all'
					? { ...options.help, showAdvanced: true }
					: options.help,
		};
	}

	// Bare `help` token: a root help request (or `<command> --help` forwarding)
	// when it is the first command token and no real `help` command is registered.
	if (helpOwned && headScan.firstCommandToken === 'help' && !rootCommands.has('help')) {
		const rest = sliceArgv(filteredArgv, headScan.commandTokenIndex + 1);
		if (rest.length === 0) {
			return {
				kind: 'root-help',
				help: options.help,
			};
		}

		return planInvocation({
			...options,
			argv: forwardHelpArgv(rest),
		});
	}

	const result = dispatch(
		filteredArgv,
		rootCommands,
		[],
		rootValueFlags,
		options.schema.flagSettings,
	);
	const selectedDefault =
		defaultCommand !== undefined && selectsDefaultCommand(result, defaultCommand)
			? defaultCommand
			: undefined;
	const selectedCommand = result.kind === 'unknown' ? selectedDefault : result.command;
	const helpTopics = selectedCommand?.schema.helpTopics;
	if (rootOutputFlags.kind === 'failed' && !(helpOwned && requestsHelp(filteredArgv, helpTopics))) {
		return { kind: 'dispatch-error', error: rootOutputFlags.error };
	}
	if (selectedDefault !== undefined) {
		return buildPlannerMatchOutcome(
			options,
			selectedDefault,
			[selectedDefault.schema],
			filteredArgv,
		);
	}

	// A CLI with no commands and no default is misconfigured: report NO_ACTION
	// even for a bare invocation, rather than masking it with empty root help.
	if (options.compiled.commands.length === 0 && defaultCommand === undefined) {
		return {
			kind: 'dispatch-error',
			error: new CLIError('No commands registered', {
				code: 'NO_ACTION',
				suggest: 'Add commands via .command() or .default() before calling .run()',
			}),
		};
	}

	if (filteredArgv.length === 0 && defaultCommand === undefined) {
		return {
			kind: 'root-help',
			help: options.help,
		};
	}

	switch (result.kind) {
		case 'unknown': {
			if (defaultCommand !== undefined && result.parentPath.length === 0) {
				const unknownFlag = findUnknownFlagBeforePositional(
					filteredArgv,
					defaultCommand.schema.flags,
					options.schema.flagSettings,
				);
				if (unknownFlag !== undefined) {
					return {
						kind: 'dispatch-error',
						error: new ParseError(`Unknown flag ${unknownFlag}`, {
							code: 'UNKNOWN_FLAG',
							...helpHint(options.schema.name, helpOwned),
						}),
					};
				}
			}

			if (result.input === '') {
				const unknownFlag = filteredArgv.find((token) => token.startsWith('-'));
				if (unknownFlag === undefined) {
					return {
						kind: 'root-help',
						help: options.help,
					};
				}

				return {
					kind: 'dispatch-error',
					error: new ParseError(`Unknown flag ${unknownFlag}`, {
						code: 'UNKNOWN_FLAG',
						...helpHint(options.schema.name, helpOwned),
					}),
				};
			}

			const suggestion = findClosestCommand(result.input, result.candidates);
			const scopePath =
				result.parentPath.length > 0
					? `${options.schema.name} ${result.parentPath.map((schema) => schema.name).join(' ')}`
					: options.schema.name;

			return {
				kind: 'dispatch-error',
				error: new ParseError(`Unknown command: ${result.input}`, {
					code: 'UNKNOWN_COMMAND',
					...(suggestion !== undefined
						? { suggest: `Did you mean '${suggestion}'?` }
						: helpHint(scopePath, helpOwned)),
				}),
			};
		}

		case 'needs-subcommand': {
			const helpMode = helpOwned
				? requestedHelpMode(result.remainingArgv, result.command.schema.helpTopics)
				: undefined;
			if (typeof helpMode === 'object' && !options.output.jsonMode) {
				return buildPlannerMatchOutcome(
					options,
					result.command,
					result.commandPath,
					result.remainingArgv,
				);
			}
			return {
				kind: 'needs-subcommand',
				command: result.command,
				commandPath: result.commandPath,
				help: {
					...scopeHelpToCommandPath(options, result.commandPath),
					...(helpMode === 'all' ? { showAdvanced: true } : {}),
				},
			};
		}

		case 'match':
			return buildPlannerMatchOutcome(
				options,
				result.command,
				result.commandPath,
				result.remainingArgv,
			);
	}
}

/** Whether execution renders framework help for the selected route. */
function isPlannedHelp(plan: InvocationPlan, builtins: BuiltinsConfig | undefined): boolean {
	return (
		plan.kind === 'root-help' ||
		plan.kind === 'needs-subcommand' ||
		(plan.kind === 'match' &&
			builtinEnabled(builtins, 'help') &&
			requestsHelp(plan.plan.argv, plan.plan.mergedSchema.helpTopics))
	);
}

/** Normalize help-only output flags using the same routing in preflight and execution. */
function helpOutputArgv(
	argv: readonly string[],
	helpOutput: ReturnType<typeof readHelpOutputFlags>,
) {
	return helpOutput.argv !== argv &&
		argv.some(
			(token, index) =>
				!isHyphenOperand(argv, index) &&
				(token === '-h' || token === 'help' || token === '--help' || token.startsWith('--help=')),
		)
		? helpOutput.argv
		: argv;
}

function planInvocationWithHelpOutput(
	options: PlanInvocationOptions,
	flags: HelpOutputFlags | undefined,
) {
	const { argv, schema } = options;
	const helpOutput =
		flags !== undefined && builtinEnabled(schema.builtins, 'help')
			? readHelpOutputFlags(argv, flags)
			: undefined;
	const helpArgv = helpOutput === undefined ? argv : helpOutputArgv(argv, helpOutput);
	const proposed = planInvocation({ ...options, argv: helpArgv });
	const plan =
		helpArgv !== argv && !isPlannedHelp(proposed, schema.builtins)
			? planInvocation(options)
			: proposed;
	return { plan, helpOutput };
}

export type {
	CommandExecutionPlan,
	DispatchErrorOutcome,
	DispatchOutcome,
	InvocationArgvSchema,
	InvocationPlan,
	NeedsSubcommandOutcome,
	OutputPolicy,
	PlanInvocationOptions,
	PlannerMatchOutcome,
	PlannerSchemaLike,
	RootCompletionsOutcome,
	RootHelpOutcome,
	RootVersionOutcome,
};
export {
	buildCommandExecutionPlan,
	buildRootCommandMap,
	canDelegateUnknownRootToDefault,
	invocationArgv,
	isPlannedHelp,
	mergeCommandSchema,
	planInvocation,
	planInvocationWithHelpOutput,
};
