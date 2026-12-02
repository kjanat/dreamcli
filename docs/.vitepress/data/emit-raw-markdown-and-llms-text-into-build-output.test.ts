/**
 * @module
 */

import { describe, expect, it } from 'vitest';
import type { SiteConfigurationForRawMarkdownEmission } from './emit-raw-markdown-and-llms-text-into-build-output.ts';
import {
	rawMarkdownOutputRelativePathsForRoute,
	resolveRawMarkdownSourceForEveryBuiltPage,
} from './emit-raw-markdown-and-llms-text-into-build-output.ts';

const sourceDirectory = '/docs';

const sourceFilesByAbsolutePath = new Map([
	['/docs/index.md', '---\nlayout: home\n---\n'],
	['/docs/guide/flags.md', '# Flags\n'],
	['/docs/examples/[slug].md', 'Before\n<!-- @content -->\nAfter\n'],
	['/docs/reference/symbols/[section]/[slug].md', '<!-- @content -->'],
	['/docs/legacy/old-name.md', '# Renamed page\n'],
]);

async function readTextFileFromInMemorySourceDirectory(absolutePath: string): Promise<string> {
	const sourceText = sourceFilesByAbsolutePath.get(absolutePath);
	if (sourceText === undefined) throw new Error(`Unexpected read of ${absolutePath}`);
	return sourceText;
}

function createDynamicRoute(
	route: string,
	path: string,
	params: Record<string, string>,
	content: string | undefined,
): SiteConfigurationForRawMarkdownEmission['dynamicRoutes'][number] {
	return {
		route,
		path,
		params,
		fullPath: `${sourceDirectory}/${path}`,
		loaderPath: `${sourceDirectory}/${route.replace(/\.md$/, '.paths.ts')}`,
		...(content === undefined ? {} : { content }),
	};
}

const siteConfiguration: Omit<SiteConfigurationForRawMarkdownEmission, 'outDir'> = {
	srcDir: sourceDirectory,
	pages: [
		'index.md',
		'guide/flags.md',
		'examples/basic.md',
		'reference/symbols/completion/CompletionOptions.md',
		'reference/symbols/completion/EmptyContent.md',
		'legacy/old-name.md',
	],
	dynamicRoutes: [
		createDynamicRoute(
			'examples/[slug].md',
			'examples/basic.md',
			{ slug: 'basic' },
			'# Basic $& $1 $$\n',
		),
		createDynamicRoute(
			'reference/symbols/[section]/[slug].md',
			'reference/symbols/completion/CompletionOptions.md',
			{ section: 'completion', slug: 'CompletionOptions' },
			'# CompletionOptions\n',
		),
		createDynamicRoute(
			'reference/symbols/[section]/[slug].md',
			'reference/symbols/completion/EmptyContent.md',
			{ section: 'completion', slug: 'EmptyContent' },
			undefined,
		),
	],
	rewrites: {
		map: { 'legacy/old-name.md': 'guide/new-name.md' },
		inv: { 'guide/new-name.md': 'legacy/old-name.md' },
	},
};

describe('resolveRawMarkdownSourceForEveryBuiltPage', () => {
	it('resolves authored pages, dynamic routes, and rewrites to the markdown VitePress rendered', async () => {
		const resolvedPages = await resolveRawMarkdownSourceForEveryBuiltPage(
			siteConfiguration,
			readTextFileFromInMemorySourceDirectory,
		);

		expect(resolvedPages).toEqual([
			{ route: '/', markdown: '---\nlayout: home\n---\n' },
			{ route: '/guide/flags', markdown: '# Flags\n' },
			{ route: '/examples/basic', markdown: 'Before\n# Basic $& $1 $$\n\nAfter\n' },
			{
				route: '/reference/symbols/completion/CompletionOptions',
				markdown: '# CompletionOptions\n',
			},
			{ route: '/reference/symbols/completion/EmptyContent', markdown: '<!-- @content -->' },
			{ route: '/guide/new-name', markdown: '# Renamed page\n' },
		]);
	});
});

describe('rawMarkdownOutputRelativePathsForRoute', () => {
	it('mirrors each page route and gives nested index pages a directory index.html', () => {
		expect(rawMarkdownOutputRelativePathsForRoute('/')).toEqual(['index']);
		expect(rawMarkdownOutputRelativePathsForRoute('/guide/flags')).toEqual(['guide/flags']);
		expect(rawMarkdownOutputRelativePathsForRoute('/examples/index')).toEqual([
			'examples/index',
			'examples/index.html',
		]);
	});
});
