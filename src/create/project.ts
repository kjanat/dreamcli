/** Package, executable build and user documentation for a new CLI project. @module */
import { join } from 'node:path';
import { DREAMCLI_VERSION } from '../version.ts';

export interface ProjectMetadata {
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
	// Vite interprets these characters in module IDs. Native imports preserve the path.
	const testScript = /[#?*]/.test(directory)
		? 'vitest run --experimental.viteModuleRunner=false'
		: 'vitest run';
	const manifest = {
		name,
		version: '0.1.0',
		private: true,
		type: 'module',
		keywords: ['cli', 'dreamcli', 'ansispeck'],
		...(metadata.author && { author: metadata.author }),
		...(metadata.repository && {
			repository: { type: 'git', url: `git+${metadata.repository}.git` },
		}),
		bin: { [name]: './dist/cli.mjs' },
		files: ['dist'],
		scripts: {
			start: 'node src/cli.ts',
			typecheck: 'tsc --noEmit',
			build: 'tsdown',
			prepack: 'npm run build',
			...(test && { test: testScript }),
		},
		engines: { node: '>=22.22.2' },
		dependencies: { '@kjanat/dreamcli': DREAMCLI_VERSION === 'dev' ? 'latest' : DREAMCLI_VERSION },
		devDependencies: {
			'@types/node': '^22.0.0',
			tsdown: metadata.tsdownVersion ?? '0.23.7',
			typescript: '^6.0.3',
			...(test && { vitest: '^5.1.2' }),
		},
	};
	const tsconfig = {
		compilerOptions: {
			target: 'ES2022',
			module: 'NodeNext',
			strict: true,
			noEmit: true,
			allowImportingTsExtensions: true,
			types: ['node'],
		},
		include: ['src', 'tsdown.config.ts'],
	};
	const build = `import { defineConfig } from 'tsdown';

export default defineConfig({
	entry: ['src/cli.ts'],
	platform: 'node',
	format: 'esm',
	fixedExtension: true,
	dts: false,
});
`;
	const readme = `# ${name}

A TypeScript CLI built with [DreamCLI](https://dreamcli.kjanat.dev/).

## Run locally

Use Node.js 24 LTS to develop and build the CLI.

\`\`\`sh
npm install
npm start -- --help
npm start -- hello Jalapeño
\`\`\`

Edit \`src/commands/hello.ts\` to change the greeting. Register additional
commands in \`src/cli.ts\`. Pass \`--json\` for machine-readable output.

## Check and build

\`\`\`sh
npm run typecheck
${test ? 'npm test\n' : ''}npm run build
node dist/cli.mjs --help
\`\`\`

Commit your package lock after installing. GitHub Actions runs the checks on
pushes and pull requests. \`npm pack\` rebuilds the executable and produces
an installable tarball with the \`${name}\` command.

See [AGENTS.md](./AGENTS.md) for version-matched framework documentation.
`;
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
      - run: if [ -f package-lock.json ]; then npm ci; else npm install; fi
      - run: npm run typecheck
${test ? '      - run: npm test\n' : ''}      - run: npm run build
      - run: node dist/cli.mjs --help
`;
	return Object.entries({
		'package.json': `${JSON.stringify(manifest, null, 2)}\n`,
		'tsconfig.json': `${JSON.stringify(tsconfig, null, 2)}\n`,
		'tsdown.config.ts': build,
		'.gitignore': 'node_modules/\ncoverage/\ndist/\n*.tgz\n',
		'README.md': readme,
		'.github/workflows/ci.yml': workflow,
	}).map(([path, content]) => ({ path: join(directory, path), content }));
}
