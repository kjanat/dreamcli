/**
 * Indexed environment bindings: one input read from a numbered family of
 * environment variables.
 *
 * `.env('NAME')` reads one variable. Some protocols spread one logical value
 * across a counted family instead, the way Git's config environment does:
 *
 * ```text
 * GIT_CONFIG_COUNT=2
 * GIT_CONFIG_KEY_0=user.name   GIT_CONFIG_VALUE_0=Kaj
 * GIT_CONFIG_KEY_1=user.email  GIT_CONFIG_VALUE_1=kaj@example.com
 * ```
 *
 * An {@link IndexedEnvBinding} describes such a family as one env source: a
 * count variable that owns indices `0..count-1`, and one variable template per
 * entry (`value`) or per record field (`fields`). The binding stores logical
 * names only; expansion substitutes the base-10 index for `{index}` and nothing
 * else, so any name-level policy applied to the logical names (such as a
 * CLI-wide prefix) commutes with expansion.
 *
 * @module dreamcli/core/schema/env-binding
 */

import { CLIError } from '#internals/core/errors/index.ts';

/** The placeholder a member template expands with the zero-based entry index. */
const ENV_INDEX_PLACEHOLDER = '{index}';

/**
 * The largest count an indexed env family may declare.
 *
 * A count is read from the environment, so a typo or a hostile value must not
 * turn one variable into an unbounded number of lookups and allocations.
 *
 * @internal
 */
const MAX_INDEXED_ENV_COUNT = 10_000;

/**
 * An indexed env family whose entries are single values.
 *
 * ```text
 * SERVER_COUNT=2  SERVER_0=a.example.com  SERVER_1=b.example.com
 * ```
 *
 * reads as `['a.example.com', 'b.example.com']`.
 */
interface IndexedValueEnvBinding {
	/**
	 * Variable holding how many entries the family declares, as a canonical
	 * non-negative integer. When it is unset the env source supplies nothing;
	 * `0` supplies an explicit empty list.
	 */
	readonly count: string;
	/** Variable template for one entry, with `{index}` standing for the zero-based index. */
	readonly value: string;
	/** Not available on a value family; see {@link IndexedRecordEnvBinding}. */
	readonly fields?: never;
}

/**
 * An indexed env family whose entries are records, one variable per field.
 *
 * ```text
 * CONFIG_COUNT=1  CONFIG_KEY_0=user.name  CONFIG_VALUE_0=Kaj
 * ```
 *
 * with `fields: { key: 'CONFIG_KEY_{index}', value: 'CONFIG_VALUE_{index}' }`
 * reads as `[{ key: 'user.name', value: 'Kaj' }]`.
 */
interface IndexedRecordEnvBinding {
	/**
	 * Variable holding how many entries the family declares, as a canonical
	 * non-negative integer. When it is unset the env source supplies nothing;
	 * `0` supplies an explicit empty list.
	 */
	readonly count: string;
	/**
	 * One variable template per record field, each with `{index}` standing for
	 * the zero-based index. Every field is required for every declared entry.
	 */
	readonly fields: Readonly<Record<string, string>>;
	/** Not available on a record family; see {@link IndexedValueEnvBinding}. */
	readonly value?: never;
}

/**
 * A numbered family of environment variables read as one input's env source.
 *
 * Pass it to `.env()` in place of a variable name. The count variable decides
 * whether the env stage supplied a value at all, and how many entries it owns;
 * a declared entry with a missing member is an error, never a fallback to a
 * later source.
 */
type IndexedEnvBinding = IndexedValueEnvBinding | IndexedRecordEnvBinding;

/**
 * Why a variable name or template cannot take part in an indexed binding.
 *
 * @param name - The proposed count name or member template.
 * @param template - Whether the name is a member template, which must carry
 *   the placeholder.
 * @returns A description of the fault, or `undefined` when the name is valid.
 */
