// tsc rewrites `./x.ts` imports to `./x.js` in emitted JavaScript but not in declaration files.
// Rewrite them too, so consumers resolve the types without `allowImportingTsExtensions`.
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const dist = new URL('../dist/', import.meta.url).pathname;

for (const name of await readdir(dist)) {
    if (!name.endsWith('.d.ts')) {
        continue;
    }

    const path = join(dist, name);
    const source = await readFile(path, 'utf8');
    const fixed = source.replace(/(from\s+['"]\.\/[^'"]+?)\.tsx?(['"])/g, '$1.js$2').replace(/(import\(['"]\.\/[^'"]+?)\.tsx?(['"]\))/g, '$1.js$2');

    if (fixed !== source) {
        await writeFile(path, fixed);
    }
}
