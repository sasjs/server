import { dirname, join } from 'path'

export const cliEntry = (): string => {
  if (process.env.SASJS_CLI_ENTRY) return process.env.SASJS_CLI_ENTRY
  try {
    return join(
      dirname(require.resolve('@sasjs/cli/package.json')),
      'build/index.js'
    )
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'MODULE_NOT_FOUND')
      throw error
    throw new Error(
      'The conformance run needs the CLI as a process. Install and select it:\n' +
        'npm install --prefix "$HOME/conformance-cli" --ignore-scripts @sasjs/cli@8.0.5\n' +
        'export SASJS_CLI_ENTRY="$HOME/conformance-cli/node_modules/@sasjs/cli/build/index.js"'
    )
  }
}
