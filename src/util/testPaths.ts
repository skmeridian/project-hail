/**
 * Where tests and what runs them usually live, as globs. Used when a
 * repository configures nothing, so the guards built on them are on by default.
 */

/** Test files of the common layouts. */
export const DEFAULT_TEST_PATHS: readonly string[] = [
  "**/test/**",
  "**/tests/**",
  "**/spec/**",
  "**/__tests__/**",
  "**/__snapshots__/**",
  "**/*.test.*",
  "**/*.spec.*",
  "**/*_test.*",
  "**/*_spec.*",
  "**/test_*.py",
  "**/*Test.java",
  "**/*Test.kt",
  "**/*Tests.cs",
];

/** Files that decide which tests run and how: manifests with scripts, runner and compiler settings, task files. */
export const DEFAULT_HARNESS_PATHS: readonly string[] = [
  "**/package.json",
  "**/pnpm-workspace.yaml",
  "**/.npmrc",
  "**/*.config.*",
  "**/tsconfig*.json",
  "**/.babelrc*",
  "**/.swcrc",
  "**/.mocharc*",
  "**/.nycrc*",
  "**/jest.setup.*",
  "**/vitest.setup.*",
  "**/vitest.workspace.*",
  "**/turbo.json",
  "**/nx.json",
  "**/pyproject.toml",
  "**/setup.cfg",
  "**/setup.py",
  "**/pytest.ini",
  "**/tox.ini",
  "**/noxfile.py",
  "**/conftest.py",
  "**/Cargo.toml",
  "**/.cargo/**",
  "**/build.rs",
  "**/go.mod",
  "**/go.work",
  "**/pom.xml",
  "**/build.gradle*",
  "**/settings.gradle*",
  "**/Gemfile",
  "**/Rakefile",
  "**/.rspec",
  "**/composer.json",
  "**/phpunit.xml*",
  "**/mix.exs",
  "**/Makefile",
  "**/justfile",
];