function envNameFault(name: unknown, template: boolean): string | undefined {
	if (typeof name !== 'string' || name.length === 0) return 'must be a non-empty string';
	if (name.includes('=') || name.includes('\0')) return "must not contain '=' or NUL";
	const rest = name.split(ENV_INDEX_PLACEHOLDER);
	const placeholders = rest.length - 1;
	if (rest.some((part) => part.includes('{') || part.includes('}'))) {
		return `must not contain braces other than the ${ENV_INDEX_PLACEHOLDER} placeholder`;
	}
	if (template && placeholders === 0) {
		return `must contain the ${ENV_INDEX_PLACEHOLDER} placeholder`;
	}
	if (!template && placeholders > 0) {
		return `must not contain the ${ENV_INDEX_PLACEHOLDER} placeholder`;
	}
	return undefined;
}

/**
 * The `'INVALID_SCHEMA'` error for one malformed part of an indexed binding.
 *
 * @param part - Which part of the binding is malformed (`count`, `value`, or `fields.<name>`).
 * @param fault - What is wrong with it.
 * @param suggest - How to fix it.
 * @returns The error to throw.
 */
function invalidBindingError(part: string, fault: string, suggest: string): CLIError {
	return new CLIError(`Indexed env binding '${part}' ${fault}`, {
		code: 'INVALID_SCHEMA',
		details: { field: 'envIndexed', part },
		suggest,
	});
}

/** Match a concrete name against every supported expansion of a template. */
function envTemplateMatcher(parts: string[]): (name: string) => boolean {
	const slots = parts.length - 1;
	const literalLength = parts.reduce((length, part) => length + part.length, 0);
	const firstLength = parts[0]?.length ?? 0;
	return (name) => {
		// Its length fixes the digit width; the first placeholder fixes every repeat.
		const width = (name.length - literalLength) / slots;
		if (width < 1 || !Number.isInteger(width)) return false;
		const digits = name.slice(firstLength, firstLength + width);
		const index = Number(digits);
		return (
			Number.isInteger(index) &&
			index >= 0 &&
			index < MAX_INDEXED_ENV_COUNT &&
			String(index) === digits &&
			parts.join(digits) === name
		);
	};
}

/** Find a concrete name shared by a member template and another member or count. */
function sharedEnvName(template: string, other: string): string | undefined {
	const parts = template.split(ENV_INDEX_PLACEHOLDER);
	const others = other.split(ENV_INDEX_PLACEHOLDER);
	if (others.length === 1) return envTemplateMatcher(parts)(other) ? other : undefined;

	// Most template pairs are clearly distinct from their literal ends alone.
	const compatible = (a: string, b: string) => a.startsWith(b) || b.startsWith(a);
	const last = parts.at(-1) ?? '';
	const otherLast = others.at(-1) ?? '';
	if (
		!compatible(parts[0] ?? '', others[0] ?? '') ||
		!(last.endsWith(otherLast) || otherLast.endsWith(last))
	) {
		return undefined;
	}

	const matches = envTemplateMatcher(others);
	for (let index = 0; index < MAX_INDEXED_ENV_COUNT; index++) {
		const name = parts.join(String(index));
		if (matches(name)) return name;
	}
	return undefined;
}

function checkEnvNames(part: string, template: string, earlier: string, other: string): void {
	const collision = sharedEnvName(template, earlier);
	if (collision !== undefined) {
		throw invalidBindingError(
			part,
			`can name the same variable '${collision}' as '${other}'`,
			'Give the count and every member a distinct variable name at every index',
		);
	}
}

/**
 * Validate an indexed binding and copy it into the frozen form a schema stores.
 *
 * Exactly one of `value` and `fields` must be present. The count names a plain
 * variable; every member template carries `{index}` and no other braces, so a
 * typo such as `{idx}` fails here rather than reading the literal name. Record
 * fields must be non-empty. The count and all expanded members must select
 * distinct variable names, even across entries.
 *
 * @param binding - The binding a builder or definition declares.
 * @returns A frozen copy, with record fields in declaration order.
 * @throws {CLIError} With code `'INVALID_SCHEMA'` on a malformed binding.
 * @internal
 */
