/** Templates for a DreamCLI project and for adding starter files to an existing project. @module */

const hello = `export const hello = command('hello')
	.description('Say hello')
	.arg('name', arg.string().default('World').describe('Who to greet'))
	.action(({ args, out }) => {
		const message = \`Hello, \${args.name}!\`;
		if (out.jsonMode) out.json({ message });
		else out.log(out.color.green(message));
	});
`;

export const commandTemplate = `import { arg, command } from '@kjanat/dreamcli';

${hello}`;

export const cliTemplate = `#!/usr/bin/env node

import { cli } from '@kjanat/dreamcli';
import { hello } from './commands/hello.ts';

await cli('__CLI_NAME__')
	.manifest({ from: import.meta })
	.links()
	.help({ commandHeader: true })
	.completions()
	.command(hello)
	.run();
`;

export const standaloneTemplate = `import { realpathSync } from 'node:fs';
import { arg, cli, command, isMainModule } from '@kjanat/dreamcli';
import { createAdapter } from '@kjanat/dreamcli/runtime';

${hello}
// DreamCLI 5.7.0 relies on import.meta.main, absent on early Node 24.
function isNodeEntry(): boolean {
	const entry = createAdapter().argv[1];
	if (!entry) return false;
	try {
		return realpathSync(entry) === import.meta.filename;
	} catch {
		return false;
	}
}

if (isMainModule(import.meta) || (import.meta.main === undefined && isNodeEntry())) {
	await cli('__CLI_NAME__')
		.manifest({ from: import.meta })
		.links()
		.help({ commandHeader: true })
		.command(hello)
		.run();
}
`;

export const testTemplate = `import { runCommand } from '@kjanat/dreamcli/testkit';
import { expect, it } from '__TEST_RUNNER__';
import { hello } from '__COMMAND_FILE__';

it('greets the name passed on the command line', async () => {
	const result = await runCommand(hello, ['Jalapeño']);

	expect(result.exitCode).toBe(0);
	expect(result.stdout).toEqual(['Hello, Jalapeño!\\n']);
});

it('writes a JSON greeting to stdout with --json', async () => {
	const result = await runCommand(hello, ['Jalapeño', '--json']);

	expect(result.exitCode).toBe(0);
	expect(JSON.parse(result.stdout.join(''))).toEqual({ message: 'Hello, Jalapeño!' });
	expect(result.stderr).toEqual([]);
});
`;
