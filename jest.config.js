module.exports = {
  projects: [
    '<rootDir>/packages/clipping-core',
    '<rootDir>/apps/api',
    '<rootDir>/apps/web',
  ],
  collectCoverageFrom: [
    'packages/clipping-core/src/**/*.ts',
    '!packages/clipping-core/src/**/*.test.ts',
    'apps/api/src/**/*.ts',
    '!apps/api/src/**/*.test.ts',
    'apps/web/src/**/*.{ts,tsx}',
    '!apps/web/src/**/*.test.{ts,tsx}',
  ],
  coverageDirectory: '<rootDir>/coverage',
};
