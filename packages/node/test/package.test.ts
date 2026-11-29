import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import pkg from '../package.json' with { type: 'json' };

describe('package.json', () => {
  it('has zero runtime dependencies', () => {
    const p = pkg as Record<string, unknown>;
    expect(p.dependencies ?? {}).toEqual({});
    expect(p.peerDependencies ?? {}).toEqual({});
    expect(p.optionalDependencies ?? {}).toEqual({});
  });

  it('publishes publicly with provenance, from a repository npm can check it against', () => {
    const p = pkg as Record<string, unknown>;
    expect(p.publishConfig).toEqual({ access: 'public', provenance: true });
    expect(p.repository).toMatchObject({ type: 'git', directory: 'packages/node' });
  });

  it('exports ESM, CJS and types for both entries', () => {
    for (const entry of ['.', './testing'] as const) {
      const name = entry === '.' ? 'index' : 'testing';
      expect(pkg.exports[entry]).toEqual({
        import: { types: `./dist/${name}.d.ts`, default: `./dist/${name}.js` },
        require: { types: `./dist/${name}.d.cts`, default: `./dist/${name}.cjs` },
      });
    }
    expect(pkg.engines.node).toBe('>=20');
  });

  it('src imports only node: built-ins, relative files and its own entry', () => {
    const files = readdirSync(new URL('../src', import.meta.url), { recursive: true, encoding: 'utf8' }).filter((f) =>
      f.endsWith('.ts'),
    );
    expect(files.length).toBeGreaterThan(5);
    for (const file of files) {
      const text = readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8');
      for (const [, spec] of text.matchAll(/(?:from|import)\s+'([^']+)'/g)) {
        expect(spec, `${file}: ${spec}`).toMatch(/^(node:|\.|@magickvoice\/sdk$)/);
      }
    }
  });

  it('the generated types exist', () => {
    expect(existsSync(new URL('../src/generated/v1.ts', import.meta.url))).toBe(true);
  });
});
