// Jest's CommonJS VM cannot execute mongodb 7's dynamic import('os') without
// --experimental-vm-modules. Resolve the Node adapter at the test boundary;
// never replace the MongoClient, connection, metadata, or database operations.
// Remove when NODE-7832 is fixed in the driver.
const os = require('node:os')
const fs = require('node:fs')
const crypto = require('node:crypto')

// This is a copy of the driver's internal contract. Fail closed if its source
// changes, rather than silently testing a different implementation on upgrade.
const expectedHash = 'e3d9c1ca7ec4f75cf80b2611f3ae682575eed66e51792f95554726d5ce5be33d'
for (const name of ['mongodb', 'mongodb-memory-server-core/node_modules/mongodb']) {
  const adapter = require.resolve(`${name}/lib/runtime_adapters.js`)
  const actual = crypto.createHash('sha256').update(fs.readFileSync(adapter)).digest('hex')
  if (actual !== expectedHash) throw new Error(`MongoDB runtime adapter changed: ${adapter}`)
}

exports.ALLOWED_DRIVER_REQUIRE_PROPERTY_NAME = 'allowedDriverRequire'
exports.resolveRuntimeAdapters = async (options) => ({
  os: options.runtimeAdapters?.os ?? os
})
