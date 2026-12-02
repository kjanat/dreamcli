/** Initialize a standalone starter without touching a surrounding repository. @module */

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { basename, dirname } from 'node:path';

function gitLocalEnv(cwd, env) {
	const clean = { ...env };
	const local = spawnSync('git', ['rev-parse', '--local-env-vars'], { cwd, env, encoding: 'utf8' });
	if (local.status === 0) {
		for (const key of local.stdout.trim().split(/\s+/)) delete clean[key];
	}
	return { clean, local };
}

export function projectIdentity(directory, env) {
	let cwd = directory;
	while (!existsSync(cwd) && dirname(cwd) !== cwd) cwd = dirname(cwd);
	const { clean } = gitLocalEnv(cwd, env);
	const config = (key) => {
		const result = spawnSync('git', ['config', '--get', key], {
			cwd,
			env: clean,
			encoding: 'utf8',
		});
		return result.status === 0 ? result.stdout.trim() : '';
	};
	const name = env.GIT_AUTHOR_NAME || config('user.name');
	const email = env.GIT_AUTHOR_EMAIL || config('user.email');
	const auth = spawnSync('gh', ['api', '--hostname', 'github.com', 'user', '--jq', '.login'], {
		cwd,
		env: { ...clean, GH_PROMPT_DISABLED: '1' },
		encoding: 'utf8',
		timeout: 2500,
	});
	const owner =
		(auth.status === 0 && auth.stdout.trim()) ||
		config('github.user') ||
		/^(?:\d+\+)?([\w-]+)@users\.noreply\.github\.com$/i.exec(email)?.[1] ||
		'';
	const folder = basename(directory)
		.replace(/[^A-Za-z0-9_.-]+/g, '-')
		.replace(/^-+|-+$/g, '');
	const repository =
		/^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/.test(owner) && folder && !/^\.+$/.test(folder)
			? `https://github.com/${owner}/${folder}`
			: undefined;
	return {
		...((name || email) && { author: { ...(name && { name }), ...(email && { email }) } }),
		...(repository && { repository }),
	};
}

export function initGit(cwd, files, version, revision, env, remote) {
	const { clean, local } = gitLocalEnv(cwd, { ...env, LC_ALL: 'C' });
	if (local.status !== 0) return failure(local);
	const run = (...args) => spawnSync('git', args, { cwd, env: clean, encoding: 'utf8' });

	const repository = run('rev-parse', '--git-dir');
	if (repository.status === 0) return { skipped: 'existing-repository' };
	if (!repository.stderr?.includes('not a git repository')) return failure(repository);

	const message = ['-m', `Initialize with dreamcli create ${version}`];
	if (revision !== 'dev') message.push('-m', `DreamCLI-Revision: ${revision}`);
	for (const args of [
		['init', '--template='],
		...(remote ? [['remote', 'add', 'origin', `${remote}.git`]] : []),
		['add', '--', ...files],
		['commit', ...message, '--', ...files],
	]) {
		const result = run(...args);
		if (result.status !== 0) return failure(result);
	}
	const head = run('rev-parse', 'HEAD');
	return head.status === 0 ? { commit: head.stdout.trim() } : failure(head);
}

function failure(result) {
	return { error: result.stderr?.trim() || result.error?.message || 'Git exited unsuccessfully.' };
}
