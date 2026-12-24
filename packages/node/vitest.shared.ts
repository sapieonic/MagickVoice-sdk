import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as {
  version: string;
};

/** Shared by the unit and conformance configs: same version define and self-import alias as the build. */
export const shared = {
  define: { __SDK_VERSION__: JSON.stringify(pkg.version) },
  resolve: {
    alias: { '@magick-comms/sdk': fileURLToPath(new URL('./src/index.ts', import.meta.url)) },
  },
};
