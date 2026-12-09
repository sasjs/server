// Genuine desktop TypeScript server + built Studio + Chromium + real Node REPL.
// Prerequisites: web/build, api/node_modules, Node with ts-node, Playwright and
// Chromium. Run from web/: node --test scripts/test-retained-session-real-server-browser.mjs
// Linux only (/proc ownership checks and Unix process groups). No SAS engine.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

const web = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const api = path.resolve(web, '../api')
const requireApi = createRequire(path.join(api, 'package.json'))
const { chromium } = requireApi('playwright')
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const until = async (check, label, timeout = 15000) => {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    if (await check()) return
    await wait(50)
  }
  throw new Error(`Timed out: ${label}`)
}
const getPort = async () => {
  const socket = createServer()
  await new Promise((resolve, reject) => {
    socket.once('error', reject)
    socket.listen(0, '127.0.0.1', resolve)
  })
  const { port } = socket.address()
  await new Promise((resolve) => socket.close(resolve))
  return port
}
const proc = async (pid) => {
  try {
    const stat = await readFile(`/proc/${pid}/stat`, 'utf8')
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
    return {
      state: fields[0],
      parent: Number(fields[1]),
      started: fields[19],
      args: await readFile(`/proc/${pid}/cmdline`, 'utf8')
    }
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ESRCH') return null
    throw error
  }
}

