/** @type {import('ts-jest').JestConfigWithTsJest} */
module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  testMatch: [
    '**/src/__tests__/**/jobStatus.test.ts',
    '**/src/__tests__/**/apiClient.test.ts',
    '**/src/__tests__/**/upload.test.ts',
    '**/src/__tests__/**/AudioWaveformTimeline.test.tsx',
    '**/src/__tests__/**/EditorSidebarInnovations.test.tsx',
    '**/src/__tests__/**/EditorSidebarRecipes.test.tsx',
    '**/src/__tests__/**/SystemAlerts.test.tsx',
  ],
  moduleFileExtensions: ['ts', 'tsx', 'js', 'jsx', 'json', 'node'],
  transform: {
    '^.+\\.tsx?$': ['ts-jest', {
      tsconfig: {
        strict: false,
        esModuleInterop: true,
        target: 'ES2022',
        jsx: 'react-jsx',
        lib: ['ES2022', 'DOM'],
      },
    }],
  },
  moduleNameMapper: {
    '^@/(.*)$': '<rootDir>/src/$1',
    '^@excerpt/clipping-core$': '<rootDir>/../../packages/clipping-core/src/index.ts',
    '^@excerpt/clipping-core/(.*)$': '<rootDir>/../../packages/clipping-core/src/$1',
  },
  testPathIgnorePatterns: ['/node_modules/', '/.next/'],
};
