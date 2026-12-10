import { promises as fs } from 'fs'
import os from 'os'
import path from 'path'
import { RetainedSession } from './RetainedSession'

let root: string
jest.mock('../utils', () => ({
  getSessionsFolder: () => root,
  getMacrosFolder: () => root,
  getPackagesFolder: () => root,
  get sysInitCompiledPath() {
    return path.join(root, 'sysinit.sas')
  }
}))

const ticket = {
  user: { username: 'user', userId: 'id' },
  preProgramVariables: { displayName: 'User', serverUrl: 'http://localhost' },
  userAutoExec: '',
  expiresAt: 0
} as any

const waitFor = async (predicate: () => boolean, label: string) => {
  const deadline = Date.now() + 4000
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`Timed out: ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

let previousSas: string | undefined
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'retained-webout-'))
  previousSas = process.sasLoc
  await fs.writeFile(path.join(root, 'sysinit.sas'), '/* stand-in fixture */')
})
afterEach(async () => {
  process.sasLoc = previousSas
  await fs.rm(root, { recursive: true, force: true })
})

// This executable is a Node process which deliberately rewrites the file;
// it makes no claim about how a licensed SAS engine opens its fileref.
it('streams a same-inode truncation and the final append exactly once', async () => {
  const executable = path.join(root, 'stand-in')
  await fs.writeFile(
    executable,
    `#!${process.execPath}\nconst fs=require('fs'), readline=require('readline'), a=process.argv, p=a[a.indexOf('-work')+1]+'/webout.txt';\nfs.appendFileSync(p,'FIRST-OUTPUT');\nreadline.createInterface({input:process.stdin}).on('line', line=>{ if(line==='truncate') {fs.writeFileSync(p,'NEW'); process.stdout.write('truncated\\n')} if(line==='exit') {fs.appendFileSync(p,'_TAIL'); process.exit(0)} });\n`,
    { mode: 0o755 }
  )
  process.sasLoc = executable
  const frames: any[] = []
  const ws: any = {
    OPEN: 1,
    readyState: 1,
    bufferedAmount: 0,
    send: (data: string) => frames.push(JSON.parse(data)),
    close: () => {}
  }
  const text = (type: string) =>
    frames
      .filter((frame) => frame.type === type)
      .map((frame) => frame.text)
      .join('')
  const session = new RetainedSession()
  let done!: () => void
  const ended = new Promise<void>((resolve) => {
    done = resolve
  })
  await session.start(ticket, ws, done)
  try {
    await waitFor(() => text('out') === 'FIRST-OUTPUT', 'first output')
    const file = path.join((session as any).folder, 'webout.txt')
    const inode = (await fs.stat(file)).ino
    session.run('truncate')
    await waitFor(() => text('print').includes('truncated'), 'truncate command')
    expect((await fs.stat(file)).ino).toBe(inode)
    expect(await fs.readFile(file, 'utf8')).toBe('NEW')
    await waitFor(() => text('out') === 'FIRST-OUTPUTNEW', 'truncated output')
    session.run('exit')
    await ended
    expect(text('out')).toBe('FIRST-OUTPUTNEW_TAIL')
    expect(frames[frames.length - 1]).toMatchObject({
      type: 'ended',
      reason: 'exited',
      exitCode: 0
    })
  } finally {
    await session.finish('closed')
  }
}, 10000)

// Commands are test-only; the product submits input directly to the child.
const controlledStandIn = async () => {
  const executable = path.join(root, 'stand-in')
  await fs.writeFile(
    executable,
    `#!${process.execPath}\nconst fs=require('fs'), readline=require('readline'), a=process.argv, p=a[a.indexOf('-work')+1]+'/webout.txt';\nreadline.createInterface({input:process.stdin}).on('line', line=>{const m=JSON.parse(line), bytes=Buffer.from(m.bytes||'', 'base64'); if(m.op==='append') fs.appendFileSync(p,bytes); if(m.op==='truncate') fs.writeFileSync(p,bytes); if(m.op==='replace'||m.op==='replaceExit') {fs.writeFileSync(p+'.new',bytes);fs.renameSync(p+'.new',p);if(m.op==='replaceExit') process.exit(0)} if(m.op==='exit') {fs.appendFileSync(p,bytes);process.exit(0)} process.stdout.write(m.op+'\\n')});\n`,
    { mode: 0o755 }
  )
  process.sasLoc = executable
  const frames: any[] = []
  const ws: any = {
    OPEN: 1,
    readyState: 1,
    bufferedAmount: 0,
    send: (data: string) => frames.push(JSON.parse(data)),
    close: () => {}
  }
  const session = new RetainedSession()
  let done!: () => void
  const ended = new Promise<void>((resolve) => {
    done = resolve
  })
  await session.start(ticket, ws, done)
  const file = path.join((session as any).folder, 'webout.txt')
  const text = (type: string) =>
    frames
      .filter((frame) => frame.type === type)
      .map((frame) => frame.text)
      .join('')
  const command = (op: string, bytes: Buffer | string = '') =>
    session.run(
      JSON.stringify({ op, bytes: Buffer.from(bytes).toString('base64') })
    )
  return { session, frames, ws, file, text, command, ended }
}

