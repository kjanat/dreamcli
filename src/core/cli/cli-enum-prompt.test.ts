import { expect, it } from 'vitest';
import { loadTerminal } from '#internals/core/feature-loaders.ts';
import { arg } from '#internals/core/schema/arg.ts';
import { command } from '#internals/core/schema/command.ts';
import { flag } from '#internals/core/schema/flag.ts';
import { cli } from './index.ts';

const regions = ['us', 'eu'] as const;
const prompt = { kind: 'input', message: 'Region?' } as const;

it.each(['flag', 'arg'] as const)(
	'retries an off-list text answer for an enum %s',
	async (surface) => {
		const answers = ['typo', ' eu '];
		const messages: string[] = [];
		const createTerminalPrompter = await loadTerminal();
		const prompter = createTerminalPrompter(
			async () => answers.shift() ?? null,
			(text) => messages.push(text),
		);
		const app = cli('test').command(
			surface === 'flag'
				? command('deploy')
						.flag('region', flag.enum(regions).prompt(prompt))
						.action(({ flags, out }) => out.log(flags.region ?? 'missing'))
				: command('deploy')
						.arg('region', arg.enum(regions).prompt(prompt))
						.action(({ args, out }) => out.log(args.region ?? 'missing')),
		);

		const result = await app.execute(['deploy'], { prompter });

		expect(result.exitCode).toBe(0);
		expect(result.stdout).toEqual(['eu\n']);
		expect(messages).toEqual(['Region?: ', 'Please enter one of: us, eu.\n', 'Region?: ']);
		expect(answers).toEqual([]);
	},
);

it('retries an off-list scripted answer without changing blank default fallback', async () => {
	const app = cli('test').command(
		command('deploy')
			.flag('region', flag.enum(regions).prompt(prompt).default('us'))
			.action(({ flags, out }) => out.log(flags.region)),
	);

	const corrected = await app.execute(['deploy'], { answers: ['typo', 'eu'] });
	const skipped = await app.execute(['deploy'], { answers: [''] });

	expect(corrected.exitCode).toBe(0);
	expect(corrected.stdout).toEqual(['eu\n']);
	expect(skipped.exitCode).toBe(0);
	expect(skipped.stdout).toEqual(['us\n']);
});
