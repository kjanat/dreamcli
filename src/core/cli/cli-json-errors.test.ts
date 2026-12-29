import { describe, expect, it } from 'vitest';
import { CLIError } from '#internals/core/errors/index.ts';
import { stripAnsi } from '#internals/core/help/ansi.ts';
import { arg } from '#internals/core/schema/arg.ts';
import { command } from '#internals/core/schema/command.ts';
import { runCommand } from '#internals/core/testkit/index.ts';
import { createTestAdapter, ExitError } from '#internals/runtime/index.ts';
import { cli } from './index.ts';

function commands() {
	const data = command('data').action(({ out }) => {
		out.json({ items: [1, 2], jsonMode: out.jsonMode });
	});
	const fail = command('fail').action(() => {
		throw new CLIError('Something broke', {
			code: 'BROKEN',
			exitCode: 3,
			suggest: 'Try again',
			details: { kind: 'example' },
		});
	});
	const required = command('required')
		.arg('name', arg.string())
		.action(() => {});
	return { data, fail, required };
}

function app() {
	const { data, fail, required } = commands();
	return cli('test').version('1.0.0').command(data).command(fail).command(required);
}

describe('jsonErrors', () => {
	it('keeps normal TTY JSON output indented and colored', async () => {
		const result = await app().execute(['data'], {
			jsonErrors: true,
			isTTY: true,
			color: true,
		});
		const output = result.stdout.join('');
		expect(result.exitCode).toBe(0);
		expect(result.stderr).toEqual([]);
		expect(output).not.toBe(stripAnsi(output));
		expect(stripAnsi(output)).toBe(
			`${JSON.stringify({ items: [1, 2], jsonMode: false }, null, 2)}\n`,
		);
	});

	it('keeps piped JSON compact and retains explicit --json mode', async () => {
		const cli = app();
		expect((await cli.execute(['data'], { jsonErrors: true, isTTY: false })).stdout).toEqual([
			'{"items":[1,2],"jsonMode":false}\n',
		]);
		expect(
			(await cli.execute(['data', '--json'], { jsonErrors: true, isTTY: true, color: true }))
				.stdout,
		).toEqual(['{"items":[1,2],"jsonMode":true}\n']);
	});

	it('preserves text help and stdout version', async () => {
		const cli = app();
		const help = await cli.execute(['--help'], { jsonErrors: true });
		expect(help.stdout.join('')).toContain('Usage: test');
		expect(await cli.execute(['--version'], { jsonErrors: true })).toMatchObject({
			exitCode: 0,
			stdout: ['1.0.0\n'],
			stderr: [],
		});
		expect(JSON.parse((await cli.execute(['--help', '--json'])).stdout[0] ?? '')).toMatchObject({
			name: 'test',
		});
	});

	it.each([
		{ argv: ['fail'], code: 'BROKEN', exitCode: 3 },
		{ argv: ['required'], code: 'REQUIRED_ARG', exitCode: 2 },
		{ argv: ['data', '--unknown'], code: 'UNKNOWN_FLAG', exitCode: 2 },
		{ argv: ['unknown'], code: 'UNKNOWN_COMMAND', exitCode: 2 },
		{ argv: ['data', '--json=invalid'], code: 'INVALID_VALUE', exitCode: 2 },
	])('renders $code errors without JSON mode', async ({ argv, code, exitCode }) => {
		const result = await app().execute(argv, { jsonErrors: true });
		expect(result.error?.code).toBe(code);
		expect(result.exitCode).toBe(exitCode);
		expect(result.stderr).toEqual([]);
		expect(result.stdout).toEqual([`${JSON.stringify({ error: result.error?.toJSON() })}\n`]);
	});

	it('renders TTY errors using the same JSON formatting as results', async () => {
		const result = await app().execute(['fail'], {
			jsonErrors: true,
			isTTY: true,
			color: true,
		});
		const output = result.stdout.join('');
		expect(result.stderr).toEqual([]);
		expect(output).not.toBe(stripAnsi(output));
		expect(stripAnsi(output)).toBe(
			`${JSON.stringify({ error: result.error?.toJSON() }, null, 2)}\n`,
		);
	});

	it('keeps JSON errors when --json=false disables full JSON mode', async () => {
		const cli = app();
		const options = { jsonMode: true, jsonErrors: true, isTTY: true, color: false };
		const data = await cli.execute(['data', '--json=false'], options);
		expect(data.stdout).toEqual([
			`${JSON.stringify({ items: [1, 2], jsonMode: false }, null, 2)}\n`,
		]);
		const result = await cli.execute(['fail', '--json=false'], options);
		expect(result.stdout).toEqual([
			`${JSON.stringify({ error: result.error?.toJSON() }, null, 2)}\n`,
		]);
		expect(result.stderr).toEqual([]);
	});

	it('leaves text errors as the default and explicit --json as JSON', async () => {
		const cli = app();
		const text = await cli.execute(['fail', '--json=false'], { jsonMode: true });
		expect(text.stdout).toEqual([]);
		expect(text.stderr).toEqual(['Something broke\n', 'Suggestion: Try again\n']);
		const json = await cli.execute(['fail', '--json'], { jsonErrors: false });
		expect(json.stdout).toEqual([`${JSON.stringify({ error: json.error?.toJSON() })}\n`]);
		expect(json.stderr).toEqual([]);
	});

	it('renders missing-shell completion errors as JSON', async () => {
		const result = await app().completions({ as: 'flag' }).execute(['--completions'], {
			jsonErrors: true,
			env: {},
		});
		expect(result.error?.code).toBe('MISSING_VALUE');
		expect(result.stdout).toEqual([`${JSON.stringify({ error: result.error?.toJSON() })}\n`]);
		expect(result.stderr).toEqual([]);
	});

	it('retains the setting for inspected commands resumed later', async () => {
		const inspected = await app().inspect(['fail'], { jsonErrors: true });
		expect(inspected.kind).toBe('match');
		if (inspected.kind !== 'match') throw new Error('Expected a matched command');
		const result = await inspected.execute();
		expect(result.stdout).toEqual([`${JSON.stringify({ error: result.error?.toJSON() })}\n`]);
		expect(result.stderr).toEqual([]);
	});

	it.each([
		{ argv: ['data'], exitCode: 0, code: undefined },
		{ argv: ['fail'], exitCode: 3, code: 'BROKEN' },
		{ argv: ['data', '--config', '/missing.json'], exitCode: 1, code: 'CONFIG_NOT_FOUND' },
	])('honors jsonErrors in .run() for $argv', async ({ argv, exitCode, code }) => {
		const stdout: string[] = [];
		const stderr: string[] = [];
		const adapter = createTestAdapter({
			argv: ['node', 'test', ...argv],
			isTTY: true,
			stdout: (line) => stdout.push(line),
			stderr: (line) => stderr.push(line),
		});
		await expect(
			app().config('test').run({ adapter, jsonErrors: true, color: false }),
		).rejects.toEqual(new ExitError(exitCode));
		expect(stderr).toEqual([]);
		expect(stdout).toHaveLength(1);
		const value = JSON.parse(stdout[0] ?? '');
		expect(stdout[0]).toBe(`${JSON.stringify(value, null, 2)}\n`);
		if (code !== undefined) expect(value.error.code).toBe(code);
		else expect(value).toEqual({ items: [1, 2], jsonMode: false });
	});
});

describe('runCommand jsonErrors', () => {
	it('retains normal TTY formatting', async () => {
		const result = await runCommand(commands().data, [], {
			jsonErrors: true,
			isTTY: true,
			color: false,
		});
		expect(result.stdout).toEqual([
			`${JSON.stringify({ items: [1, 2], jsonMode: false }, null, 2)}\n`,
		]);
	});

	it.each([
		{ cmd: commands().fail, argv: [], code: 'BROKEN' },
		{ cmd: commands().required, argv: [], code: 'REQUIRED_ARG' },
		{ cmd: commands().data, argv: ['--json=invalid'], code: 'INVALID_VALUE' },
		{ cmd: command('empty'), argv: [], code: 'NO_ACTION' },
	])('renders $code through the testkit', async ({ cmd, argv, code }) => {
		const result = await runCommand(cmd, argv, { jsonErrors: true });
		expect(result.error?.code).toBe(code);
		expect(result.stdout).toEqual([`${JSON.stringify({ error: result.error?.toJSON() })}\n`]);
		expect(result.stderr).toEqual([]);
	});
});
