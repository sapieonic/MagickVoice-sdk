// Fails when src/generated/v1.ts is not what `npm run generate` makes from spec/integrations-v1.yaml.
import { execFileSync } from 'node:child_process';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const pkgDir = fileURLToPath(new URL('..', import.meta.url));
const spec = fileURLToPath(new URL('../../../spec/integrations-v1.yaml', import.meta.url));
const committed = join(pkgDir, 'src', 'generated', 'v1.ts');
const require = createRequire(import.meta.url);
const otsPkg = require.resolve('openapi-typescript/package.json');
const otsBin = join(dirname(otsPkg), require(otsPkg).bin['openapi-typescript']);
const dir = mkdtempSync(join(tmpdir(), 'mv-generated-'));
try {
  const fresh = join(dir, 'v1.ts');
  execFileSync(process.execPath, [otsBin, spec, '-o', fresh], {
    stdio: 'pipe',
  });
  if (readFileSync(fresh, 'utf8') !== readFileSync(committed, 'utf8')) {
    console.error('src/generated/v1.ts is out of date with spec/integrations-v1.yaml: run `npm run generate` and commit.');
    process.exit(1);
  }
  console.log('generated types match spec/integrations-v1.yaml');
} finally {
  rmSync(dir, { recursive: true, force: true });
}
