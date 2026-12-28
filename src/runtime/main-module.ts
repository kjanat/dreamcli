/** Detect direct module execution across supported runtimes. @module */

/**
 * Report whether the calling module is the process entrypoint, cross-runtime.
 *
 * Uses the runtime's native `import.meta.main` when available. On older Node
 * releases, compare the module filename with the resolved entry script.
 *
 * @param meta - The calling module's `import.meta`.
 * @returns `true` when the module was run as the entrypoint.
 *
 * @example
 * ```ts
 * if (isMainModule(import.meta)) cli('mycli').command(deploy).run();
 * ```
 */
export function isMainModule(meta: ImportMeta): boolean {
	if (typeof meta.main === 'boolean') return meta.main;
	const entry = globalThis.process?.argv[1];
	if (!entry || !meta.filename) return false;
	if (entry === meta.filename) return true;
	try {
		return globalThis.process.getBuiltinModule('fs').realpathSync(entry) === meta.filename;
	} catch {
		return false;
	}
}
