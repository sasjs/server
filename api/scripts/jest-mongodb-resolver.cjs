// Restrict the workaround to the MongoDB driver's internal module. Other
// packages' relative imports with the same name must resolve normally.
const path = require('node:path')
const fs = require('node:fs')

module.exports = (request, options) => {
  const resolved = options.defaultResolver(request, options)
  if (request !== './runtime_adapters') return resolved

  const packageFile = path.resolve(path.dirname(resolved), '..', 'package.json')
  if (!fs.existsSync(packageFile)) return resolved
  const pkg = JSON.parse(fs.readFileSync(packageFile, 'utf8'))
  if (pkg.name !== 'mongodb' || path.basename(resolved) !== 'runtime_adapters.js')
    return resolved

  return path.join(__dirname, 'jest-mongodb-runtime-adapter.cjs')
}
