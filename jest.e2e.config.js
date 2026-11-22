/**
 * jest.e2e.config.js — Jest configuration for the custom E2E test runner.
 *
 * The E2E tests use a custom TestContext harness (not Jest describe/it blocks).
 * Each feature file exports a register*() function and auto-registers via side effects.
 * We wrap each file in a single Jest "describe" that runs the entire test registry.
 */

module.exports = {
  displayName: 'e2e',
  testEnvironment: 'node',
  testMatch: ['<rootDir>/tests/e2e/**/*.jest.ts'],
  transform: {
    '^.+\\.tsx?$': [
      'ts-jest',
      {
        tsconfig: {
          module: 'commonjs',
          esModuleInterop: true,
          resolveJsonModule: true,
          strict: false,
          skipLibCheck: true,
        },
        diagnostics: false,
      },
    ],
  },
  moduleFileExtensions: ['ts', 'tsx', 'js', 'json'],
  testTimeout: 60000,
};
