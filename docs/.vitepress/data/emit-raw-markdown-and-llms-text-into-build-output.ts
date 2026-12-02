/**
 * Copy documentation sources into the build output under `/raw/` so agents can
 * fetch the markdown a page was built from.
 *
 * VitePress renders these files to HTML; shipping the sources alongside means
 * `Accept: text/markdown` is answered with source markdown instead of a lossy
 * HTML-to-markdown conversion. A Cloudflare Transform Rule matching the Accept
 * header rewrites `/<page>` to `/raw/<page>`; the paths stay directly fetchable
 * for anyone who prefers a plain URL over content negotiation.
 *
 * @module
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { SiteConfig } from 'vitepress';

const SITE_ORIGIN = 'https://dreamcli.kjanat.dev';

/** Section order for llms.txt; anything else lands under Other. */
const SECTIONS: readonly { readonly title: string; readonly prefix: string }[] = [
	{ title: 'Guide', prefix: 'guide/' },
	{ title: 'Concepts', prefix: 'concepts/' },
	{ title: 'Examples', prefix: 'examples/' },
	{ title: 'Reference', prefix: 'reference/' },
];

const DYNAMIC_ROUTE_CONTENT_PLACEHOLDER_PATTERN = /<!--\s*@content\s*-->/;

export type SiteConfigurationForRawMarkdownEmission = Pick<
	SiteConfig,
	'srcDir' | 'outDir' | 'pages' | 'dynamicRoutes' | 'rewrites'
>;

export interface RawMarkdownSourceForBuiltPage {
	readonly route: string;
	readonly markdown: string;
}

export type ReadTextFileFromSourceDirectory = (absolutePath: string) => Promise<string>;

export async function resolveRawMarkdownSourceForEveryBuiltPage(
	siteConfiguration: Omit<SiteConfigurationForRawMarkdownEmission, 'outDir'>,
	readTextFileFromSourceDirectory: ReadTextFileFromSourceDirectory,
): Promise<RawMarkdownSourceForBuiltPage[]> {
	const dynamicRouteByResolvedPagePath = new Map(
		siteConfiguration.dynamicRoutes.map((dynamicRoute) => [dynamicRoute.path, dynamicRoute]),
	);

	return Promise.all(
		siteConfiguration.pages.map(async (pagePath) => {
			const dynamicRoute = dynamicRouteByResolvedPagePath.get(pagePath);
			const markdown =
				dynamicRoute === undefined
					? await readTextFileFromSourceDirectory(join(siteConfiguration.srcDir, pagePath))
					: substituteDynamicRouteContentIntoTemplate(
							await readTextFileFromSourceDirectory(
								join(siteConfiguration.srcDir, dynamicRoute.route),
							),
							dynamicRoute.content,
						);
			const servedPagePath = siteConfiguration.rewrites.map[pagePath] ?? pagePath;
			const route = servedPagePath === 'index.md' ? '/' : `/${servedPagePath.replace(/\.md$/, '')}`;
			return { route, markdown };
		}),
	);
}

export function rawMarkdownOutputRelativePathsForRoute(route: string): readonly string[] {
	// Extensionless, so a Transform Rule is a plain `concat("/raw", path)` and
	// `/raw/<page>` mirrors `/<page>` exactly.
	if (route === '/') return ['index'];
	const extensionlessPath = route.slice(1);
	if (!extensionlessPath.endsWith('/index')) return [extensionlessPath];
	// Workers static assets answer a directory URL such as `/raw/examples/` from its `index.html`.
	return [extensionlessPath, `${extensionlessPath}.html`];
}

function substituteDynamicRouteContentIntoTemplate(
	templateMarkdown: string,
	dynamicRouteContent: string | undefined,
): string {
	if (dynamicRouteContent === undefined) return templateMarkdown;
	return templateMarkdown.replace(
		DYNAMIC_ROUTE_CONTENT_PLACEHOLDER_PATTERN,
		() => dynamicRouteContent,
	);
}

/** Strip frontmatter so titles and bodies read cleanly when concatenated. */
function stripFrontmatter(content: string): string {
	if (!content.startsWith('---')) return content;
	const end = content.indexOf('\n---', 3);
	return end === -1 ? content : content.slice(end + 4).replace(/^\r?\n/, '');
}

/** First markdown heading, falling back to the route slug. */
function titleOf(content: string, route: string): string {
	const heading = /^#\s+(.+)$/m.exec(stripFrontmatter(content));
	if (heading?.[1] !== undefined) return heading[1].trim();
	const slug = route.split('/').pop() ?? route;
	return slug === '' ? 'Home' : slug;
}

