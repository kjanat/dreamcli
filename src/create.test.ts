/** Verify starter generation and destination safeguards. @module */

import { execFileSync } from 'node:child_process';
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { ScaffoldOptions } from './create.ts';
import { scaffold } from './create.ts';

function withProject(test: (directory: string) => void): void {
	const directory = mkdtempSync(join(tmpdir(), 'dreamcli-create-'));
	try {
		test(directory);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

function runScaffold(cwd: string, options: ScaffoldOptions) {
	return execFileSync(
		process.execPath,
		[
			...(typeof Deno === 'undefined' ? ['-e'] : ['eval', '--ext=mjs']),
			`import { scaffold } from ${JSON.stringify(new URL('./create.ts', import.meta.url).href)}; scaffold(${JSON.stringify(options)});`,
		],
		{ cwd, stdio: 'pipe' },
	);
}

describe('scaffold', () => {
	it('creates a runnable npm project by default without touching an existing directory', () => {
		withProject((directory) => {
			runScaffold(directory, { name: 'My CLI' });
			const packageFile = join(directory, 'my-cli', 'package.json');
			const manifest = readFileSync(packageFile, 'utf8');
			expect(JSON.parse(manifest)).toMatchObject({
				name: 'my-cli',
				type: 'module',
				scripts: { start: 'node src/cli.ts', typecheck: 'tsc --noEmit', test: 'vitest run' },
				dependencies: { '@kjanat/dreamcli': expect.any(String) },
				devDependencies: { vitest: expect.any(String) },
			});
			expect(existsSync(join(directory, 'my-cli', 'src/commands/hello.test.ts'))).toBe(true);
			expect(() => runScaffold(directory, { name: 'my-cli', force: true })).toThrow(/not empty/);
			expect(readFileSync(packageFile, 'utf8')).toBe(manifest);

			runScaffold(directory, { name: 'no-test', test: false });
			const withoutTests = JSON.parse(
				readFileSync(join(directory, 'no-test', 'package.json'), 'utf8'),
			);
			expect(withoutTests.scripts).toEqual({ start: 'node src/cli.ts', typecheck: 'tsc --noEmit' });
			expect(withoutTests.devDependencies.vitest).toBeUndefined();
			expect(existsSync(join(directory, 'no-test', 'src/commands/hello.test.ts'))).toBe(false);
		});
	});

	it('rejects a blank destination before resolving it to the working directory', () => {
		withProject((cwd) => {
			const entry = join(cwd, 'demo.ts');
			writeFileSync(entry, 'keep this file');
			for (const target of ['', '   ']) {
				for (const destination of [{ out: target }, { directory: target }]) {
					expect(() => runScaffold(cwd, { name: 'demo', ...destination, force: true })).toThrow(
						/Provide a non-empty destination directory/,
					);
				}
			}
			expect(readFileSync(entry, 'utf8')).toBe('keep this file');
			expect(readdirSync(cwd)).toEqual(['demo.ts']);
		});
	});

	it('uses an explicit project directory and keeps its existing parents', () => {
		withProject((directory) => {
			const target = join(directory, 'nested', 'My CLI');
			mkdirSync(target, { recursive: true });
			const result = scaffold({ name: 'My CLI', directory: target, test: false });
			expect(result.entry).toBe(join(target, 'src/cli.ts'));
			expect(readFileSync(join(target, '.gitignore'), 'utf8')).toBe('node_modules/\ncoverage/\n');
			expect(JSON.parse(readFileSync(join(target, 'package.json'), 'utf8')).name).toBe('my-cli');
		});
	});

	it.skipIf(typeof Deno !== 'undefined' || typeof Bun !== 'undefined')(
		'rolls back partial writes, rejects concurrent replacement and permits a retry',
		() => {
			withProject((out) => {
				const fixture = fileURLToPath(
					new URL('../tests/fixtures/scaffold-publication.mjs', import.meta.url),
				);
				const run = (scenario: string, target = out) =>
					execFileSync(process.execPath, [fixture, scenario, target], { stdio: 'pipe' });

				const nested = join(out, 'nested', 'target');
				expect(() => run('stage', nested)).toThrow(/staging failed/);
				expect(readdirSync(out)).toEqual([]);

				expect(() => run('project')).toThrow(/Error: project publication failed/);
				expect(readdirSync(out)).toEqual([]);

				expect(() => run('create')).toThrow(/Error: second file failed/);
				expect(readdirSync(out)).toEqual([]);

				const entry = join(out, 'demo.ts');
				writeFileSync(entry, 'original');
				expect(() => run('replace')).toThrow(/Error: second file failed/);
				expect(readdirSync(out)).toEqual(['demo.ts']);
				expect(readFileSync(entry, 'utf8')).toBe('original');

				const result = scaffold({ name: 'demo', out, force: true });
				expect(result.files).toEqual([entry, join(out, 'demo.test.ts')]);
				expect(readdirSync(out).sort()).toEqual(['demo.test.ts', 'demo.ts']);
			});
		},
	);

	it('adds starter files under a nested destination in a Bun project', () => {
		withProject((directory) => {
			writeFileSync(join(directory, 'bun.lock'), '{}');
			const out = join(directory, 'src', 'cli');
			const result = scaffold({ name: ' My CLI! ', out });

			expect(result).toEqual({
				name: 'my-cli',
				entry: join(out, 'my-cli.ts'),
				test: join(out, 'my-cli.test.ts'),
				files: [join(out, 'my-cli.ts'), join(out, 'my-cli.test.ts')],
				testRunner: 'bun:test',
			});
			expect(readFileSync(result.entry, 'utf8')).toContain("cli('my-cli').command(hello)");
			expect(readFileSync(join(out, 'my-cli.test.ts'), 'utf8')).toContain("from 'bun:test'");
		});
	});

	it('uses Vitest for starter files when declared in a Bun workspace', () => {
		withProject((directory) => {
			writeFileSync(
				join(directory, 'package.json'),
				JSON.stringify({ packageManager: 'bun@1.4.5', devDependencies: { vitest: '^5.0.0' } }),
			);
			const result = scaffold({ name: 'my-cli', out: directory });

			expect(result.testRunner).toBe('vitest');
			expect(readFileSync(result.entry, 'utf8')).toContain("command('hello')");
			const test = readFileSync(join(directory, 'my-cli.test.ts'), 'utf8');
			expect(test).toContain("from 'vitest'");
			expect(test).toContain("import { hello } from './my-cli.ts'");
		});
	});

	it('leaves the directory untouched when only the test file exists', () => {
		withProject((directory) => {
			const existing = join(directory, 'my-cli.test.ts');
			writeFileSync(existing, 'keep this');
			expect(() => scaffold({ name: 'my-cli', out: directory })).toThrow(
				/--force|Refusing to overwrite/,
			);
			expect(existsSync(join(directory, 'my-cli.ts'))).toBe(false);
			expect(readFileSync(existing, 'utf8')).toBe('keep this');
		});
	});

	it('replaces the entry with force and leaves the test alone when tests are disabled', () => {
		withProject((directory) => {
			const entry = join(directory, 'my-cli.ts');
			const test = join(directory, 'my-cli.test.ts');
			writeFileSync(entry, 'old entry');
			writeFileSync(test, 'keep this');
			const result = scaffold({ name: 'my-cli', out: directory, test: false, force: true });
			expect(result).toEqual({ name: 'my-cli', entry, files: [entry] });
			expect(readFileSync(entry, 'utf8')).toContain("cli('my-cli')");
			expect(readFileSync(test, 'utf8')).toBe('keep this');
		});
	});

	it('refuses to replace directories even with force', () => {
		withProject((directory) => {
			mkdirSync(join(directory, 'my-cli.test.ts'));
			expect(() => scaffold({ name: 'my-cli', out: directory, force: true })).toThrow(
				/regular file/,
			);
			expect(existsSync(join(directory, 'my-cli.ts'))).toBe(false);
		});
	});
});
