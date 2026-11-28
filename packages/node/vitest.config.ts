import { defineConfig } from 'vitest/config';
import { shared } from './vitest.shared.js';

export default defineConfig({
  ...shared,
  test: {
    include: ['test/**/*.test.ts'],
    exclude: ['test/conformance.test.ts'],
  },
});
