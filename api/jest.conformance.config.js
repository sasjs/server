/**
 * The conformance run, kept apart from the unit suite and from the browser one.
 *
 * It boots `setupRoutes` and opens a socket, so the client under test speaks HTTP
 * to a server that is really running - and it is stateful in the order its cases
 * run (a sign-in, then the estate that sign-in reaches), so it runs as a single
 * worker.
 *
 * It needs no web build and no browser. The existing CLI conformance cases
 * require @sasjs/cli separately from the API dependencies. From any directory:
 *   npm install --prefix "$HOME/conformance-cli" --ignore-scripts @sasjs/cli@8.0.5
 *   export SASJS_CLI_ENTRY="$HOME/conformance-cli/node_modules/@sasjs/cli/build/index.js"
 * Then run `npm run test:conformance` from api/. A locally resolvable CLI also
 * works without the environment variable.
 */
module.exports = {
  preset: 'ts-jest/presets/js-with-ts',
  testEnvironment: 'node',
  testMatch: ['<rootDir>/src/conformance/**/*.spec.ts'],
  // Measured the same way as the unit suite, so the two numbers are comparable,
  // and written beside it rather than over it: this run is a different set of
  // tests reaching the same source, not a replacement for the unit report.
  collectCoverageFrom: ['src/**/{!(index),}.ts'],
  coverageDirectory: 'coverage-conformance',
  setupFiles: ['<rootDir>/src/setupEnv.ts'],
  testTimeout: 180000,
  maxWorkers: 1
}
