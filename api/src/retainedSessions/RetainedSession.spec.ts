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

function socket() {
  const frames: any[] = []
  return {
    OPEN: 1,
    readyState: 1,
    bufferedAmount: 0,
    send: jest.fn((data: string) => frames.push(JSON.parse(data))),
    close: jest.fn(),
    frames
  } as any
}

async function expectTerminated(pid: number) {
  // Group SIGKILL is asynchronous: the supervisor can be reaped while a
  // descendant is still scheduled to process its pending fatal signal.
  // A zombie is dead even if its new parent has not yet reaped it.
  const deadline = Date.now() + 3000
  let stat = ''
  while (true) {
    stat = await fs.readFile(`/proc/${pid}/stat`, 'utf8').catch((error) => {
      if (error.code === 'ENOENT' || error.code === 'ESRCH') return ''
      throw error
    })
    if (!stat || /\) Z /.test(stat)) return
    if (Date.now() >= deadline)
      throw new Error(`Descendant ${pid} still alive after SIGKILL: ${stat}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

let previousSas: string | undefined
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'retained-test-'))
  previousSas = process.sasLoc
  await fs.writeFile(path.join(root, 'sysinit.sas'), '/* compiled */')
})
afterEach(async () => {
  process.sasLoc = previousSas
  await fs.rm(root, { recursive: true, force: true })
})

describe('retained session lifecycle', () => {
  it('queues early submissions and delivers final webout before ended', async () => {
    const executable = path.join(root, 'sas')
    await fs.writeFile(
      executable,
      `#!${process.execPath}\nconst fs=require('fs');\nconst args=process.argv; const work=args[args.indexOf('-work')+1];\nprocess.stdin.once('data', b=>{ process.stdout.write(b); fs.appendFileSync(work+'/webout.txt','final-✓'); process.exit(0); });\n`,
      { mode: 0o755 }
    )
    process.sasLoc = executable
    const session = new RetainedSession()
    const ws = socket()
    let done!: () => void
    const ended = new Promise<void>((r) => {
      done = r
    })
    const starting = session.start(ticket, ws, done)
    session.run('hello')
    await starting
    await Promise.race([
      ended,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error('not ended')), 2500)
      )
    ]).finally(() => session.finish('closed'))
    expect(
      ws.frames
        .filter((f: any) => f.type === 'print')
        .map((f: any) => f.text)
        .join('')
    ).toBe('hello\n')
    expect(
      ws.frames
        .filter((f: any) => f.type === 'out')
        .map((f: any) => f.text)
        .join('')
    ).toBe('final-✓')
    expect(ws.frames[ws.frames.length - 1]).toMatchObject({
      type: 'ended',
      reason: 'exited'
    })
  })

  it('keeps the process alive after ERROR and ABORT text and accepts later stdin', async () => {
    const executable = path.join(root, 'sas')
    await fs.writeFile(
      executable,
      `#!${process.execPath}\nprocess.stderr.write('ERROR ABORT'); process.stdin.on('data', b => process.stdout.write(b));\n`,
      { mode: 0o755 }
    )
    process.sasLoc = executable
    const ws = socket()
    const session = new RetainedSession()
    await session.start(ticket, ws)
    try {
      const waitFor = async (type: string, text: string) => {
        const deadline = Date.now() + 3000
        while (
          !ws.frames.some((f: any) => f.type === type && f.text.includes(text))
        ) {
          if (Date.now() > deadline) throw new Error('output missing')
          await new Promise((r) => setTimeout(r, 10))
        }
      }
      await waitFor('log', 'ERROR ABORT')
      session.run('continued')
      await waitFor('print', 'continued\n')
      expect(session.reason).toBeUndefined()
    } finally {
      await session.finish('closed')
    }
  })

  it('handles a missing executable and reports a failed exit without rejecting startup', async () => {
    process.sasLoc = path.join(root, 'missing-sas')
    const session = new RetainedSession()
    const ws = socket()
    let done!: () => void
    const ended = new Promise<void>((r) => {
      done = r
    })
    await expect(session.start(ticket, ws, done)).resolves.toBeUndefined()
    await ended
    expect(ws.frames).toContainEqual({
      type: 'ended',
      reason: 'exited',
      exitCode: 1
    })
  })

  it('terminates when an outgoing socket cannot keep up', async () => {
    const executable = path.join(root, 'sas')
    await fs.writeFile(
      executable,
      `#!${process.execPath}\nprocess.stdout.write('output'); setInterval(()=>{},1000);\n`,
      { mode: 0o755 }
    )
    process.sasLoc = executable
    const ws = socket()
    ws.bufferedAmount = 1024 * 1024 + 1
    const session = new RetainedSession()
    let done!: () => void
    const ended = new Promise<void>((r) => {
      done = r
    })
    await session.start(ticket, ws, done)
    await ended
    expect(session.reason).toBe('closed')
  })

  it('streams split UTF-8 webout exactly once including the final append', async () => {
    const executable = path.join(root, 'sas')
    await fs.writeFile(
      executable,
      `#!${process.execPath}\nconst fs=require('fs'), a=process.argv, p=a[a.indexOf('-work')+1]+'/webout.txt'; const b=Buffer.from('α✓Z'); fs.appendFileSync(p,b.subarray(0,1)); setTimeout(()=>fs.appendFileSync(p,b.subarray(1,3)),250); setTimeout(()=>{fs.appendFileSync(p,b.subarray(3)); process.exit(0)},550);\n`,
      { mode: 0o755 }
    )
    process.sasLoc = executable
    const ws = socket()
    const session = new RetainedSession()
    let done!: () => void
    const ended = new Promise<void>((r) => {
      done = r
    })
    await session.start(ticket, ws, done)
    try {
      await ended
      expect(
        ws.frames
          .filter((f: any) => f.type === 'out')
          .map((f: any) => f.text)
          .join('')
      ).toBe('α✓Z')
      expect(ws.frames[ws.frames.length - 1].type).toBe('ended')
    } finally {
      await session.finish('closed')
    }
  })

  it('bounds queued input and ends rather than buffering without limit', async () => {
    const session = new RetainedSession()
    let release!: () => void
    const gate = new Promise<void>((r) => {
      release = r
    })
    ;(session as any).autoexec = async () => {
      await gate
      return ''
    }
    const ws = socket()
    const started = session.start(ticket, ws)
    session.run('x'.repeat(1024 * 1024 + 1))
    release()
    await started
    await session.finish('closed')
    expect(session.reason).toBe('closed')
    expect((await fs.readdir(root)).sort()).toEqual(['sysinit.sas'])
  })

  it('waits for an ignoring child to be killed before deleting its folder', async () => {
    const executable = path.join(root, 'sas')
    await fs.writeFile(
      executable,
      `#!${process.execPath}\nprocess.on('SIGTERM',()=>{}); process.stdout.write('ready'); setInterval(()=>{},1000);\n`,
      { mode: 0o755 }
    )
    process.sasLoc = executable
    const ws = socket()
    const session = new RetainedSession()
    await session.start(ticket, ws)
    const folder = (session as any).folder
    const pid = (session as any).child.pid
    try {
      const deadline = Date.now() + 3000
      while (!ws.frames.some((f: any) => f.text === 'ready')) {
        if (Date.now() > deadline) throw new Error('child not ready')
        await new Promise((r) => setTimeout(r, 10))
      }
      let complete = false
      const stopped = session.finish('shutdown').then(() => {
        complete = true
      })
      await new Promise((r) => setTimeout(r, 150))
      expect(complete).toBe(false)
      expect((await fs.stat(folder)).isDirectory()).toBe(true)
      process.kill(pid, 0)
      await stopped
      expect(() => process.kill(pid, 0)).toThrow()
      await expect(fs.stat(folder)).rejects.toMatchObject({ code: 'ENOENT' })
    } finally {
      await session.finish('shutdown')
    }
  }, 10000)

  it('escalates against a SIGTERM-ignoring descendant after its leader exits', async () => {
    const executable = path.join(root, 'sas')
    const marker = path.join(root, 'descendant.pid')
    await fs.writeFile(
      executable,
      `#!${process.execPath}\nconst {spawn}=require('child_process'); const fs=require('fs'); const c=spawn(process.execPath,['-e', ${JSON.stringify(`process.on('SIGTERM',()=>{}); require('fs').writeFileSync(${JSON.stringify(marker)},String(process.pid)); setInterval(()=>{},1000)`)}],{stdio:'ignore'}); process.stdout.write('spawned'); setInterval(()=>{},1000);\n`,
      { mode: 0o755 }
    )
    process.sasLoc = executable
    const session = new RetainedSession()
    const ws = socket()
    let descendant = 0
    await session.start(ticket, ws)
    try {
      const deadline = Date.now() + 3000
      while (!descendant) {
        try {
          descendant = Number(await fs.readFile(marker, 'utf8'))
        } catch {}
        if (Date.now() > deadline) throw new Error('descendant not ready')
        await new Promise((r) => setTimeout(r, 10))
      }
      await session.finish('shutdown')
      // Linux may retain an orphan zombie until init reaps it; it cannot run.
      await expectTerminated(descendant)
    } finally {
      if (descendant)
        try {
          process.kill(descendant, 'SIGKILL')
        } catch {}
      await session.finish('shutdown').catch(() => {})
    }
  }, 12000)

  it('escalates after a leader exits normally while a descendant ignores SIGTERM', async () => {
    const executable = path.join(root, 'sas')
    const marker = path.join(root, 'descendant.pid')
    await fs.writeFile(
      executable,
      `#!${process.execPath}\nconst {spawn}=require('child_process'); spawn(process.execPath,['-e', ${JSON.stringify(`process.on('SIGTERM',()=>{}); require('fs').writeFileSync(${JSON.stringify(marker)},String(process.pid)); setInterval(()=>{},1000)`)}],{stdio:'ignore'}); process.stdin.once('data',()=>process.exit(0));\n`,
      { mode: 0o755 }
    )
    process.sasLoc = executable
    const session = new RetainedSession()
    let resolveEnd!: () => void
    const ended = new Promise<void>((r) => {
      resolveEnd = r
    })
    let descendant = 0
    await session.start(ticket, socket(), resolveEnd)
    try {
      const deadline = Date.now() + 3000
      while (!descendant) {
        try {
          descendant = Number(await fs.readFile(marker, 'utf8'))
        } catch {}
        if (Date.now() > deadline) throw new Error('descendant not ready')
        await new Promise((r) => setTimeout(r, 10))
      }
      session.run('exit')
      await ended
      await expect(session.finish('exited')).resolves.toBeUndefined()
      await expectTerminated(descendant)
    } finally {
      if (descendant)
        try {
          process.kill(descendant, 'SIGKILL')
        } catch {}
      await session.finish('shutdown').catch(() => {})
    }
  }, 12000)

  it('retries a transient removal error and removes the credential folder', async () => {
    const session = new RetainedSession()
    let release!: () => void
    let entered!: () => void
    const gate = new Promise<void>((r) => {
      release = r
    })
    const waiting = new Promise<void>((r) => {
      entered = r
    })
    ;(session as any).autoexec = async () => {
      entered()
      await gate
      return ''
    }
    const started = session.start(
      {
        ...ticket,
        preProgramVariables: {
          ...ticket.preProgramVariables,
          httpHeaders: ['Authorization: secret']
        }
      },
      socket()
    )
    await waiting
    const folder = (session as any).folder
    expect(await fs.readFile(path.join(folder, 'reqHeaders.txt'), 'utf8')).toBe(
      'Authorization: secret'
    )
    const rm = fs.rm.bind(fs)
    let attempts = 0
    const spy = jest
      .spyOn(fs, 'rm')
      .mockImplementation(async (target, options) => {
        if (target === folder && ++attempts === 1)
          throw Object.assign(new Error('busy'), { code: 'EBUSY' })
        return rm(target, options)
      })
    try {
      const stopped = session.finish('shutdown')
      expect(session.finish('closed')).toBe(stopped)
      release()
      await started
      await stopped
      expect(attempts).toBe(2)
      await expect(fs.stat(folder)).rejects.toMatchObject({ code: 'ENOENT' })
    } finally {
      spy.mockRestore()
      release()
    }
  })

  it('reports persistent credential-folder removal failure and retries transient failures', async () => {
    process.sasLoc = path.join(root, 'missing-sas')
    const session = new RetainedSession()
    let finish!: Promise<void>
    const done = new Promise<void>((resolve) => {
      void session.start(
        {
          ...ticket,
          preProgramVariables: {
            ...ticket.preProgramVariables,
            httpHeaders: ['Authorization: secret']
          }
        },
        socket(),
        () => {
          finish = session.finish('closed')
          resolve()
        }
      )
    })
    const rm = fs.rm.bind(fs)
    const spy = jest
      .spyOn(fs, 'rm')
      .mockImplementation(async (target, options) => {
        if (String(target).includes('retained-')) {
          throw Object.assign(new Error('denied'), { code: 'EACCES' })
        }
        return rm(target, options)
      })
    try {
      await done
      await expect(finish).rejects.toThrow('retained session folder')
      expect(spy.mock.calls.length).toBeGreaterThan(1)
      const folder = (session as any).folder
      expect(
        await fs.readFile(path.join(folder, 'reqHeaders.txt'), 'utf8')
      ).toBe('Authorization: secret')
    } finally {
      spy.mockRestore()
    }
  })

  it('stages escaped normal execution context and dummy headers', async () => {
    const executable = path.join(root, 'sas')
    await fs.writeFile(
      executable,
      `#!${process.execPath}\nprocess.stdin.resume()\n`,
      { mode: 0o755 }
    )
    process.sasLoc = executable
    const v = {
      username: `x);%put HACK;`,
      userId: `i'(&`,
      displayName: `A');%put HACK;&%`,
      serverUrl: 'https://external',
      localServerUrl: 'http://127.0.0.1:1234',
      requestPath: '/path;param',
      httpHeaders: ['Authorization: dummy-test-value']
    }
    const session = new RetainedSession()
    await session.start({ ...ticket, preProgramVariables: v }, socket())
    const folder = (session as any).folder
    try {
      const autoexec = await fs.readFile(
        path.join(folder, 'autoexec.sas'),
        'utf8'
      )
      expect(autoexec).toContain(
        '%let _sasjs_username=%nrstr(x%) %%put HACK );'
      )
      expect(autoexec).toContain(
        "%let _sasjs_displayname=%nrstr(A%'%\) %%put HACK &%%);"
      )
      expect(autoexec).toContain(
        '%let _sasjs_apiserverurl=%nrstr(http://127.0.0.1:1234);'
      )
      expect(autoexec).toContain('%let _URL=%nrstr(/path;param);')
      expect(autoexec).toContain('%let _sasjs_webout_headers=')
      expect(autoexec).toContain('%let sasjs_stpsrv_header_loc=')
      expect(autoexec).toContain('%macro _sasjs_server_init()')
      expect(autoexec).toContain('/* compiled */')
      expect(
        await fs.readFile(path.join(folder, 'reqHeaders.txt'), 'utf8')
      ).toBe('Authorization: dummy-test-value')
      expect((await fs.stat(folder)).mode & 0o077).toBe(0)
      expect(
        (await fs.stat(path.join(folder, 'reqHeaders.txt'))).mode & 0o077
      ).toBe(0)
      expect(
        await fs.readFile(path.join(folder, 'weboutHeaders.txt'), 'utf8')
      ).toBe('')
    } finally {
      await session.finish('closed')
    }
  })

  it('fails closed when compiled system init is absent', async () => {
    await fs.unlink(path.join(root, 'sysinit.sas'))
    process.sasLoc = process.execPath
    const session = new RetainedSession()
    const ws = socket()
    let done!: () => void
    const ended = new Promise<void>((r) => {
      done = r
    })
    await session.start(ticket, ws, done)
    await ended
    expect(ws.frames).toContainEqual({
      type: 'ended',
      reason: 'exited',
      exitCode: 1
    })
    expect(await fs.readdir(root)).toEqual([])
  })

  it('does not spawn after stop while startup is awaiting autoexec', async () => {
    let release!: () => void
    let entered!: () => void
    const gate = new Promise<void>((r) => {
      release = r
    })
    const waiting = new Promise<void>((r) => {
      entered = r
    })
    const marker = path.join(root, 'spawned')
    const executable = path.join(root, 'sas')
    await fs.writeFile(executable, `#!/bin/sh\ntouch '${marker}'\n`, {
      mode: 0o755
    })
    process.sasLoc = executable
    const session = new RetainedSession()
    ;(session as any).autoexec = async () => {
      entered()
      await gate
      return ''
    }
    const ws = socket()
    const start = session.start(ticket, ws)
    await waiting
    const stopped = session.finish('closed')
    release()
    await Promise.all([start, stopped])
    await new Promise((r) => setTimeout(r, 100))
    await expect(fs.stat(marker)).rejects.toMatchObject({ code: 'ENOENT' })
    expect((await fs.readdir(root)).sort()).toEqual(['sas', 'sysinit.sas'])
  })
})
