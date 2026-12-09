#!/usr/bin/env node
// A checkout runs the TypeScript in src/ directly (Node ≥ 23.6 strips the types), so it never runs a stale build.
// The published package has no src/ and runs the build in dist/.
import { existsSync } from 'node:fs';

const src = new URL('../src/cli.ts', import.meta.url);
const useSrc = existsSync(src) && process.features?.typescript;
const { main, reportError } = await import(useSrc ? src.href : new URL('../dist/cli.js', import.meta.url).href);

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (err) => process.exit(reportError(err)),
);
