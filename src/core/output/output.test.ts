import type { Colors } from 'ansispeck';
import { describe, expect, expectTypeOf, it } from 'vitest';
import type { Out } from '#internals/core/schema/command.ts';
import type { CapturedOutput, OutputOptions, Verbosity, WriteFn } from './index.ts';
import {
	createCaptureOutput,
	createOutput,
	getRequestedExitCode,
	OutputChannel,
	resolveHyperlinkOverride,
} from './index.ts';

// --- createOutput — factory

describe('createOutput', () => {
	it('returns an object satisfying the Out interface', () => {
		const out = createOutput();
		expectTypeOf(out).toExtend<Out>();
		expect(typeof out.log).toBe('function');
		expect(typeof out.info).toBe('function');
		expect(typeof out.warn).toBe('function');
		expect(typeof out.error).toBe('function');
		expect(typeof out.setExitCode).toBe('function');
	});

	it('discards output when no writers are provided', () => {
		const out = createOutput();
		// Should not throw — output silently discarded
		expect(() => {
			out.log('hello');
			out.info('info');
			out.warn('warn');
			out.error('err');
		}).not.toThrow();
	});

	it('routes log to stdout writer', () => {
		const lines: string[] = [];
		const out = createOutput({ stdout: (s) => lines.push(s) });
		out.log('hello');
		expect(lines).toEqual(['hello\n']);
	});

	it('routes info to stdout writer', () => {
		const lines: string[] = [];
		const out = createOutput({ stdout: (s) => lines.push(s) });
		out.info('details');
		expect(lines).toEqual(['details\n']);
	});

	it('routes warn to stderr writer', () => {
		const lines: string[] = [];
		const out = createOutput({ stderr: (s) => lines.push(s) });
		out.warn('careful');
		expect(lines).toEqual(['careful\n']);
	});

	it('routes error to stderr writer', () => {
		const lines: string[] = [];
		const out = createOutput({ stderr: (s) => lines.push(s) });
		out.error('boom');
		expect(lines).toEqual(['boom\n']);
	});

	it('separates stdout and stderr traffic', () => {
		const stdoutLines: string[] = [];
		const stderrLines: string[] = [];
		const out = createOutput({
			stdout: (s) => stdoutLines.push(s),
			stderr: (s) => stderrLines.push(s),
		});
		out.log('out1');
		out.info('out2');
		out.warn('err1');
		out.error('err2');
		expect(stdoutLines).toEqual(['out1\n', 'out2\n']);
		expect(stderrLines).toEqual(['err1\n', 'err2\n']);
	});
});

// --- Destructuring — methods stay bound to the instance

describe('destructured methods', () => {
	it('text methods work when destructured off the instance', () => {
		const [out, captured] = createCaptureOutput();
		const { log, info, warn, error } = out;

		log('hi');
		info('details');
		warn('careful');
		error('boom');

		expect(captured.stdout).toEqual(['hi\n', 'details\n']);
		expect(captured.stderr).toEqual(['careful\n', 'boom\n']);
	});

	it('json works when destructured off the instance', () => {
		const [out, captured] = createCaptureOutput();
		const { json } = out;

		json({ ok: true });

		expect(captured.stdout).toEqual(['{"ok":true}\n']);
	});

	it('setExitCode works when destructured off the instance', () => {
		const out = createOutput();
		const { setExitCode } = out;

		setExitCode(5);

		expect(getRequestedExitCode(out)).toBe(5);
	});
});

// --- Exit code requests

describe('exit code requests', () => {
	it('records a requested exit code', () => {
		const out = createOutput();

		out.setExitCode(7);

		expect(getRequestedExitCode(out)).toBe(7);
	});

	it('uses the last requested exit code', () => {
		const out = createOutput();

		out.setExitCode(3);
		out.setExitCode(8);

		expect(getRequestedExitCode(out)).toBe(8);
	});

	it('rejects invalid exit codes', () => {
		const out = createOutput();

		expect(() => out.setExitCode(-1)).toThrow(RangeError);
		expect(() => out.setExitCode(1.5)).toThrow(RangeError);
		expect(() => out.setExitCode(Number.POSITIVE_INFINITY)).toThrow(RangeError);
		expect(() => out.setExitCode(256)).toThrow(RangeError);
	});
});

// --- Verbosity — quiet mode

