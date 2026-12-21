/** Stage and publish scaffold files while holding exclusive locks on their destinations. @module */

import {
	chmodSync,
	linkSync,
	lstatSync,
	mkdirSync,
	renameSync,
	rmdirSync,
	rmSync,
	statSync,
	writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { CLIError } from '../core/errors/index.ts';

function makeDirectory(path: string, created: string[]): void {
	try {
		mkdirSync(path);
		created.push(path);
	} catch (error) {
		const { code } = error as NodeJS.ErrnoException;
		if (code === 'EEXIST' && statSync(path, { throwIfNoEntry: false })?.isDirectory()) return;
		if (code !== 'ENOENT' || dirname(path) === path) throw error;
		makeDirectory(dirname(path), created);
		makeDirectory(path, created);
	}
}

interface StagedFile {
	path: string;
	lock: string;
	backup?: string;
	published?: boolean;
}

function lockFile(path: string): StagedFile {
	const lock = `${path}.dreamcli-lock`;
	try {
		mkdirSync(lock, { mode: 0o700 });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
		throw new CLIError(`Scaffold destination is locked: ${path}`, {
			code: 'SCAFFOLD_BUSY',
			suggest: `Retry after the other scaffold finishes. If it was interrupted, inspect ${lock} before removing it.`,
		});
	}
	return { path, lock };
}

function stage(file: StagedFile, content: string, force: boolean, mode?: number): void {
	const existing = lstatSync(file.path, { throwIfNoEntry: false });
	if (existing && !existing.isFile()) {
		throw new CLIError(`Cannot replace a path that is not a regular file: ${file.path}`, {
			code: 'SCAFFOLD_NOT_A_FILE',
		});
	}
	if (existing && !force) throw existingFile(file.path);
	const source = join(file.lock, 'new');
	writeFileSync(source, content, mode === undefined ? undefined : { mode });
	if (existing) {
		chmodSync(source, existing.mode & 0o777);
		file.backup = join(file.lock, 'original');
		linkSync(file.path, file.backup);
	}
}

function publish(file: StagedFile): void {
	const source = join(file.lock, 'new');
	if (file.backup) renameSync(source, file.path);
	else {
		try {
			linkSync(source, file.path);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw existingFile(file.path);
			throw error;
		}
	}
	file.published = true;
}

/** Acquire every destination before publishing. Retain its backup if a restore itself fails. */
export function publishFiles(
	files: readonly { path: string; content: string; preserveExisting?: boolean; mode?: number }[],
	force: boolean,
): void {
	const directories: string[] = [];
	const staged: StagedFile[] = [];
	const errors: unknown[] = [];
	try {
		for (const { path, content, preserveExisting, mode } of files) {
			makeDirectory(dirname(path), directories);
			const file = lockFile(path);
			staged.push(file);
			stage(file, content, force && !preserveExisting, mode);
		}
		for (const file of staged) publish(file);
	} catch (error) {
		errors.push(error);
	}
	const rollback = errors.length > 0;
	for (const file of staged.reverse()) {
		try {
			if (rollback && file.published) {
				if (file.backup) renameSync(file.backup, file.path);
				else rmSync(file.path);
			}
			rmSync(file.lock, { recursive: true });
		} catch (error) {
			errors.push(error);
		}
	}
	if (rollback) {
		for (const path of directories.reverse()) {
			try {
				rmdirSync(path);
			} catch {
				// A concurrent writer may have populated this directory.
			}
		}
	}
	if (errors.length === 1) throw errors[0];
	if (errors.length > 1) throw new AggregateError(errors, 'Could not clean up scaffold files.');
}

function existingFile(path: string): CLIError {
	return new CLIError(`Refusing to overwrite existing file: ${path}`, {
		code: 'SCAFFOLD_FILE_EXISTS',
		suggest: 'Use --force to replace the existing starter file.',
	});
}
