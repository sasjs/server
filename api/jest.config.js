module.exports = {
  preset: 'ts-jest/presets/js-with-ts',
  testEnvironment: 'node',
  // The floor the suite already clears, measured rather than aspirational:
  // statements 60.35, branches 60.22, functions 65.67, lines 61.72 on the tree
  // that introduced this. The gap to 80 is what the FIXME above was waiting for,
  // and a gate that starts at 80 fails on the first push; a gate at today's
  // number stops the slide from here. Raise each value as the suite catches up -
  // a threshold below the measured number is a ratchet, one above it is a wall.
  coverageThreshold: {
    global: {
      statements: 60,
      branches: 60,
      functions: 65,
      lines: 61
    }
  },
  // `json-summary` is what `sasjs-release --coverage-ratchet` reads; `text` is
  // what a person reads in the log.
  coverageReporters: ['json-summary', 'text'],
  collectCoverageFrom: ['src/**/{!(index),}.ts'],
  // the suite declares the listener it assumes, see src/setupEnv.ts
  setupFiles: ['<rootDir>/src/setupEnv.ts'],
  testPathIgnorePatterns: [
    '/node_modules/',
    '<rootDir>/build/',
    // The browser test needs a web build and a browser, so it runs through
    // jest.e2e.config.js (`npm run test:e2e`) instead.
    '<rootDir>/src/e2e/',
    // The conformance run opens a socket and drives a real client, so it runs
    // through jest.conformance.config.js (`npm run test:conformance`).
    '<rootDir>/src/conformance/'
  ]
}