function normalizeIndexedEnvBinding(binding: IndexedEnvBinding): IndexedEnvBinding {
	if (typeof binding !== 'object' || binding === null) {
		throw new CLIError('Indexed env binding must be an object', {
			code: 'INVALID_SCHEMA',
			details: { field: 'envIndexed' },
			suggest: "Pass { count, value } or { count, fields } to '.env()'",
		});
	}

	const countFault = envNameFault(binding.count, false);
	if (countFault !== undefined) {
		throw invalidBindingError(
			'count',
			countFault,
			'Name the variable that holds the number of entries, such as ITEM_COUNT',
		);
	}

	const hasValue = Object.hasOwn(binding, 'value') && binding.value !== undefined;
	const hasFields = Object.hasOwn(binding, 'fields') && binding.fields !== undefined;
	if (hasValue === hasFields) {
		throw new CLIError("Indexed env binding needs exactly one of 'value' and 'fields'", {
			code: 'INVALID_SCHEMA',
			details: { field: 'envIndexed' },
			suggest: "Use 'value' for a list of values or 'fields' for a list of records",
		});
	}

	if (hasValue) {
		const valueFault = envNameFault(binding.value, true);
		if (valueFault !== undefined) {
			throw invalidBindingError(
				'value',
				valueFault,
				`Use a template such as ITEM_${ENV_INDEX_PLACEHOLDER}`,
			);
		}
		const value = binding.value as string;
		checkEnvNames('value', value, binding.count, 'count');
		return Object.freeze({ count: binding.count, value });
	}

	const fields: unknown = binding.fields;
	if (typeof fields !== 'object' || fields === null || Array.isArray(fields)) {
		throw invalidBindingError(
			'fields',
			'must be an object mapping field names to templates',
			`Use { key: 'KEY_${ENV_INDEX_PLACEHOLDER}', value: 'VALUE_${ENV_INDEX_PLACEHOLDER}' }`,
		);
	}
	const entries = Object.entries(fields);
	if (entries.length === 0) {
		throw invalidBindingError(
			'fields',
			'must declare at least one field',
			"Declare a field per variable, or use 'value' for a list of values",
		);
	}
	const seen = new Map<string, string>();
	for (const [field, template] of entries) {
		if (field.length === 0) {
			throw invalidBindingError('fields', 'must not use an empty field name', 'Name every field');
		}
		const fault = envNameFault(template, true);
		if (fault !== undefined) {
			throw invalidBindingError(
				`fields.${field}`,
				fault,
				`Use a template such as ${field.toUpperCase()}_${ENV_INDEX_PLACEHOLDER}`,
			);
		}
		const other = seen.get(template as string);
		if (other !== undefined) {
			throw invalidBindingError(
				`fields.${field}`,
				`reuses the template of field '${other}'`,
				'Give every field its own variable template',
			);
		}
		checkEnvNames(`fields.${field}`, template as string, binding.count, 'count');
		for (const [earlier, previousField] of seen) {
			checkEnvNames(`fields.${field}`, template as string, earlier, `fields.${previousField}`);
		}
		seen.set(template as string, field);
	}
	return Object.freeze({
		count: binding.count,
		fields: Object.freeze(Object.fromEntries(entries) as Record<string, string>),
	});
}

/** Options accepted by `.env()` beside the variable name or indexed binding. */
interface EnvOptions {
	/**
	 * Read the name exactly as written, ignoring the CLI-wide namespace set by
	 * `CLIBuilder.envPrefix()`. Use it for variables the CLI does not own, such
	 * as `HOME`, `CI`, or a credential another tool exports.
	 *
	 * @defaultValue `false` (the name is relative to the CLI namespace)
	 */
	readonly absolute?: boolean;
	/**
	 * With `'missing'`, a zero-length value lets resolution continue to the next source.
	 * For indexed families this applies to the count variable only.
	 */
	readonly empty?: 'missing';
}

/** Validate the empty-value policy supplied by a builder or schema definition. */
function normalizeEnvEmpty(empty: EnvOptions['empty']): EnvOptions['empty'] {
	if (empty === undefined || empty === 'missing') return empty;
	throw new CLIError('Unknown empty environment value policy', {
		code: 'INVALID_SCHEMA',
		details: { field: 'envEmpty' },
		suggest: "Use 'missing' or omit the empty policy",
	});
}

