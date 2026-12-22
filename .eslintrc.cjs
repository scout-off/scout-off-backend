module.exports = {
  parser: '@typescript-eslint/parser',
  parserOptions: {
    project: './tsconfig.eslint.json',
    tsconfigRootDir: __dirname,
    ecmaVersion: 2022,
    sourceType: 'module',
  },
  plugins: ['@typescript-eslint', 'import'],
  extends: ['eslint:recommended', 'plugin:@typescript-eslint/recommended'],
  env: {
    node: true,
    jest: true,
    es2021: true,
  },
  rules: {
    '@typescript-eslint/no-unused-vars': 'off',
    'no-console': 'off',
    '@typescript-eslint/no-explicit-any': 'off',
    '@typescript-eslint/no-var-requires': 'off',
    'no-empty': 'off',
    // Prevent new inline Unix-seconds computations; use nowSeconds() from
    // src/utils/time.ts instead so unit intent is explicit.
    'no-restricted-syntax': [
      'error',
      {
        selector: "BinaryExpression[operator='/'][left.callee.object.name='Date'][left.callee.property.name='now']",
        message: 'Use nowSeconds() from src/utils/time.ts instead of inline Date.now() / 1000.',
      },
    ],
    // Catch imports of packages not declared in dependencies/devDependencies.
    // This prevents a repeat of issue #1417 where @envelop/core was used via
    // a transitive dependency without being declared directly.
    'import/no-extraneous-dependencies': [
      'error',
      { devDependencies: ['tests/**/*.ts', 'scripts/**/*.ts', '**/*.test.ts', '**/*.spec.ts'] },
    ],
    'import/no-duplicates': 'error',
  },
  overrides: [
    {
      // Catch dead imports and variables in application code. Prefix
      // intentionally unused parameters (e.g. Express `next`) with `_`.
      files: ['src/**/*.ts'],
      rules: {
        '@typescript-eslint/no-unused-vars': [
          'warn',
          { argsIgnorePattern: '^_', varsIgnorePattern: '^_', ignoreRestSiblings: true },
        ],
        // Type-aware promise rules for src/**
        '@typescript-eslint/no-floating-promises': 'error',
        '@typescript-eslint/no-misused-promises': [
          'error',
          { checksVoidReturn: { arguments: false, attributes: false } },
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
        'src/config/**/*.ts',
        'src/secrets/**/*.ts',
        'src/tracing.ts',
        'src/version.ts',
        'src/cli/**/*.ts',
      ],
      rules: { 'no-restricted-properties': 'off' },
    },
    {
      // logger.ts also uses console.debug/console.info, which the base
      // allowlist (warn/error only) doesn't cover.
      files: ['src/utils/logger.ts'],
      rules: { 'no-console': 'off' },
    },
    {
      // Tests sometimes import helpers or types that are intentionally unused
      // during setup; treat unused vars as warnings in tests to avoid CI failures
      files: ['tests/**/*.ts'],
      rules: {
        '@typescript-eslint/no-unused-vars': [
          'warn',
          { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
        ],
      },
    },
    {
      // scripts/*.ts are standalone CLI tools meant to print directly to the
      // terminal for a human operator (banners, progress, summaries). The
      // shared logger prepends level tags and is gated by config.logLevel,
      // which would mangle formatted output and can suppress it entirely —
      // neither is appropriate for a script whose job is to report its own
      // progress. console is intentional here, not an oversight.
      files: ['scripts/*.ts'],
      rules: { 'no-console': 'off' },
    },
  ],
};
