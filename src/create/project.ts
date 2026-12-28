/** Package, executable build and user documentation for a new CLI project. @module */
import { join } from 'node:path';
import { DREAMCLI_VERSION } from '../version.ts';

export type ProjectPackageManager = 'npm' | 'bun';

export interface ProjectMetadata {
	readonly packageManager?: ProjectPackageManager;
	readonly author?: { readonly name?: string; readonly email?: string };
	readonly repository?: string;
	readonly tsdownVersion?: string;
}

export function projectFiles(
	directory: string,
	name: string,
	test: boolean,
	metadata: ProjectMetadata,
) {
	const manager = metadata.packageManager ?? 'npm';
	const bun = manager === 'bun';
	const buildCommand = `${manager} run build`;
	const testCommand = `${manager} test`;
	const manifest = {
		name,
		version: '0.0.0',
		private: true,
		type: 'module',
		packageManager: bun ? 'bun@1.4.5' : 'npm@11.6.2',
		keywords: ['cli', 'dreamcli', 'ansispeck'],
		...(metadata.author && { author: metadata.author }),
		...(metadata.repository && {
			repository: { type: 'git', url: `git+${metadata.repository}.git` },
		}),
		bin: { [name]: './dist/cli.mjs' },
		files: ['dist'],
		scripts: {
			typecheck: 'tsrs --noEmit',
			build: 'tsdown',
			prepack: buildCommand,
			...(test && {
				// Vite interprets these path characters in module IDs.
				test: bun
					? 'bun test'
					: /[#?*]/.test(directory)
						? 'vitest run --experimental.viteModuleRunner=false'
						: 'vitest run',
			}),
		},
		engines: { node: '^24.11.0 || >=26.0.0' },
		dependencies: { '@kjanat/dreamcli': DREAMCLI_VERSION === 'dev' ? 'latest' : DREAMCLI_VERSION },
		devDependencies: {
			'@types/node': '^24.0.0',
			...(bun && test && { '@types/bun': '^1.4.5' }),
			tsdown: metadata.tsdownVersion ?? '0.23.7',
			tsrs: '7.1.0-beta.tsrs6',
			...(test && !bun && { vitest: '^5.1.2' }),
		},
	};
	const tsconfig = {
		compilerOptions: {
			target: 'ES2022',
			module: 'NodeNext',
			strict: true,
			skipLibCheck: true,
			noEmit: true,
			allowImportingTsExtensions: true,
			types: bun && test ? ['node', 'bun'] : ['node'],
		},
		include: ['src', 'tsdown.config.ts'],
	};
	const build = `import { defineConfig } from 'tsdown';

export default defineConfig({
	entry: ['src/cli.ts'],
	platform: 'node',
	target: 'node24.11',
	format: 'esm',
	fixedExtension: true,
	dts: false,
});
`;
	const readme = `# ${name}

A TypeScript CLI built with [DreamCLI](https://dreamcli.kjanat.dev/).

## Run locally

Use Node.js 24 LTS (24.11 or later)${bun ? ' and Bun' : ''}.

\`\`\`sh
${manager} install
${buildCommand}
./bin/${name} --help
./bin/${name} hello Jalapeño
./bin/${name} completions bash
\`\`\`

On Windows, use \`.\\bin\\${name}.cmd\`. To run by name from any directory,
install the packed CLI, or add the local \`bin\` directory to your PATH.

Edit \`src/commands/hello.ts\` to change the greeting. Register additional
commands in \`src/cli.ts\`. Pass \`--json\` for machine-readable output.

## Check and build

\`\`\`sh
${manager} run typecheck
${test ? `${testCommand}\n` : ''}${buildCommand}
\`\`\`

Commit your package lock after installing. GitHub Actions runs the checks on
pushes and pull requests. \`${bun ? 'bun pm pack' : 'npm pack'}\` creates an
installable tarball with the \`${name}\` command.

See [AGENTS.md](./AGENTS.md) for version-matched framework documentation.
`;
	const installSteps = bun
		? `      - uses: oven-sh/setup-bun@v2
        with:
          bun-version-file: package.json
      - run: if [ -f bun.lock ]; then bun install --frozen-lockfile; else bun install; fi`
		: '      - run: if [ -f package-lock.json ]; then npm ci; else npm install; fi';
	const workflow = `name: CI
on: [push, pull_request]
permissions:
  contents: read
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-node@v7
        with:
          node-version: 24
          package-manager-cache: false
${installSteps}
      - run: ${manager} run typecheck
${test ? `      - run: ${testCommand}\n` : ''}      - run: ${buildCommand}
      - run: sh bin/${name} --help && sh bin/${name} completions bash
`;
	return [
		...Object.entries({
			'package.json': `${JSON.stringify(manifest, null, 2)}\n`,
			'tsconfig.json': `${JSON.stringify(tsconfig, null, 2)}\n`,
			'tsdown.config.ts': build,
			'.gitignore': 'node_modules/\ncoverage/\ndist/\n*.tgz\n',
			'README.md': readme,
			'.github/workflows/ci.yml': workflow,
		}).map(([path, content]) => ({ path: join(directory, path), content })),
		{
			path: join(directory, 'bin', name),
			content: '#!/bin/sh\nexec node "$(dirname "$0")/../dist/cli.mjs" "$@"\n',
			mode: 0o755,
		},
		{
			path: join(directory, 'bin', `${name}.cmd`),
			content: '@echo off\r\nnode "%~dp0..\\dist\\cli.mjs" %*\r\n',
		},
	];
}
