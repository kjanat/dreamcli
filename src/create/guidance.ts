/** Agent instructions and the optional copy of the packaged DreamCLI skill. @module */
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const instructions = `# Working with DreamCLI

Use the JSR API reference for the version actually installed. DreamCLI releases
the same version on npm and JSR. From this project after installing dependencies:

\`\`\`sh
version=$(node -p "require('@kjanat/dreamcli/package.json').version")
deno doc --quiet --filter=command "jsr:@kjanat/dreamcli@$version"
deno doc --quiet --filter=runCommand "jsr:@kjanat/dreamcli@$version/testkit"
\`\`\`

Replace the filter with an exported symbol, omit it to list exports, or use
\`--json\` for structured API documentation. In a JSR-only project, use the exact
version in \`deno.lock\`. Browse the same version at
\`https://jsr.io/@kjanat/dreamcli@<version>/doc\`.

For usage examples, search the current guide index, then read one page as Markdown:

\`\`\`sh
curl -fsSL https://dreamcli.kjanat.dev/llms.txt
curl -fsSL -H 'Accept: text/markdown' https://dreamcli.kjanat.dev/guide/flags
curl -fsSL https://dreamcli.kjanat.dev/raw/guide/flags
\`\`\`
`;

export function guidanceFiles(directory: string, skillDirectory?: string) {
	const files: { path: string; content: string; preserveExisting: boolean }[] = [];
	const existing = (path: string) => lstatSync(path, { throwIfNoEntry: false });
	function add(path: string, content: string) {
		if (!existing(path)) files.push({ path, content, preserveExisting: true });
	}
	const agents = join(directory, 'AGENTS.md');
	const skill = join(directory, '.agents', 'skills', 'dreamcli');
	const installSkill =
		skillDirectory !== undefined &&
		['.agents', '.agents/skills', '.agents/skills/dreamcli'].every((part) => {
			const item = existing(join(directory, part));
			return item === undefined || item.isDirectory();
		});
	const guide =
		instructions +
		(installSkill
			? '\nUse the [DreamCLI skill](.agents/skills/dreamcli/SKILL.md) for command design and testing patterns.\n'
			: '');
	add(join(directory, 'CLAUDE.md'), existing(agents) ? guide : '@AGENTS.md\n');
	add(agents, guide);
	function copySkill(from: string, to: string) {
		for (const entry of readdirSync(from, { withFileTypes: true })) {
			const source = join(from, entry.name);
			const target = join(to, entry.name);
			if (entry.isDirectory()) {
				const item = existing(target);
				if (item === undefined || item.isDirectory()) copySkill(source, target);
			} else if (entry.isFile()) add(target, readFileSync(source, 'utf8'));
		}
	}
	if (installSkill && skillDirectory !== undefined) copySkill(skillDirectory, skill);
	return files;
}