describe('verbosity', () => {
	it('emits all messages in normal mode', () => {
		const [out, captured] = createCaptureOutput({ verbosity: 'normal' });
		out.log('log');
		out.info('info');
		out.warn('warn');
		out.error('error');
		expect(captured.stdout).toEqual(['log\n', 'info\n']);
		expect(captured.stderr).toEqual(['warn\n', 'error\n']);
	});

	it('suppresses info in quiet mode', () => {
		const [out, captured] = createCaptureOutput({ verbosity: 'quiet' });
		out.log('log');
		out.info('info');
		out.warn('warn');
		out.error('error');
		expect(captured.stdout).toEqual(['log\n']);
		expect(captured.stderr).toEqual(['warn\n', 'error\n']);
	});

	it('defaults to normal verbosity', () => {
		const [out, captured] = createCaptureOutput();
		out.info('visible');
		expect(out.verbosity).toBe('normal');
		expect(captured.stdout).toEqual(['visible\n']);
	});

	it('exposes quiet verbosity on the public output channel', () => {
		const out = createOutput({ verbosity: 'quiet' });
		expect(out.verbosity).toBe('quiet');
	});
});

// --- status() — quiet-suppressible stderr channel

describe('status', () => {
	it('writes to stderr, keeping stdout clean', () => {
		const [out, captured] = createCaptureOutput();
		out.status('Wrote dist/app.js');
		expect(captured.stdout).toEqual([]);
		expect(captured.stderr).toEqual(['Wrote dist/app.js\n']);
	});

	it('is suppressed in quiet mode', () => {
		const [out, captured] = createCaptureOutput({ verbosity: 'quiet' });
		out.status('Wrote dist/app.js');
		expect(captured.stderr).toEqual([]);
	});

	it('stays on stderr in JSON mode', () => {
		const [out, captured] = createCaptureOutput({ jsonMode: true });
		out.status('Wrote dist/app.js');
		out.json({ ok: true });
		expect(captured.stdout).toEqual(['{"ok":true}\n']);
		expect(captured.stderr).toEqual(['Wrote dist/app.js\n']);
	});

	it('keeps working when destructured off out', () => {
		const [out, captured] = createCaptureOutput();
		const { status } = out;
		status('detached');
		expect(captured.stderr).toEqual(['detached\n']);
	});
});

// --- TTY detection

describe('isTTY', () => {
	it('defaults to false', () => {
		const out = createOutput() as OutputChannel;
		expect(out.options.isTTY).toBe(false);
	});

	it('reflects the provided value', () => {
		const outTTY = createOutput({ isTTY: true }) as OutputChannel;
		const outPiped = createOutput({ isTTY: false }) as OutputChannel;
		expect(outTTY.options.isTTY).toBe(true);
		expect(outPiped.options.isTTY).toBe(false);
	});

	it('is accessible on the OutputChannel for downstream consumers', () => {
		const out = createOutput({ isTTY: true }) as OutputChannel;
		expect(out.options.isTTY).toBe(true);
	});
});

// --- Hyperlink support gate

describe('isHyperlinkSupported', () => {
	it('falls back to isTTY when no override is set', () => {
		expect(createOutput({ isTTY: true }).isHyperlinkSupported).toBe(true);
		expect(createOutput({ isTTY: false }).isHyperlinkSupported).toBe(false);
	});

	it.each([false, true])('applies the hyperlink policy to the palette with color=%s', (color) => {
		const url = 'https://example.com/';
		const linked = createOutput({ color, isTTY: false, hyperlinks: true });
		const plain = createOutput({ color, isTTY: true, hyperlinks: false });
		expect(linked.color.link(url, 'docs')).toBe(`\x1b]8;;${url}\x1b\\docs\x1b]8;;\x1b\\`);
		expect(plain.color.link(url, 'docs')).toBe('docs');
	});

	it('keeps JSON string values plain on a TTY, including when links are forced', () => {
		for (const options of [{}, { hyperlinks: true }]) {
			const [out, captured] = createCaptureOutput({ isTTY: true, jsonMode: true, ...options });
			out.json({ name: out.color.link('https://example.com/', 'Scotch Bonnet') });
			expect(out.isHyperlinkSupported).toBe(false);
			expect(JSON.parse(captured.stdout.join(''))).toEqual({ name: 'Scotch Bonnet' });
		}
	});

	it('explicit hyperlinks option wins over isTTY', () => {
		expect(createOutput({ isTTY: false, hyperlinks: true }).isHyperlinkSupported).toBe(true);
		expect(createOutput({ isTTY: true, hyperlinks: false }).isHyperlinkSupported).toBe(false);
	});
});

// --- resolveHyperlinkOverride — env/argv precedence

