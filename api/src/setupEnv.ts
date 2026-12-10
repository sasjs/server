/**
 * Runs before each unit spec (jest setupFiles).
 *
 * The unit suite mounts the express app directly and never opens a socket, but
 * `verifyEnvVariables` refuses an environment that enables no listener, so the
 * suite declares the one it assumes: a single plain HTTP port. Specs that test the
 * listener rules build their own environment object and call `resolveListeners`
 * directly, so this default never hides a rule they assert.
 */
import os from 'os'
import mongoose from 'mongoose'

if (!process.env.HTTP_PORT && !process.env.HTTPS_PORT)
  process.env.HTTP_PORT = '5000'

// MongoDB Node driver >= 7.6 loads `os` via dynamic `import('os')` when
// building client metadata, which fails in Jest's CommonJS VM without
// `--experimental-vm-modules` (Automattic/mongoose#16596). Supplying the `os`
// runtime adapter here keeps Jest on its standard CJS runner.
const originalConnect = mongoose.connect.bind(mongoose)
mongoose.connect = ((uri: string, options?: mongoose.ConnectOptions) =>
  originalConnect(uri, {
    ...options,
    runtimeAdapters: { os, ...(options as any)?.runtimeAdapters }
  } as mongoose.ConnectOptions)) as typeof mongoose.connect