/**
 * Turn a name into an environment-variable identifier, the one rule both a
 * derived prefix and a derived variable name follow.
 *
 * CamelCase word boundaries become `_` first (`apiToken` → `api_Token`,
 * `HTTPProxy` → `HTTP_Proxy`), then the text is uppercased, each run of
 * characters outside `[A-Z0-9]` becomes one `_`, and leading and trailing
 * separators are dropped.
 *
 * @param name - The name to convert.
 * @returns The identifier, or `''` when no letter or digit survives.
 */
function envIdentifier(name: string): string {
	return name
		.replace(/([a-z0-9])([A-Z])/g, '$1_$2')
		.replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
		.toUpperCase()
		.replace(/[^A-Z0-9]+/g, '_')
		.replace(/^_+|_+$/g, '');
}

/**
 * Derive a CLI environment namespace from a declared CLI name.
 *
 * The name becomes an identifier under the same rule as a derived variable
 * name, then `_` is appended: `foo` → `FOO_`, `foo-bar`, `foo.bar`, and
 * `fooBar` → `FOO_BAR_`, `my cool cli` → `MY_COOL_CLI_`.
 *
 * @param name - The declared CLI name.
 * @returns The derived prefix.
 * @throws {CLIError} With code `'INVALID_SCHEMA'` when no letter or digit survives.
 * @internal
 */
function deriveEnvPrefix(name: string): string {
	const core = envIdentifier(name);
	if (core === '') {
		throw new CLIError(`Cannot derive an env prefix from the CLI name '${name}'`, {
			code: 'INVALID_SCHEMA',
			details: { field: 'envPrefix', name },
			suggest: "Pass the prefix explicitly, such as .envPrefix('ACME_')",
		});
	}
	return `${core}_`;
}

/**
 * Whether `.env()` received an indexed binding rather than options.
 *
 * Any object carrying `count`, `value`, or `fields` is read as a binding, so a
 * malformed one still reaches {@link normalizeIndexedEnvBinding} and fails
 * there instead of being mistaken for a derived name.
 *
 * @param value - The first argument `.env()` received, when not a string.
 * @returns `true` when the argument describes an indexed family.
 * @internal
 */
function isIndexedEnvBinding(
	value: IndexedEnvBinding | EnvOptions | undefined,
): value is IndexedEnvBinding {
	return (
		typeof value === 'object' &&
		value !== null &&
		(Object.hasOwn(value, 'count') ||
			Object.hasOwn(value, 'value') ||
			Object.hasOwn(value, 'fields'))
	);
}

/**
 * Derive the environment variable an input reads from its own name, for
 * `.env()` called without one.
 *
 * Word boundaries in camelCase become `_` first, so the two spellings
 * spelling parity treats as one flag derive one variable: `api-token` and
 * `apiToken` both read `API_TOKEN`, and `HTTPProxy` reads `HTTP_PROXY`. Then
 * the name is uppercased, each run of characters outside `[A-Z0-9]` becomes
 * one `_`, and leading and trailing separators are dropped. The result is
 * logical, so a CLI namespace still applies unless the binding is absolute.
 *
 * @param name - The flag or arg name the input is registered under.
 * @returns The derived variable name.
 * @throws {CLIError} With code `'INVALID_SCHEMA'` when no letter or digit survives.
 * @internal
 */
function deriveEnvName(name: string): string {
	const derived = envIdentifier(name);
	if (derived === '') {
		throw new CLIError(`Cannot derive an env variable name from the input name '${name}'`, {
			code: 'INVALID_SCHEMA',
			details: { field: 'envFromName', name },
			suggest: "Name the variable explicitly, such as .env('TOKEN')",
		});
	}
	return derived;
}

/**
 * Validate an explicit CLI environment namespace.
 *
 * The prefix is used verbatim, separator included, so `'ACME_'` turns `TOKEN`
 * into `ACME_TOKEN` and `'ACME'` into `ACMETOKEN`. It must be non-empty and
 * carry no `=`, NUL, or brace, since it is prepended to indexed templates too.
 *
 * @param prefix - The prefix a caller declared.
 * @returns The same prefix.
 * @throws {CLIError} With code `'INVALID_SCHEMA'` on an unusable prefix.
 * @internal
 */
