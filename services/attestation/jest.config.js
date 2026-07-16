/** @type {import('ts-jest').JestConfigWithTsJest} */
module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  roots: ['<rootDir>/src'],
  testMatch: ['**/?(*.)+(spec|test).ts'],
  verbose: true,
  // Workspace packages ship ESM; map to TS sources for ts-jest.
  moduleNameMapper: {
    '^@self-healing-ci/exec-safe$':
      '<rootDir>/../../packages/exec-safe/src/index.ts',
  },
};