describe('resolveHyperlinkOverride', () => {
	it('returns undefined when nothing forces a decision', () => {
		expect(resolveHyperlinkOverride({}, [])).toBeUndefined();
	});

	it('NO_HYPERLINKS forces off', () => {
		expect(resolveHyperlinkOverride({ NO_HYPERLINKS: '1' }, [])).toBe(false);
	});

	it('--no-hyperlinks forces off', () => {
		expect(resolveHyperlinkOverride({}, ['--no-hyperlinks'])).toBe(false);
	});

	it('FORCE_HYPERLINKS forces on', () => {
		expect(resolveHyperlinkOverride({ FORCE_HYPERLINKS: '1' }, [])).toBe(true);
	});

	it('--hyperlinks forces on', () => {
		expect(resolveHyperlinkOverride({}, ['--hyperlinks'])).toBe(true);
	});

	it('--hyperlinks overrides NO_HYPERLINKS', () => {
		expect(resolveHyperlinkOverride({ NO_HYPERLINKS: '1' }, ['--hyperlinks'])).toBe(true);
	});

	it('--no-hyperlinks overrides FORCE_HYPERLINKS', () => {
		expect(resolveHyperlinkOverride({ FORCE_HYPERLINKS: '1' }, ['--no-hyperlinks'])).toBe(false);
	});

	it('NO_HYPERLINKS wins when both environment variables are present', () => {
		expect(resolveHyperlinkOverride({ NO_HYPERLINKS: '1', FORCE_HYPERLINKS: '1' }, [])).toBe(false);
	});

	it('--no-hyperlinks wins when both flags are present', () => {
		expect(resolveHyperlinkOverride({}, ['--hyperlinks', '--no-hyperlinks'])).toBe(false);
	});

	it('ignores flag tokens after the `--` separator', () => {
		expect(resolveHyperlinkOverride({}, ['deploy', '--', '--no-hyperlinks'])).toBeUndefined();
		expect(resolveHyperlinkOverride({}, ['deploy', '--', '--hyperlinks'])).toBeUndefined();
	});

	it('honors flag tokens before the `--` separator', () => {
		expect(resolveHyperlinkOverride({}, ['--no-hyperlinks', '--', 'positional'])).toBe(false);
	});
});

// --- createCaptureOutput — test helper

describe('createCaptureOutput', () => {
	it('returns [Out, CapturedOutput] tuple', () => {
		const result = createCaptureOutput();
		expect(Array.isArray(result)).toBe(true);
		expect(result).toHaveLength(2);
		const [out, captured] = result;
		expectTypeOf(out).toExtend<Out>();
		expectTypeOf(captured).toExtend<CapturedOutput>();
	});

	it('captures stdout and stderr separately', () => {
		const [out, captured] = createCaptureOutput();
		out.log('a');
		out.info('b');
		out.warn('c');
		out.error('d');
		expect(captured.stdout).toEqual(['a\n', 'b\n']);
		expect(captured.stderr).toEqual(['c\n', 'd\n']);
	});

	it('starts with empty buffers', () => {
		const [, captured] = createCaptureOutput();
		expect(captured.stdout).toEqual([]);
		expect(captured.stderr).toEqual([]);
	});

	it('respects verbosity option', () => {
		const [out, captured] = createCaptureOutput({ verbosity: 'quiet' });
		out.info('suppressed');
		expect(captured.stdout).toEqual([]);
	});

	it('respects isTTY option', () => {
		const [out] = createCaptureOutput({ isTTY: true });
		const channel = out as OutputChannel;
		expect(channel.options.isTTY).toBe(true);
	});
});

// --- OutputChannel — direct construction

describe('OutputChannel', () => {
	it('can be constructed directly with resolved options', () => {
		const lines: string[] = [];
		const channel = new OutputChannel({
			stdout: (s) => lines.push(s),
			stderr: (s) => lines.push(s),
			isTTY: false,
			verbosity: 'normal',
			jsonMode: false,
			color: false,
			isHyperlinkSupported: false,
		});
		channel.log('test');
		expect(lines).toEqual(['test\n']);
	});

	it('exposes resolved options', () => {
		const channel = new OutputChannel({
			stdout: () => {},
			stderr: () => {},
			isTTY: true,
			verbosity: 'quiet',
			jsonMode: false,
			color: false,
			isHyperlinkSupported: false,
		});
		expect(channel.options.isTTY).toBe(true);
		expect(channel.options.verbosity).toBe('quiet');
	});

	it('stores an explicit output policy snapshot', () => {
		const channel = new OutputChannel({
			stdout: () => {},
			stderr: () => {},
			isTTY: true,
			verbosity: 'quiet',
			jsonMode: true,
			color: false,
			isHyperlinkSupported: false,
		});
		expect(channel.policy).toEqual({
			jsonMode: true,
			isTTY: true,
			verbosity: 'quiet',
		});
	});
});