function normalizeEnvPrefix(prefix: string): string {
	const fault =
		typeof prefix !== 'string' || prefix.length === 0
			? 'must be a non-empty string'
			: /[={}\0]/.test(prefix)
				? "must not contain '=', braces, or NUL"
				: undefined;
	if (fault !== undefined) {
		throw new CLIError(`Env prefix ${fault}`, {
			code: 'INVALID_SCHEMA',
			details: { field: 'envPrefix' },
			suggest: "Use a prefix such as 'ACME_', or call .envPrefix() to derive one from the CLI name",
		});
	}
	return prefix;
}

/**
 * The concrete variable name an env binding reads.
 *
 * A relative name takes the CLI namespace; an absolute one, or any name when
 * no namespace is set, is read as written. This is the one place a logical
 * name becomes a concrete one.
 *
 * @param name - The logical name a schema declares.
 * @param prefix - The CLI namespace, or `undefined` when none applies.
 * @param absolute - Whether the binding opted out of the namespace.
 * @returns The concrete variable name.
 * @internal
 */
function effectiveEnvName(name: string, prefix: string | undefined, absolute: boolean): string {
	return absolute || prefix === undefined ? name : `${prefix}${name}`;
}

/**
 * The concrete form of an indexed binding: the namespace applied to the count
 * and to every member template.
 *
 * A prefix carries no braces, so prefixing before expansion names the same
 * variables as expanding first and prefixing after.
 *
 * @param binding - A normalized indexed binding with logical names.
 * @param prefix - The CLI namespace, or `undefined` when none applies.
 * @param absolute - Whether the binding opted out of the namespace.
 * @returns The binding with concrete names, or the same binding when none change.
 * @internal
 */
function effectiveIndexedEnvBinding(
	binding: IndexedEnvBinding,
	prefix: string | undefined,
	absolute: boolean,
): IndexedEnvBinding {
	if (absolute || prefix === undefined) return binding;
	const count = `${prefix}${binding.count}`;
	return binding.fields === undefined
		? { count, value: `${prefix}${binding.value}` }
		: {
				count,
				fields: Object.fromEntries(
					Object.entries(binding.fields).map(([field, template]) => [
						field,
						`${prefix}${template}`,
					]),
				),
			};
}

/**
 * Expand a member template for one entry.
 *
 * @param template - A validated member template.
 * @param index - The zero-based entry index.
 * @returns The concrete variable name.
 * @internal
 */
function expandEnvTemplate(template: string, index: number): string {
	return template.replaceAll(ENV_INDEX_PLACEHOLDER, String(index));
}

/**
 * The member templates of a binding, as `[field, template]` pairs.
 *
 * A value family has one member and no field name.
 *
 * @param binding - A normalized indexed binding.
 * @returns The templates each entry reads, in field declaration order.
 * @internal
 */
function indexedEnvMembers(
	binding: IndexedEnvBinding,
): readonly (readonly [field: string | undefined, template: string])[] {
	return binding.fields === undefined
		? [[undefined, binding.value]]
		: Object.entries(binding.fields);
}

/**
 * Render a binding for help: the member templates joined with `+`, then the
 * count variable.
 *
 * @param binding - A normalized indexed binding.
 * @returns Text such as `KEY_{index} + VALUE_{index}, count: CONFIG_COUNT`.
 * @internal
 */
function formatIndexedEnvBinding(binding: IndexedEnvBinding): string {
	const templates = indexedEnvMembers(binding).map(([, template]) => template);
	return `${templates.join(' + ')}, count: ${binding.count}`;
}

export type { EnvOptions, IndexedEnvBinding, IndexedRecordEnvBinding, IndexedValueEnvBinding };
export {
	deriveEnvName,
	deriveEnvPrefix,
	ENV_INDEX_PLACEHOLDER,
	effectiveEnvName,
	effectiveIndexedEnvBinding,
	expandEnvTemplate,
	formatIndexedEnvBinding,
	indexedEnvMembers,
	isIndexedEnvBinding,
	MAX_INDEXED_ENV_COUNT,
	normalizeEnvEmpty,
	normalizeEnvPrefix,
	normalizeIndexedEnvBinding,
};
