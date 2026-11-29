// Bundles matrix-js-sdk for the browser into ../../Falcon/wwwroot/js/vendor/matrix/:
//   matrix-sdk.js        the SDK (ES module, minified)
//   chunk-*.js           parts loaded on demand (the crypto glue)
//   *.wasm               the Rust crypto, next to the chunk that loads it
// Run through build.sh (it installs exactly the versions in package-lock.json).
import { build } from 'esbuild';
import { cpSync, mkdirSync, rmSync, readdirSync, statSync, existsSync } from 'node:fs';

import { dirname, join } from 'node:path';

const out = process.argv[2];
if (!out) throw new Error('usage: node build.mjs <output folder>');
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

await build({
  entryPoints: { 'matrix-sdk': 'entry.js' },
  bundle: true,
  splitting: true,          // the crypto stays a separate file, loaded only when needed
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  minify: true,
  outdir: out,
  chunkNames: 'chunk-[hash]',
  legalComments: 'linked',  // licences of everything bundled: matrix-sdk.js.LEGAL.txt
  define: { 'process.env.NODE_ENV': '"production"', global: 'globalThis' },
  logLevel: 'info',
});

// The crypto package fetches its .wasm by a URL relative to the module that loads it; the
// bundle keeps that code, so the file has to sit in the same relative place next to the chunks.
// (Its package.json is not exported, so the folder is taken from node_modules directly.)
const cryptoDir = join(process.cwd(), 'node_modules', '@matrix-org', 'matrix-sdk-crypto-wasm');
const wasms = [];
const walk = (dir) => {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p);
    else if (name.endsWith('.wasm')) wasms.push(p);
  }
};
walk(cryptoDir);
for (const wasm of wasms) {
  const rel = wasm.slice(cryptoDir.length + 1);
  const dest = join(out, rel);
  mkdirSync(dirname(dest), { recursive: true });
  cpSync(wasm, dest);
  console.log(`  copied ${rel}`);
}
if (!wasms.length || !existsSync(out)) throw new Error('no .wasm found in @matrix-org/matrix-sdk-crypto-wasm');