test(
  'real desktop Studio retains JS, streams logs, and cleans up on terminate, tab close and retain off',
  { timeout: 120000 },
  async () => {
    assert.equal(
      process.platform,
      'linux',
      'Linux /proc and Unix process groups required'
    )
    await readFile(path.join(web, 'build/index.html'))
    const scratch = await mkdtemp(path.join(tmpdir(), 'studio-real-retained-'))
    const home = path.join(scratch, 'home')
    const root = path.join(scratch, 'root')
    await mkdir(home, { recursive: true })
    await mkdir(root, { recursive: true })
    const pids = new Map()
    let server,
      browser,
      page,
      logs = '',
      closed = false
    try {
      const port = await getPort()
      const origin = `http://127.0.0.1:${port}`
      const env = {
        PATH: process.env.PATH || '/usr/bin:/bin',
        HOME: home,
        TMPDIR: scratch,
        SASJS_ROOT: root,
        MODE: 'desktop',
        RUN_TIMES: 'js',
        NODE_PATH: process.execPath,
        HTTP_PORT: String(port),
        HTTP_BIND_ADDRESS: '127.0.0.1',
        NODE_OPTIONS: '',
        NO_PROXY: '127.0.0.1,localhost',
        no_proxy: '127.0.0.1,localhost'
      }
      server = spawn(
        process.execPath,
        ['-r', 'ts-node/register/transpile-only', 'src/server.ts'],
        {
          cwd: api,
          env,
          stdio: ['ignore', 'pipe', 'pipe']
        }
      )
      server.stdout.on('data', (data) => {
        logs += data
      })
      server.stderr.on('data', (data) => {
        logs += data
      })
      server.on('exit', () => {
        closed = true
      })
      await until(
        async () => {
          if (closed) throw new Error(`Server exited during startup:\n${logs}`)
          try {
            return (await fetch(`${origin}/SASjsApi/info`)).ok
          } catch {
            return false
          }
        },
        'desktop server startup',
        45000
      )
      const info = await (await fetch(`${origin}/SASjsApi/info`)).json()
      assert.equal(info.mode, 'desktop')
      assert.deepEqual(info.runTimes, ['js'])
      // Exercise a fresh default program on the JS-only host, without seeding
      // a JS file or relying on a deep link.
      browser = await chromium.launch({
        executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium',
        headless: true,
        args: ['--no-sandbox', '--disable-dev-shm-usage'],
        env: { ...env }
      })
      const context = await browser.newContext({
        viewport: { width: 1400, height: 900 }
      })
      page = await context.newPage()
      const ws = [],
        tickets = [],
        executes = []
      const observeSocket = (socket) => {
        const entry = {
          url: socket.url(),
          sent: [],
          received: [],
          closed: false
        }
        ws.push(entry)
        socket.on('framesent', ({ payload }) =>
          entry.sent.push(JSON.parse(payload))
        )
        socket.on('framereceived', ({ payload }) =>
          entry.received.push(JSON.parse(payload))
        )
        socket.on('close', () => {
          entry.closed = true
        })
      }
      page.on('websocket', observeSocket)
      page.on('request', (request) => {
        const pathname = new URL(request.url()).pathname
        if (request.method() !== 'POST') return
        if (pathname === '/SASjsApi/code/retained-session')
          tickets.push(request.postDataJSON())
        if (pathname === '/SASjsApi/code/execute')
          executes.push(request.postDataJSON())
      })
      await page.goto(`${origin}/studio`)
      await page.waitForURL(/filePath=/, { timeout: 30000 })
      const defaultPath = new URL(page.url()).searchParams.get('filePath')
      assert.ok(
        defaultPath?.endsWith('/program.js'),
        `unexpected default path: ${defaultPath}`
      )
      const retain = page.getByRole('switch', { name: 'Retain session' })
      try {
        await retain.waitFor({ timeout: 30000 })
      } catch (error) {
        throw new Error(
          `${error}\nPAGE: ${await page.locator('body').innerText()}\nURL: ${page.url()}`
        )
      }
      const cap = await page.evaluate(async () => {
        const response = await fetch('/SASjsApi/code/retained-session')
        return { status: response.status, body: await response.json() }
      })
      assert.deepEqual(cap, {
        status: 200,
        body: { available: true, runtimes: { sas: false, js: true } }
      })
      const tab = (name) =>
        page.getByRole('tab').filter({ hasText: new RegExp(`^${name}$`, 'i') })
      const enter = async (code) => {
        await tab('Code').click()
        const editor = page.locator('.monaco-editor textarea.inputarea').first()
        await editor.focus()
        await page.waitForFunction(
          () =>
            document.activeElement ===
            document.querySelector('.monaco-editor textarea.inputarea'),
          null,
          { timeout: 5000 }
        )
        await page.keyboard.press('Control+A')
        if (code) {
          await page.keyboard.insertText(code)
          await page.waitForFunction(
            (expected) => {
              const lines = document.querySelector('.monaco-editor .view-lines')
              return Boolean(
                lines && lines.textContent?.replace(/\u00a0/g, ' ') === expected
              )
            },
            code,
            { timeout: 5000 }
          )
        }
      }
      const run = async (code) => {
        await enter(code)
        await page.locator('button').filter({ hasText: /^RUN$/ }).click()
      }
      const logHas = async (text) =>
        until(async () => {
          const log = page.locator('#log')
          return (
            (await log.isVisible().catch(() => false)) &&
            (await log.textContent())?.includes(text)
          )
        }, `visible log ${text}`)
      const pidFromLog = async (marker) => {
        await logHas(marker)
        const text = await page.locator('#log').innerText()
        const match = text.match(new RegExp(`${marker}(\\d+)`))
        assert.ok(match, `missing PID after ${marker}: ${text}`)
        const pid = Number(match[1])
        const entry = await proc(pid)
        assert.equal(
          entry?.parent,
          server.pid,
          'REPL is a direct child of the real server'
        )
        assert.ok(
          entry.args.includes('--interactive'),
          'child is the real Node interactive REPL'
        )
        pids.set(pid, entry.started)
        return pid
      }
      await retain.check()
      await run(
        "globalThis.savedValue = 'alpha'; console.log('FIRST_PID=' + process.pid); setTimeout(() => console.log('DELAYED_LIVE_LOG'), 700)"
      )
      const first = await pidFromLog('FIRST_PID=')
      await logHas('DELAYED_LIVE_LOG') // stays on the live log tab
      await run(
        "console.log('SECOND_VALUE=' + savedValue + ' PID=' + process.pid)"
      )
      await logHas(`SECOND_VALUE=alpha PID=${first}`)
      assert.equal(ws.length, 1)
      assert.equal(new URL(ws[0].url).pathname, '/SASjsApi/code/session')
      assert.deepEqual(ws[0].sent, [
        {
          type: 'run',
          code: "globalThis.savedValue = 'alpha'; console.log('FIRST_PID=' + process.pid); setTimeout(() => console.log('DELAYED_LIVE_LOG'), 700)"
        },
        {
          type: 'run',
          code: "console.log('SECOND_VALUE=' + savedValue + ' PID=' + process.pid)"
        }
      ])
      assert.ok(
        ws[0].received.some(
          (frame) =>
            frame.type === 'log' && frame.text.includes('DELAYED_LIVE_LOG')
        )
      )
      assert.deepEqual(tickets, [{ runtime: 'js' }])
      assert.equal(executes.length, 0)
      page.on('dialog', (dialog) => dialog.accept())
      await page
        .getByRole('treeitem', { name: 'home', exact: true })
        .locator('.MuiTreeItem-content')
        .first()
        .click()
      await page.waitForURL(/folderPath=/)
      assert.ok(await proc(first), 'JS process survives opening a folder')
      assert.equal(ws[0].closed, false)
      await page
        .getByRole('treeitem', { name: 'program.js', exact: true })
        .locator('.MuiTreeItem-content')
        .click()
      await retain.waitFor({ timeout: 30000 })
      await run(
        "console.log('AFTER_FOLDER=' + savedValue + ' PID=' + process.pid)"
      )
      await logHas(`AFTER_FOLDER=alpha PID=${first}`)
      assert.equal(ws.length, 1, 'folder navigation reuses original socket')
      await page.getByRole('tab', { name: 'Home', exact: true }).click()
      assert.ok(await proc(first), 'JS process survives leaving Studio')
      assert.equal(ws[0].closed, false)
      await page.getByRole('tab', { name: 'Studio', exact: true }).click()
      await page
        .getByRole('switch', { name: 'Retain session' })
        .waitFor({ timeout: 30000 })
      await until(
        async () =>
          (await page.locator('body').innerText()).includes(
            'JS interactive REPL live'
          ),
        'JS live label after return'
      )
      assert.equal(
        await page.getByRole('switch', { name: 'Retain session' }).isChecked(),
        true
      )
      await run(
        "console.log('AFTER_NAV=' + savedValue + ' PID=' + process.pid)"
      )
      await logHas(`AFTER_NAV=alpha PID=${first}`)
      assert.equal(ws.length, 1, 'navigation reuses original socket')
      assert.deepEqual(tickets, [{ runtime: 'js' }])
      assert.equal(executes.length, 0)
      await page.getByRole('button', { name: 'Terminate session' }).click()
      await until(
        async () => !(await proc(first)),
        'Terminate reaps first REPL'
      )

      await run("console.log('TAB_PID=' + process.pid)")
      const second = await pidFromLog('TAB_PID=')
      assert.notEqual(second, first)
      assert.equal(ws.length, 2)
      await page.close()
      await until(
        async () => !(await proc(second)),
        'tab close reaps second REPL'
      )

      page = await context.newPage()
      page.on('websocket', observeSocket)
      page.on('request', (request) => {
        if (
          request.method() === 'POST' &&
          new URL(request.url()).pathname === '/SASjsApi/code/execute'
        )
          executes.push(request.postDataJSON())
      })
      await page.goto(
        `${origin}/studio?filePath=${encodeURIComponent(defaultPath)}`
      )
      await page
        .getByRole('switch', { name: 'Retain session' })
        .waitFor({ timeout: 30000 })
      await page.getByRole('switch', { name: 'Retain session' }).check()
      await run("console.log('OFF_PID=' + process.pid)")
      const third = await pidFromLog('OFF_PID=')
      await tab('Code').click()
      await page.getByRole('switch', { name: 'Retain session' }).uncheck()
      await until(
        async () => !(await proc(third)),
        'retain off reaps third REPL'
      )
      const count = ws.length
      const oneShotCode = `fs.writeFileSync(${JSON.stringify(path.join(scratch, 'one-shot-ran'))}, 'executed'); console.log('ONE_SHOT_REAL_JS')`
      await run(oneShotCode)
      await logHas('ONE_SHOT_REAL_JS')
      assert.equal(
        await readFile(path.join(scratch, 'one-shot-ran'), 'utf8'),
        'executed'
      )
      assert.equal(executes.length, 1)
      assert.equal(executes[0].runTime, 'js')
      assert.equal(
        executes[0].code,
        `const _PROGRAM = '${defaultPath}';\n${oneShotCode}`
      )
      assert.equal(ws.length, count, 'one-shot did not open a retained socket')
      console.log(
        `Verified real JS REPL PIDs ${first}, ${second}, ${third}; live log, retained alpha, all reaped, and JS one-shot`
      )
    } catch (error) {
      throw new Error(`${error.stack || error}\n--- server output ---\n${logs}`)
    } finally {
      await browser?.close().catch(() => {})
      if (server && !closed) {
        server.kill('SIGTERM')
        await until(() => closed, 'server shutdown', 8000).catch(() => {
          server.kill('SIGKILL')
        })
        await until(() => closed, 'server killed', 3000).catch(() => {})
      }
      // PID start times prevent signalling a recycled PID if a failing server
      // reparented its child before this cleanup runs.
      for (const [pid, started] of pids) {
        const entry = await proc(pid)
        if (
          entry &&
          entry.started === started &&
          entry.args.includes('--interactive')
        ) {
          try {
            process.kill(-pid, 'SIGKILL')
          } catch {}
          await until(
            async () => {
              const current = await proc(pid)
              return (
                !current || current.started !== started || current.state === 'Z'
              )
            },
            `fallback cleanup of REPL ${pid}`,
            3000
          )
        }
      }
      await rm(scratch, { recursive: true, force: true })
    }
  }
)
