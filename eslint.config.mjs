import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import importPlugin from 'eslint-plugin-import';

export default tseslint.config(
  {
    ignores: ['dist/**', 'build/**', 'coverage/**', 'node_modules/**', '*.min.js'],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['**/*.{ts,tsx,js,jsx,mjs,cjs}'],
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: {
        project: './tsconfig.eslint.json',
        tsconfigRootDir: import.meta.dirname,
        ecmaVersion: 'latest',
        sourceType: 'module',
      },
    },
    plugins: {
      '@typescript-eslint': tseslint.plugin,
      import: importPlugin,
    },
    rules: {
      'no-unused-vars': 'off',
      'no-console': 'off',
      '@typescript-eslint/no-explicit-any': 'off',
      // Used for lazy loading and for re-importing modules after jest.resetModules().
      '@typescript-eslint/no-require-imports': 'off',
      'no-empty': 'off',
      // Prevent new inline Unix-seconds computations; use nowSeconds() from
      // src/utils/time.ts instead so unit intent is explicit.
      'no-restricted-syntax': [
        'error',
        {
          selector:
            "BinaryExpression[operator='/'][left.callee.object.name='Date'][left.callee.property.name='now']",
          message: 'Use nowSeconds() from src/utils/time.ts instead of inline Date.now() / 1000.',
        },
      ],
      'import/no-extraneous-dependencies': [
        'error',
        {
          devDependencies: [
            '**/*.test.ts',
            '**/*.spec.ts',
            'tests/**/*.ts',
            'scripts/**/*.ts',
            '**/*.config.{js,mjs,cjs,ts}',
            'eslint.config.mjs',
          ],
        },
      ],
      'import/no-duplicates': 'error',
    },
  },
  {
    files: ['src/**/*.ts'],
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'warn',
        {
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
          ignoreRestSiblings: true,
        },
      ],
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-misused-promises': [
        'error',
        {
          checksVoidReturn: {
            arguments: false,
            attributes: false,
          },
        },
      ],
      // Configuration is centralized in src/config.ts (with validation,
      // documentation tests and Helm wiring checks). Reading process.env
      // directly bypasses that validation, so forbid it outside the
      // allow-listed config/secrets modules (see CONTRIBUTING.md).
      'no-restricted-properties': [
        'error',
        {
          object: 'process',
          property: 'env',
          message:
            'Read configuration via src/config.ts instead of process.env directly (see CONTRIBUTING.md).',
        },
      ],
    },
  },
  {
    // Allow-list: modules that legitimately read process.env.
    files: [
      'src/config.ts',
      'src/config.apiDocs.ts',
      'src/config/**/*.ts',
      'src/secrets/**/*.ts',
      'src/tracing.ts',
      'src/version.ts',
      'src/cli/**/*.ts',
    ],
    rules: { 'no-restricted-properties': 'off' },
  },
  {
    files: ['src/utils/logger.ts'],
    rules: {
      'no-console': 'off',
    },
  },
  {
    files: ['tests/**/*.ts', '**/*.test.ts'],
    rules: {
      // Tests compute expected timestamps independently of the helpers under test.
      'no-restricted-syntax': 'off',
      'no-restricted-properties': 'off',
      '@typescript-eslint/no-unused-vars': 'warn',
    },
  },
  {
    files: ['scripts/*.ts'],
    rules: {
      'no-restricted-syntax': 'off',
      'no-console': 'off',
    },
  },
);