// --- Newline behavior

describe('newline handling', () => {
	it('appends newline to each message', () => {
		const [out, captured] = createCaptureOutput();
		out.log('no trailing newline');
		expect(captured.stdout).toEqual(['no trailing newline\n']);
	});

	it('does not strip existing trailing newlines (double newline)', () => {
		const [out, captured] = createCaptureOutput();
		out.log('already has newline\n');
		expect(captured.stdout).toEqual(['already has newline\n\n']);
	});

	it('handles empty string', () => {
		const [out, captured] = createCaptureOutput();
		out.log('');
		expect(captured.stdout).toEqual(['\n']);
	});
});

// --- Multiple calls accumulate

describe('accumulation', () => {
	it('accumulates multiple log calls', () => {
		const [out, captured] = createCaptureOutput();
		out.log('one');
		out.log('two');
		out.log('three');
		expect(captured.stdout).toEqual(['one\n', 'two\n', 'three\n']);
	});

	it('accumulates interleaved stdout/stderr calls', () => {
		const [out, captured] = createCaptureOutput();
		out.log('a');
		out.warn('b');
		out.log('c');
		out.error('d');
		expect(captured.stdout).toEqual(['a\n', 'c\n']);
		expect(captured.stderr).toEqual(['b\n', 'd\n']);
	});
});

// --- Type inference

describe('type inference', () => {
	it('WriteFn accepts string parameter', () => {
		expectTypeOf<WriteFn>().toBeFunction();
		expectTypeOf<WriteFn>().parameters.toEqualTypeOf<[data: string]>();
		expectTypeOf<WriteFn>().returns.toBeVoid();
	});

	it('Verbosity is a string union', () => {
		expectTypeOf<Verbosity>().toEqualTypeOf<'normal' | 'quiet'>();
	});

	it('OutputOptions has optional fields', () => {
		// All fields optional — empty object is valid
		const _valid: OutputOptions = {};
		expect(_valid).toBeDefined();
	});

	it('CapturedOutput has readonly string arrays', () => {
		expectTypeOf<CapturedOutput['stdout']>().toEqualTypeOf<string[]>();
		expectTypeOf<CapturedOutput['stderr']>().toEqualTypeOf<string[]>();
	});

	it('createOutput returns Out', () => {
		expectTypeOf(createOutput).returns.toEqualTypeOf<Out>();
	});

	it('createCaptureOutput returns [Out, CapturedOutput]', () => {
		expectTypeOf(createCaptureOutput).returns.toEqualTypeOf<[out: Out, captured: CapturedOutput]>();
	});
});

// --- json() method

describe('json', () => {
	it('serialises an object to stdout', () => {
		const [out, captured] = createCaptureOutput();
		out.json({ key: 'value' });
		expect(captured.stdout).toEqual(['{"key":"value"}\n']);
	});

	it('serialises a string value', () => {
		const [out, captured] = createCaptureOutput();
		out.json('hello');
		expect(captured.stdout).toEqual(['"hello"\n']);
	});

	it('serialises a number', () => {
		const [out, captured] = createCaptureOutput();
		out.json(42);
		expect(captured.stdout).toEqual(['42\n']);
	});

	it('serialises null', () => {
		const [out, captured] = createCaptureOutput();
		out.json(null);
		expect(captured.stdout).toEqual(['null\n']);
	});

	it('serialises an array', () => {
		const [out, captured] = createCaptureOutput();
		out.json([1, 2, 3]);
		expect(captured.stdout).toEqual(['[1,2,3]\n']);
	});

	it('serialises a boolean', () => {
		const [out, captured] = createCaptureOutput();
		out.json(true);
		expect(captured.stdout).toEqual(['true\n']);
	});

	it('serialises nested objects', () => {
		const [out, captured] = createCaptureOutput();
		out.json({ a: { b: 'c' }, d: [1, 2] });
		expect(captured.stdout).toEqual(['{"a":{"b":"c"},"d":[1,2]}\n']);
	});

	it('always writes to stdout even in JSON mode', () => {
		const [out, captured] = createCaptureOutput({ jsonMode: true });
		out.json({ status: 'ok' });
		expect(captured.stdout).toEqual(['{"status":"ok"}\n']);
		expect(captured.stderr).toEqual([]);
	});
});

// --- jsonMode — output redirection