/** Frontmatter values VitePress home layouts carry instead of prose. */
function frontmatterSummary(content: string): string | undefined {
	if (!content.startsWith('---')) return undefined;
	const end = content.indexOf('\n---', 3);
	if (end === -1) return undefined;
	const block = content.slice(3, end);
	const tagline = /^\s*(?:tagline|description):\s*(.+)$/m.exec(block);
	return tagline?.[1]?.trim().replace(/^['"]|['"]$/g, '');
}

/** First non-heading, non-empty prose line, used as the llms.txt one-liner. */
function summaryOf(content: string): string | undefined {
	const fromFrontmatter = frontmatterSummary(content);
	if (fromFrontmatter !== undefined && fromFrontmatter !== '') return fromFrontmatter;

	let inBlock = false;
	for (const line of stripFrontmatter(content).split('\n')) {
		const lower = line.trim().toLowerCase();
		if (lower.startsWith('<style') || lower.startsWith('<script')) inBlock = true;
		if (inBlock) {
			if (lower.startsWith('</style') || lower.startsWith('</script')) inBlock = false;
			continue;
		}
		const trimmed = line.trim();
		if (trimmed === '' || trimmed.startsWith('#') || trimmed.startsWith(':::')) continue;
		if (trimmed.startsWith('<') || trimmed.startsWith('```')) continue;
		return trimmed.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/[*`_]/g, '');
	}
	return undefined;
}

interface Page {
	readonly route: string;
	readonly markdownUrl: string;
	readonly title: string;
	readonly summary: string | undefined;
	readonly content: string;
}

export async function emitRawMarkdownAndLlmsTextIntoBuildOutput(
	siteConfiguration: SiteConfigurationForRawMarkdownEmission,
): Promise<void> {
	const distRoot = siteConfiguration.outDir;
	const rawRoot = join(distRoot, 'raw');
	const sources = await resolveRawMarkdownSourceForEveryBuiltPage(siteConfiguration, (path) =>
		readFile(path, 'utf8'),
	);
	const pages: Page[] = [];

	for (const { route, markdown } of sources) {
		for (const rawOutputRelativePath of rawMarkdownOutputRelativePathsForRoute(route)) {
			const target = join(rawRoot, rawOutputRelativePath);
			await mkdir(dirname(target), { recursive: true });
			await writeFile(target, markdown, 'utf8');
		}

		pages.push({
			route,
			markdownUrl: `${SITE_ORIGIN}/raw${route === '/' ? '/index' : route}`,
			title: titleOf(markdown, route),
			summary: summaryOf(markdown),
			content: markdown,
		});
	}

	pages.sort((a, b) => a.route.localeCompare(b.route));

	const home = pages.find((page) => page.route === '/');
	const header = [
		'# @kjanat/dreamcli',
		'',
		`> ${home?.summary ?? 'Schema-first, fully typed TypeScript CLI framework.'}`,
		'',
		'Every documentation page is available as markdown under `/raw/`',
		'(or send `Accept: text/markdown` to any page URL).',
		'',
	].join('\n');

	const grouped = new Map<string, Page[]>();
	for (const page of pages) {
		if (page.route === '/') continue;
		const key = SECTIONS.find((s) => page.route.startsWith(`/${s.prefix}`))?.title ?? 'Other';
		const bucket = grouped.get(key);
		if (bucket === undefined) grouped.set(key, [page]);
		else bucket.push(page);
	}

	const orderedTitles = [...SECTIONS.map((s) => s.title), 'Other'];
	const indexBody = orderedTitles
		.filter((title) => grouped.has(title))
		.map((title) => {
			const entries = (grouped.get(title) ?? []).map((page) =>
				page.summary === undefined
					? `- [${page.title}](${page.markdownUrl})`
					: `- [${page.title}](${page.markdownUrl}): ${page.summary}`,
			);
			return `## ${title}\n\n${entries.join('\n')}\n`;
		})
		.join('\n');

	const index = `${header}\n${indexBody}`;
	await writeFile(join(distRoot, 'llms.txt'), index, 'utf8');
	// `/raw` and `/raw/index` answer with this index rather than the landing
	// page's hero frontmatter, so `concat("/raw", path)` on `/` is useful and a
	// bare `/raw` is browsable.
	await writeFile(join(rawRoot, 'index'), index, 'utf8');
	await writeFile(join(rawRoot, 'index.html'), index, 'utf8');

	const fullBody = pages
		.map(
			(page) =>
				`# ${page.title}\n\nSource: ${page.markdownUrl}\n\n${stripFrontmatter(page.content).trim()}\n`,
		)
		.join('\n---\n\n');

	await writeFile(join(distRoot, 'llms-full.txt'), `${header}\n${fullBody}`, 'utf8');

	console.log(
		`Wrote ${sources.length} markdown pages into dist/raw, wrote llms.txt and llms-full.txt`,
	);
}
