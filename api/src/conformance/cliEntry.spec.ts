import { spawnSync } from 'child_process'
import { mkdtemp, readFile, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { transpileModule, ModuleKind } from 'typescript'

test('explains how to install and select the CLI when it is missing', async () => {
  const root = await mkdtemp(join(tmpdir(), 'missing-cli-'))
  try {
    // Copy the actual resolver into an isolated module tree: neither the project
    // nor a developer's NODE_PATH or SASJS_CLI_ENTRY can supply the CLI.
    const source = await readFile(join(__dirname, 'cliEntry.ts'), 'utf8')
    const entry = join(root, 'cliEntry.js')
    await writeFile(
      entry,
      transpileModule(source, {
        compilerOptions: { module: ModuleKind.CommonJS }
      }).outputText
    )
    const result = spawnSync(
      process.execPath,
      ['-e', `require(${JSON.stringify(entry)}).cliEntry()`],
      { cwd: root, env: { HOME: root, USERPROFILE: root }, encoding: 'utf8' }
    )
    expect(result.error).toBeUndefined()
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain(
      'npm install --prefix "$HOME/conformance-cli" --ignore-scripts @sasjs/cli@8.0.5'
    )
    expect(result.stderr).toContain(
      'SASJS_CLI_ENTRY="$HOME/conformance-cli/node_modules/@sasjs/cli/build/index.js"'
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
