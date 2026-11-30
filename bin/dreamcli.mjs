#!/usr/bin/env node

/** DreamCLI's package executable. @module */

import { basename, relative, resolve, sep } from 'node:path';
import { argv, cwd, env, platform, stderr, stdin, stdout, versions } from 'node:process';
import { arg, CLIError, cli, command, flag } from '@kjanat/dreamcli';
import { scaffold } from '@kjanat/dreamcli/create';
import { prompt } from '@kjanat/dreamcli/prompt';
import { DREAMCLI_REVISION, DREAMCLI_VERSION } from '@kjanat/dreamcli/version';
import { initGit } from './git.mjs';

const inCI = env.CI && env.CI !== 'false' && env.CI !== '0';
const terminal = !inCI && stdin.isTTY && stdout.isTTY && stderr.isTTY;

function nextSteps(directory, test) {
	const commands = [];
	const path = relative(cwd(), directory);
	if (path) {
		if (platform === 'win32') {
			// PowerShell recognizes typographic single quotes as delimiters too.
			commands.push(`Set-Location -LiteralPath '${directory.replace(/['‘’‚‛]/gu, "'$&")}'`);
		} else {
			commands.push(`cd './${path.replaceAll("'", "'\\''")}'`);
		}
	}
	if (versions.bun) {
		commands.push('bun install', 'bun src/cli.ts hello Jalapeño');
		if (test) commands.push('bunx --bun vitest run');
	} else {
		commands.push('npm install', 'npm start -- hello Jalapeño');
		if (test) commands.push('npm test');
	}
	return commands.join('\n');
}

const create = command('create')
	.alias('init')
	.description('Generate a DreamCLI starter')
	.arg('directory', arg.string().optional().describe('Project directory (or CLI name with --out)'))
	.flag('name', flag.string().describe('Override the project name'))
	.flag('yes', flag.boolean().alias('y').describe('Use defaults without prompting'))
	.flag(
		'out',
		flag.string().describe('Write files into this directory instead of creating a project'),
	)
	.flag('git', flag.boolean().default(true).negatable().describe('Create the initial Git commit'))
	.flag('test', flag.boolean().default(true).negatable().describe('Generate a starter test'))
	.flag(
		'force',
		flag.boolean().default(false).describe('Replace existing starter files when using --out'),
	)
	.action(async ({ args, flags, out, ask }) => {
		const { git: useGit, name: explicitName, yes, ...options } = flags;
		const project = options.out === undefined;
		const interactive = project && !yes && !out.jsonMode && terminal;

		let target = args.directory;
		if (!target && interactive) {
			target = await ask(
				prompt.input({
					message: 'Where should I create your CLI?',
				}),
			);
		}
		if (!target) {
			throw new CLIError(
				project ? 'Provide a project directory.' : 'Provide a CLI name with --out.',
				{
					code: 'SCAFFOLD_DIRECTORY_REQUIRED',
					exitCode: 2,
					suggest: project
						? 'For example: dreamcli create ./my-cli'
						: 'For example: dreamcli create my-cli --out .',
				},
			);
		}

		const directory = resolve(target);
		const name = explicitName ?? (project ? basename(directory) : target);
		if (interactive && relative(cwd(), directory) === '') {
			if (!(await ask(prompt.confirm({ message: 'Create here?', default: false })))) return;
		}

		const result = scaffold({ ...options, name, directory });
		const git =
			project && useGit
				? initGit(
						directory,
						result.files.map((path) => relative(directory, path).split(sep).join('/')),
						DREAMCLI_VERSION,
						DREAMCLI_REVISION,
					)
				: undefined;
		if (out.jsonMode) {
			out.json({ ...result, ...(git && { git }) });
			return;
		}
		out.log(project ? `Created ${target}` : `Created ${relative(cwd(), result.entry)}`);
		if (git?.error) out.warn(`Git: ${git.error}`);
		if (project) out.status(`\n${nextSteps(directory, result.test)}`);
	});

const app = cli('dreamcli')
	.manifest({ from: import.meta, files: ['package.json'] })
	.links()
	.description('Create a project with DreamCLI');

if (terminal && argv.length === 2) await app.default(create).run();
else await app.command(create).run();
