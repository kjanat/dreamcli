#!/usr/bin/env node

/** DreamCLI's package executable. @module */

import { basename, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { arg, CLIError, cli, command, flag } from '@kjanat/dreamcli';
import { scaffold } from '@kjanat/dreamcli/create';
import { prompt } from '@kjanat/dreamcli/prompt';
import { createAdapter, detectRuntime } from '@kjanat/dreamcli/runtime';
import { DREAMCLI_REVISION, DREAMCLI_VERSION } from '@kjanat/dreamcli/version';
import { initGit, projectIdentity } from './git.mjs';
import { latestTsdown } from './project.mjs';

const adapter = createAdapter();
const ci = adapter.env.CI;
const inCI = ci && ci !== 'false' && ci !== '0';
const terminal = !inCI && adapter.stdinIsTTY && adapter.isTTY && adapter.stderrIsTTY;

function nextSteps(directory, name, manager) {
	const commands = [];
	const path = relative(adapter.cwd, directory);
	if (path) {
		if (sep === '\\') {
			// PowerShell recognizes typographic single quotes as delimiters too.
			commands.push(`Set-Location -LiteralPath '${directory.replace(/['‘’‚‛]/gu, "'$&")}'`);
		} else {
			commands.push(`cd './${path.replaceAll("'", "'\\''")}'`);
		}
	}
	const executable = sep === '\\' ? `.\\bin\\${name}.cmd` : `./bin/${name}`;
	commands.push(`${manager} install`, `${manager} run build`, `${executable} --help`);
	return commands.join('\n');
}

function defaultManager() {
	return detectRuntime() === 'bun' || adapter.env.npm_config_user_agent?.startsWith('bun/')
		? 'bun'
		: 'npm';
}

const create = command('create')
	.alias('init')
	.description('Generate a DreamCLI starter')
	.arg('directory', arg.string().optional().describe('Project directory (or CLI name with --out)'))
	.flag('package-manager', flag.enum(['npm', 'bun']).describe('Starter package manager'))
	.flag('name', flag.string().describe('Override the project name'))
	.flag('yes', flag.boolean().alias('y').describe('Use defaults without prompting'))
	.flag(
		'out',
		flag.path().describe('Write files into this directory instead of creating a project'),
	)
	.flag('git', flag.boolean().default(true).negatable().describe('Create the initial Git commit'))
	.flag('test', flag.boolean().default(true).negatable().describe('Generate a starter test'))
	.flag(
		'force',
		flag.boolean().default(false).describe('Replace existing starter files when using --out'),
	)
	.action(async ({ args, flags, out, ask }) => {
		const { git: useGit, name: explicitName, 'package-manager': selected, yes, ...options } = flags;
		const project = options.out === undefined;
		const interactive = project && !yes && !out.jsonMode && terminal;

		let target = args.directory;
		if (target === undefined && interactive) {
			target = await ask(
				prompt.input({
					message: 'Where should I create your CLI?',
					empty: 'accept',
					trim: false,
				}),
			);
		}
		if (!target?.trim()) {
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

		const directory = resolve(adapter.cwd, target);
		const name = explicitName ?? (project ? basename(directory) : target);
		if (interactive && relative(adapter.cwd, directory) === '') {
			if (!(await ask(prompt.confirm({ message: 'Create here?', default: false })))) return;
		}

		const defaultPackageManager = defaultManager();
		const packageManager =
			selected ??
			(interactive
				? await ask(
						prompt.input({
							message: 'Package manager (npm/bun)',
							default: defaultPackageManager,
							validate: (value) => value === 'npm' || value === 'bun' || 'Choose npm or bun.',
						}),
					)
				: defaultPackageManager);
		const metadata = project
			? {
					packageManager,
					...projectIdentity(directory, adapter.env),
					tsdownVersion: await latestTsdown(adapter.env),
				}
			: undefined;
		const result = scaffold({
			...options,
			name,
			directory,
			metadata,
			skillDirectory: fileURLToPath(new URL('../skills/dreamcli/', import.meta.url)),
		});
		const git =
			project && useGit
				? initGit(
						directory,
						result.files.map((path) => relative(directory, path).split(sep).join('/')),
						DREAMCLI_VERSION,
						DREAMCLI_REVISION,
						adapter.env,
						metadata?.repository,
					)
				: undefined;
		if (out.jsonMode) {
			out.json({ ...result, ...(git && { git }) });
			return;
		}
		const destination = project ? directory : result.entry;
		const label = out.color.cyan(project ? target : relative(adapter.cwd, destination));
		out.log(`Created ${out.color.link(pathToFileURL(destination), label)}`);
		if (git?.error) out.warn(`Git: ${git.error}`);
		if (project && !metadata?.tsdownVersion) {
			out.status("Using DreamCLI's tested tsdown version because the npm lookup was unavailable.");
		}
		if (project) out.status(`\n${nextSteps(directory, result.name, packageManager)}`);
	});

const app = cli('dreamcli')
	.manifest({ from: import.meta })
	.links()
	.help({ commandHeader: true })
	.description('Create a project with DreamCLI');

const program = terminal && adapter.argv.length === 2 ? app.default(create) : app.command(create);
await program.run({ adapter });
