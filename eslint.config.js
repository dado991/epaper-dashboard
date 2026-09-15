// @ts-check
import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import eslintConfigPrettier from 'eslint-config-prettier';

export default tseslint.config(
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/build/**',
      '**/coverage/**',
      '**/playwright-report/**',
      '**/test-results/**',
      'gui/dist/**',
      'render/.cache/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  eslintConfigPrettier,
  {
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'warn',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
    },
  },
  {
    // Node ESM verification harnesses that also run code inside a browser
    // context via Playwright's page.evaluate (see gui/e2e/*.harness.mjs).
    files: ['**/*.harness.mjs'],
    languageOptions: {
      globals: {
        // Node globals
        process: 'readonly',
        console: 'readonly',
        fetch: 'readonly',
        // Browser globals (used inside page.evaluate callbacks)
        document: 'readonly',
        window: 'readonly',
        getComputedStyle: 'readonly',
      },
    },
  },
);
