/** Run a scaffold with a deterministic filesystem failure in an isolated Node process. @module */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { basename } from 'node:path';
import { scaffold } from '../../src/create.ts';

const [scenario, target] = process.argv.slice(2);
const options = { name: 'demo', out: target, force: scenario === 'replace' };

if (scenario === 'contender') {
	// A successful overwrite or any other error fails the parent's race assertion.
	try {
		scaffold({ ...options, force: true });
	} catch (error) {
		if (error.code === 'SCAFFOLD_BUSY') process.exit(0);
		throw error;
	}
	throw new Error('A concurrent scaffold replaced a locked file');
}

const link = fs.linkSync;
fs.linkSync = (source, destination) => {
	if (scenario === 'project' && basename(destination) === 'hello.ts')
		throw new Error('project publication failed');
	if (basename(destination) === 'demo.test.ts') {
		execFileSync(process.execPath, [import.meta.filename, 'contender', target]);
		throw new Error('second file failed');
	}
	return link(source, destination);
};
if (scenario === 'stage') {
	fs.writeFileSync = () => {
		throw new Error('staging failed');
	};
}
syncBuiltinESMExports();
scaffold(scenario === 'project' ? { name: 'demo', directory: target } : options);