describe('jsonMode', () => {
	it('defaults to false', () => {
		const out = createOutput() as OutputChannel;
		expect(out.jsonMode).toBe(false);
	});

	it('reflects the provided value', () => {
		const out = createOutput({ jsonMode: true }) as OutputChannel;
		expect(out.jsonMode).toBe(true);
	});

	it('is exposed on the Out interface', () => {
		const [out] = createCaptureOutput({ jsonMode: true });
		expect(out.jsonMode).toBe(true);
	});

	it('redirects log to stderr in JSON mode', () => {
		const [out, captured] = createCaptureOutput({ jsonMode: true });
		out.log('normal output');
		expect(captured.stdout).toEqual([]);
		expect(captured.stderr).toEqual(['normal output\n']);
	});

	it('redirects info to stderr in JSON mode', () => {
		const [out, captured] = createCaptureOutput({ jsonMode: true });
		out.info('info message');
		expect(captured.stdout).toEqual([]);
		expect(captured.stderr).toEqual(['info message\n']);
	});

	it('keeps warn on stderr in JSON mode', () => {
		const [out, captured] = createCaptureOutput({ jsonMode: true });
		out.warn('warning');
		expect(captured.stderr).toEqual(['warning\n']);
	});

	it('keeps error on stderr in JSON mode', () => {
		const [out, captured] = createCaptureOutput({ jsonMode: true });
		out.error('error');
		expect(captured.stderr).toEqual(['error\n']);
	});

	it('reserves stdout exclusively for json() in JSON mode', () => {
		const [out, captured] = createCaptureOutput({ jsonMode: true });
		out.log('text');
		out.info('info');
		out.warn('warn');
		out.error('error');
		out.json({ data: true });
		// Only json() output on stdout
		expect(captured.stdout).toEqual(['{"data":true}\n']);
		// Everything else on stderr
		expect(captured.stderr).toEqual(['text\n', 'info\n', 'warn\n', 'error\n']);
	});

	it('does not redirect log/info in normal mode', () => {
		const [out, captured] = createCaptureOutput({ jsonMode: false });
		out.log('text');
		out.info('info');
		out.json({ data: true });
		expect(captured.stdout).toEqual(['text\n', 'info\n', '{"data":true}\n']);
		expect(captured.stderr).toEqual([]);
	});

	it('respects verbosity quiet in JSON mode — suppresses info', () => {
		const [out, captured] = createCaptureOutput({ jsonMode: true, verbosity: 'quiet' });
		out.info('suppressed');
		out.log('visible');
		out.json({ ok: true });
		expect(captured.stdout).toEqual(['{"ok":true}\n']);
		expect(captured.stderr).toEqual(['visible\n']);
	});
});

// --- out.color — context-aware ANSI palette

describe('out.color', () => {
	it('is exposed on every channel and typed as Colors', () => {
		const out = createOutput();
		expectTypeOf(out.color).toExtend<Colors>();
		expect(typeof out.color.red).toBe('function');
		expect(typeof out.color.bold).toBe('function');
	});

	it('defaults to identity formatters (non-TTY)', () => {
		const out = createOutput();
		expect(out.color.red('x')).toBe('x');
		expect(out.color.bold('y')).toBe('y');
	});

	it('stays identity when isTTY is false regardless of environment', () => {
		const out = createOutput({ isTTY: false });
		expect(out.color.green('ok')).toBe('ok');
	});

	it('stays identity in JSON mode even on a TTY', () => {
		const out = createOutput({ isTTY: true, jsonMode: true });
		expect(out.color.red('x')).toBe('x');
	});

	it('emits ANSI codes when color: true is forced', () => {
		const out = createOutput({ color: true });
		expect(out.color.red('x')).toBe('\x1b[31mx\x1b[39m');
	});

	it('explicit color: false wins over a TTY', () => {
		const out = createOutput({ isTTY: true, color: false });
		expect(out.color.red('x')).toBe('x');
	});

	it('explicit color: true wins over JSON mode (embedder policy)', () => {
		const out = createOutput({ jsonMode: true, color: true });
		expect(out.color.red('x')).toBe('\x1b[31mx\x1b[39m');
	});

	it('nested styles survive composition when forced on', () => {
		const out = createOutput({ color: true });
		const c = out.color;
		expect(c.red(`a ${c.bold('b')} c`)).toBe('\x1b[31ma \x1b[1mb\x1b[22m c\x1b[39m');
	});

	it('flows through createCaptureOutput for colored-output assertions', () => {
		const [out, captured] = createCaptureOutput({ color: true });
		out.log(out.color.green('done'));
		expect(captured.stdout).toEqual(['\x1b[32mdone\x1b[39m\n']);
	});

	it('capture channels default to identity colors (deterministic tests)', () => {
		const [out, captured] = createCaptureOutput();
		out.log(out.color.green('done'));
		expect(captured.stdout).toEqual(['done\n']);
	});
});
