/** Shared text normalization and validation for terminal, scripted, and hosted prompts.
 * @module dreamcli/core/prompt/text
 * @internal
 */
import type { PasswordPromptConfig } from '#internals/core/schema/prompt.ts';
import type { ResolvedInputPromptConfig } from './index.ts';

/** An accepted value or a reason to request another answer. */
type TextAnswer =
	| { readonly ok: true; readonly value: string }
	| {
			readonly ok: false;
			readonly message: string;
			readonly reason: 'empty' | 'choice' | 'validation';
	  };

/** Apply prompt text policy without touching password whitespace. */
export async function prepareTextAnswer(
	config: ResolvedInputPromptConfig | PasswordPromptConfig,
	answer: string,
): Promise<TextAnswer> {
	const text = config.kind === 'input' && config.trim !== false ? answer.trim() : answer;
	const fallback = text === '' && config.kind === 'input' ? config.default : undefined;
	const value = fallback ?? text;
	if (text === '' && fallback === undefined) {
		if ((config.empty ?? (config.kind === 'password' ? 'retry' : 'skip')) === 'retry') {
			return { ok: false, message: 'Please enter a value.', reason: 'empty' };
		}
		if (config.kind === 'input' && (config.empty ?? 'skip') === 'skip') return { ok: true, value };
	}
	if (config.kind === 'input' && config.enumValues?.length && !config.enumValues.includes(value)) {
		return {
			ok: false,
			message: `Please enter one of: ${config.enumValues.join(', ')}.`,
			reason: 'choice',
		};
	}
	if (fallback !== undefined) return { ok: true, value };
	const result = await config.validate?.(value);
	return result === undefined || result === true
		? { ok: true, value }
		: { ok: false, message: result, reason: 'validation' };
}
