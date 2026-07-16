/** @type {import('ts-jest').JestConfigWithTsJest} */
export default {
  preset: 'ts-jest',
  testEnvironment: 'node',
  extensionsToTreatAsEsm: ['.ts'],
  moduleNameMapper: {
    '^(\\.{1,2}/.*)\\.js$': '$1',
    '^@self-healing-ci/exec-safe$':
      '<rootDir>/../../packages/exec-safe/src/index.ts',
  },
  transform: {
    '^.+\\.tsx?$': [
      'ts-jest',
      {
        useESM: true,
      },
    ],
  },
  transformIgnorePatterns: [
    '/node_modules/(?!(ora|chalk|cli-spinners|is-unicode-supported|log-symbols|stdin-discarder|string-width|strip-ansi|ansi-regex|get-east-asian-width|emoji-regex|restore-cursor|onetime|mimic-fn|signal-exit)/)',
  ],
  setupFilesAfterEnv: ['<rootDir>/src/test/setup.ts'],
  testMatch: ['**/?(*.)+(spec|test).ts'],
  roots: ['<rootDir>/src'],
  verbose: true,
  clearMocks: true,
  restoreMocks: true,
};