it.each(['truncate', 'replace'])(
  'resets an incomplete UTF-8 decoder on %s',
  async (op) => {
    const c = await controlledStandIn()
    try {
      c.command(
        'append',
        Buffer.concat([Buffer.from('BEGIN'), Buffer.from([0xe2])])
      )
      await waitFor(
        () => c.text('out') === 'BEGIN' && (c.session as any).weboutBytes === 6,
        'partial character read'
      )
      const inode = (await fs.stat(c.file)).ino
      // Replacement is deliberately larger than the old offset: size alone is insufficient.
      const next = op === 'replace' ? '✓-replacement' : '✓'
      c.command(op, next)
      await waitFor(() => c.text('print').includes(op), 'write acknowledged')
      expect((await fs.stat(c.file)).ino === inode).toBe(op === 'truncate')
      await waitFor(() => c.text('out') === `BEGIN${next}`, 'new generation')
      c.command('exit', '-final')
      await c.ended
      expect(c.text('out')).toBe(`BEGIN${next}-final`)
      expect(c.frames[c.frames.length - 1]).toMatchObject({
        type: 'ended',
        reason: 'exited',
        exitCode: 0
      })
    } finally {
      await c.session.finish('closed')
    }
  },
  10000
)

it('serializes an in-flight poll and final drain without duplicate output', async () => {
  const c = await controlledStandIn()
  try {
    c.command('append', 'ordinary-')
    await waitFor(() => c.text('out') === 'ordinary-', 'first output')
    c.command('append', 'append-')
    await waitFor(() => c.text('out') === 'ordinary-append-', 'append')
    let release!: () => void
    let entered!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const waiting = new Promise<void>((resolve) => {
      entered = resolve
    })
    const open = fs.open.bind(fs)
    let intercepted = false
    const spy = jest
      .spyOn(fs, 'open')
      .mockImplementation(async (...args: Parameters<typeof fs.open>) => {
        const file = await open(...args)
        if (args[0] === c.file && !intercepted) {
          intercepted = true
          entered()
          await gate
        }
        return file
      })
    try {
      c.command('append', 'poll-')
      await waiting
      c.command('exit', 'final')
      await waitFor(
        () => c.session.reason === 'exited',
        'child exit while poll is gated'
      )
      await waitFor(
        () => (c.session as any).supervisorExited,
        'supervisor exit while poll is gated'
      )
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(c.frames.some((frame) => frame.type === 'ended')).toBe(false)
    } finally {
      release()
      spy.mockRestore()
    }
    await c.ended
    expect(c.text('out')).toBe('ordinary-append-poll-final')
    expect(c.frames[c.frames.length - 1].type).toBe('ended')
  } finally {
    await c.session.finish('closed')
  }
}, 10000)

it('drains a replacement made immediately before child exit', async () => {
  const c = await controlledStandIn()
  try {
    c.command('append', 'old-output')
    await waitFor(() => c.text('out') === 'old-output', 'old output')
    // Replace and exit in one child turn, before another polling interval.
    c.command('replaceExit', 'new-final-output')
    await c.ended
    expect(c.text('out')).toBe('old-outputnew-final-output')
    expect(c.frames[c.frames.length - 1]).toMatchObject({
      type: 'ended',
      reason: 'exited',
      exitCode: 0
    })
  } finally {
    await c.session.finish('closed')
  }
}, 10000)

it('stops reading webout when the socket exceeds its backpressure limit', async () => {
  const c = await controlledStandIn()
  try {
    const send = c.ws.send
    c.ws.send = (data: string) => {
      send(data)
      if (JSON.parse(data).type === 'out') c.ws.bufferedAmount = 1024 * 1024 + 1
    }
    c.command('append', 'x'.repeat(200000))
    await c.ended
    expect(c.session.reason).toBe('closed')
    expect(c.text('out')).toBe('x'.repeat(65536))
    expect(c.frames.filter((frame) => frame.type === 'out')).toHaveLength(1)
    expect(c.frames.some((frame) => frame.type === 'ended')).toBe(false)
  } finally {
    await c.session.finish('closed')
  }
}, 10000)
