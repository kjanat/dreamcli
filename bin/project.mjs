/** Resolve the npm dist-tag at init time; offline scaffolds use the tested build version. @module */

export async function latestTsdown(env) {
	if ((env.npm_config_offline ?? env.NPM_CONFIG_OFFLINE) === 'true') return undefined;
	try {
		const registry =
			env.npm_config_registry || env.NPM_CONFIG_REGISTRY || 'https://registry.npmjs.org/';
		const response = await fetch(new URL('tsdown/latest', registry.replace(/\/?$/, '/')), {
			signal: AbortSignal.timeout(8000),
			headers: { Accept: 'application/json' },
		});
		if (!response.ok) return undefined;
		const { version } = await response.json();
		return typeof version === 'string' && /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(version)
			? version
			: undefined;
	} catch {
		return undefined;
	}
}
