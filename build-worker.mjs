// Bundles matcher.mjs, core.mjs and worker.mjs into dist/worker.js: one ES module with no imports, ready to paste
// into the Cloudflare dashboard's editor or to deploy with wrangler. No dependencies.
//
//   node build-worker.mjs

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const here = (name) => fileURLToPath(new URL(name, import.meta.url));

function strip(source) {
  return (
    source
      // import ... from '...';  (single or multi line)
      .replace(/^import[\s\S]*?from\s+['"][^'"]+['"];?\n/gm, '')
      // export function / const / class  ->  the declaration alone. `export default` is kept.
      .replace(/^export (?!default)/gm, '')
  );
}

const parts = [];
for (const file of ['matcher.mjs', 'core.mjs', 'worker.mjs']) {
  parts.push(`// ---- ${file} ----\n${strip(await readFile(here(file), 'utf8'))}`);
}
const output = `// AASA Doctor Worker. Built from matcher.mjs, core.mjs and worker.mjs by build-worker.mjs. Do not edit by hand.\n\n${parts.join('\n')}`;
await mkdir(here('dist'), { recursive: true });
await writeFile(here('dist/worker.js'), output);
console.log(`dist/worker.js: ${output.length} characters`);
