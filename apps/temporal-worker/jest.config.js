/** @type {import('ts-jest').JestConfigWithTsJest} */
export default {
  preset: 'ts-jest',
  testEnvironment: 'node',
  extensionsToTreatAsEsm: ['.ts'],
  moduleNameMapper: {
    '^(\\.{1,2}/.*)\\.js$': '$1',
    '^@self-healing-ci/exec-safe$':
      '<rootDir>/../../packages/exec-safe/src/index.ts',
    '^@self-healing-ci/static-analysis$':
      '<rootDir>/../../services/static-analysis/src/index.ts',
    '^@self-healing-ci/fuzzing$':
      '<rootDir>/../../services/fuzzing/src/index.ts',
    '^@self-healing-ci/attestation$':
      '<rootDir>/../../services/attestation/src/index.ts',
  },
  transformIgnorePatterns: ['node_modules/(?!(@self-healing-ci)/)'],
  transform: {
    '^.+\\.tsx?$': [
      'ts-jest',
      {
        useESM: true,
      },
    ],
  },
  testMatch: ['**/__tests__/**/*.ts', '**/?(*.)+(spec|test).ts'],
  collectCoverageFrom: [
    'src/**/*.ts',
    '!src/**/*.d.ts',
    '!src/**/*.test.ts',
    '!src/**/*.spec.ts',
  ],
  coverageDirectory: 'coverage',
  coverageReporters: ['text', 'lcov', 'html'],
  setupFilesAfterEnv: ['<rootDir>/src/test/setup.ts'],
  moduleFileExtensions: ['ts', 'js', 'json'],
  roots: ['<rootDir>/src'],
  testPathIgnorePatterns: ['/node_modules/', '/dist/'],
  verbose: true,
  clearMocks: true,
  restoreMocks: true,
};
