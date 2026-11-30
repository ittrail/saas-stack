// ESLint 9 flat config.
//
// The repo has had a `lint` script since the beginning but no eslint and no
// config, so `npm run lint` failed on a missing binary. It also passed
// `--ext .ts`, which ESLint 9 removed — file selection lives in `files` and
// `ignores` here instead.
//
// Deliberately close to the recommended sets rather than a house style: the
// point is to catch real mistakes (an undefined identifier, an unused import,
// a floating promise) on a codebase that has never been linted, not to
// reformat it.
import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: [
      '**/dist/**',
      '**/node_modules/**',
      // Plain CommonJS, not part of the TypeScript build.
      'admin-portal/**',
      // A demo app, not shipped.
      'test-app/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    // Keycloak theme scripts. These are shipped to a browser, not to Node, so
    // they are linted with the browser's globals — and they ARE linted, unlike
    // the FreeMarker templates beside them, because a syntax error in one is
    // invisible until a user loads a login or account page.
    files: ['keycloak/themes/**/*.js'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: {
        document: 'readonly',
        window: 'readonly',
        fetch: 'readonly',
        URLSearchParams: 'readonly',
        MutationObserver: 'readonly',
        setTimeout: 'readonly',
      },
    },
  },
  {
    // Plain Node scripts that run inside a service container
    // (scripts/license-binding-dev-e2e).
    files: ['scripts/**/*.js'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'script',
      globals: {
        Buffer: 'readonly',
        console: 'readonly',
        fetch: 'readonly',
        process: 'readonly',
        setTimeout: 'readonly',
      },
    },
  },
  {
    files: ['**/*.ts'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
    },
    rules: {
      // An unused argument is often deliberate in a handler signature; an
      // unused *variable* rarely is.
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
    },
  },
);
