/**
 * Generate DreamCLI starter files using the templates shipped with the package.
 *
 * @module @kjanat/dreamcli/create
 */

import { lstatSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { CLIError } from './core/errors/index.ts';
import { guidanceFiles } from './create/guidance.ts';
import type { ProjectMetadata } from './create/project.ts';
import { projectFiles } from './create/project.ts';
import { publishFiles } from './create/publish.ts';
import {
	cliTemplate,
	commandTemplate,
	standaloneTemplate,
	testTemplate,
} from './create/templates.ts';
import { detectTestRunner } from './create/test-runner.ts';

export interface ScaffoldOptions {
	/** CLI name. Converted to a lowercase, hyphen-separated filename. */
	readonly name: string;
	/** Exact project directory. Defaults to a directory named after the CLI. */
	readonly directory?: string;
	/** Write starter files into this directory instead of creating a named project. */
	readonly out?: string;
	/** Generate a test file. Defaults to true. */
	readonly test?: boolean;
	/** Replace existing starter files. Defaults to false. */
	readonly force?: boolean;
	/** Project author, repository and resolved bundler version for a new project. */
	readonly metadata?: ProjectMetadata;
	/** Copy this local DreamCLI skill directory into the destination. */
	readonly skillDirectory?: string;
}

export interface ScaffoldResult {
	/** Normalized CLI name. */
	readonly name: string;
	/** Absolute path to the generated entrypoint. */
	readonly entry: string;
	/** Absolute paths to all generated files. */
	readonly files: readonly string[];
	/** Absolute path to the generated test, when enabled. */
	readonly test?: string;
	/** Import specifier for the generated test runner, when tests are enabled. */
	readonly testRunner?: 'bun:test' | 'vitest';
}

/** Normalize a project name for use as a package name and filename. */
function normalizeProjectName(input: string): string | undefined {
	const name = input
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-|-$/g, '');
	if (name === '' || name.length > 214 || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(name)) {
		return undefined;
	}

	return name;
}

/** Create a named npm project or add starter files to an explicit output directory. */
export function scaffold(options: ScaffoldOptions): ScaffoldResult {
	const name = normalizeProjectName(options.name);
	if (name === undefined) {
		throw new CLIError('Choose a CLI name that can be used as a filename.', {
			code: 'SCAFFOLD_INVALID_NAME',
			suggest: 'Use 1 to 214 letters, digits, or hyphens, such as my-cli.',
		});
	}

	const project = options.out === undefined;
	const target = options.out ?? options.directory ?? name;
	if (target.trim() === '') {
		throw new CLIError('Provide a non-empty destination directory.', {
			code: 'SCAFFOLD_EMPTY_DIRECTORY',
			exitCode: 2,
			suggest: 'Use . to select the current directory explicitly.',
		});
	}
	const directory = resolve(target);
	const entry = join(directory, project ? 'src/cli.ts' : `${name}.ts`);
	const test =
		options.test === false
			? undefined
			: join(directory, project ? 'src/commands/hello.test.ts' : `${name}.test.ts`);
	const testRunner =
		test === undefined
			? undefined
			: project
				? options.metadata?.packageManager === 'bun'
					? 'bun:test'
					: 'vitest'
				: detectTestRunner(directory);
	const files: { path: string; content: string; mode?: number }[] = [
		{
			path: entry,
			content: (project ? cliTemplate : standaloneTemplate).replace('__CLI_NAME__', name),
		},
	];
	if (project)
		files.push({ path: join(directory, 'src/commands/hello.ts'), content: commandTemplate });
	if (test !== undefined && testRunner !== undefined) {
		files.push({
			path: test,
			content: testTemplate
				.replace('__COMMAND_FILE__', project ? './hello.ts' : `./${name}.ts`)
				.replace('__TEST_RUNNER__', testRunner),
		});
	}

	if (project) {
		files.push(...projectFiles(directory, name, test !== undefined, options.metadata ?? {}));
		const existing = lstatSync(directory, { throwIfNoEntry: false });
		if (existing && (!existing.isDirectory() || readdirSync(directory).length > 0)) {
			throw new CLIError(`Project directory is not empty or not a directory: ${directory}`, {
				code: 'SCAFFOLD_PROJECT_EXISTS',
				suggest:
					'Choose an empty directory or use --out to add starter files to an existing project.',
			});
		}
	}

	files.push(...guidanceFiles(directory, options.skillDirectory));
	publishFiles(files, !project && options.force === true);

	return {
		name,
		entry,
		files: files.map(({ path }) => path),
		...(test !== undefined && { test }),
		...(testRunner !== undefined && { testRunner }),
	};
}
