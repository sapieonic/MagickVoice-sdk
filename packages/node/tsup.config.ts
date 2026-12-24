import { readFileSync } from 'node:fs';
import { defineConfig } from 'tsup';

// The version lives in package.json only; the build injects it (User-Agent, VERSION).
const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as {
  version: string;
};

export default defineConfig({
  entry: { index: 'src/index.ts', testing: 'src/testing/index.ts' },
  format: ['esm', 'cjs'],
  dts: true,
  target: 'node20',
  platform: 'node',
  clean: true,
  sourcemap: true,
  splitting: false,
  removeNodeProtocol: false,
  // Class names are part of the API (error.name, the cross-copy instanceof brand): keep them.
  keepNames: true,
  // The testing entry imports the main entry by package name, so both share ONE copy of the
  // error classes and `instanceof` holds across `@magick-comms/sdk` and `@magick-comms/sdk/testing`.
  external: ['@magick-comms/sdk'],
  define: { __SDK_VERSION__: JSON.stringify(pkg.version) },
});
