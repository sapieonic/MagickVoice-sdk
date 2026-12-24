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
    // npm compares the URL with the GitHub repository's, case included.
    expect(p.repository).toEqual({
      type: 'git',
      url: 'git+https://github.com/sapieonic/MagickVoice-sdk.git',
      directory: 'packages/node',
    });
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
        expect(spec, `${file}: ${spec}`).toMatch(/^(node:|\.|@magick-comms\/sdk$)/);
      }
    }
  });

  it('user docs do not pin features to version numbers (release-please picks them)', () => {
    const root = new URL('../../../', import.meta.url);
    const docs = readdirSync(new URL('docs/', root)).filter((f) => f.endsWith('.md')).map((f) => `docs/${f}`);
    for (const file of ['README.md', 'packages/node/README.md', ...docs]) {
      let text = readFileSync(new URL(file, root), 'utf8');
      // The root README's "Releasing" section explains release-please's own version rules.
      if (file === 'README.md') text = text.split('## Releasing')[0]!;
      expect(text, file).not.toMatch(/\b(?:new in|before|since|until|in|as of) v?\d+\.\d+(?:\.\d+)?\b/i);
      expect(text, file).not.toMatch(/\|\s*v?\d+\.\d+(?:\.\d+)?:/);
    }
  });

  it('the generated types exist', () => {
    expect(existsSync(new URL('../src/generated/v1.ts', import.meta.url))).toBe(true);
  });
});
