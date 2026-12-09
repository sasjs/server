const mockClose = jest.fn()
const mockListen = jest.fn()

jest.mock('../fatalGuards', () => ({}))
jest.mock('../app', () => ({ __esModule: true, default: Promise.resolve({}) }))
jest.mock('../utils/formatEngine', () => ({ warmFormatEngine: jest.fn() }))
jest.mock('../utils', () => ({
  resolveListeners: () => ({ config: {}, errors: [], warnings: [] })
}))
jest.mock('../listen', () => ({ listen: mockListen }))

describe('server shutdown', () => {
  it('waits for every regular controller even if one drain fails', async () => {
    mockClose.mockReset().mockResolvedValue(undefined)
    mockListen.mockResolvedValue({ description: 'test', close: mockClose })
    const handlers: Record<string, () => void> = {}
    const on = jest.spyOn(process, 'on').mockImplementation(((
      event: string,
      fn: () => void
    ) => {
      handlers[event] = fn
      return process
    }) as typeof process.on)
    const exit = jest
      .spyOn(process, 'exit')
      .mockImplementation((() => undefined) as never)
    const originalLogger = process.logger
    const originalController = process.sessionController
    const originalSasController = process.sasSessionController
    let finish!: () => void
    const gate = new Promise<void>((resolve) => (finish = resolve))
    process.logger = {
      info: jest.fn(),
      error: jest.fn(),
      warn: jest.fn()
    } as any
    process.sessionController = {
      drain: jest.fn().mockRejectedValue(new Error('failed'))
    } as any
    process.sasSessionController = { drain: jest.fn(() => gate) } as any
    try {
      jest.isolateModules(() => require('../server'))
      await new Promise((resolve) => setImmediate(resolve))
      handlers.SIGTERM()
      await new Promise((resolve) => setImmediate(resolve))
      expect(exit).not.toHaveBeenCalled()
      finish()
      await new Promise((resolve) => setImmediate(resolve))
      expect(process.logger.error).toHaveBeenCalled()
      expect(exit).toHaveBeenCalledWith(0)
    } finally {
      finish()
      process.logger = originalLogger
      process.sessionController = originalController
      process.sasSessionController = originalSasController
      on.mockRestore()
      exit.mockRestore()
    }
  })

  it('still drains regular sessions if listener shutdown fails', async () => {
    mockClose.mockRejectedValue(new Error('retained failure'))
    mockListen.mockResolvedValue({ description: 'test', close: mockClose })
    const handlers: Record<string, () => void> = {}
    const on = jest.spyOn(process, 'on').mockImplementation(((
      event: string,
      fn: () => void
    ) => {
      handlers[event] = fn
      return process
    }) as typeof process.on)
    const exit = jest
      .spyOn(process, 'exit')
      .mockImplementation((() => undefined) as never)
    const originalLogger = process.logger
    const originalController = process.sessionController
    const originalSasController = process.sasSessionController
    const drain = jest.fn().mockResolvedValue(undefined)
    process.logger = {
      info: jest.fn(),
      error: jest.fn(),
      warn: jest.fn()
    } as any
    process.sessionController = { drain } as any
    process.sasSessionController = undefined as any
    try {
      jest.isolateModules(() => require('../server'))
      await new Promise((resolve) => setImmediate(resolve))
      handlers.SIGTERM()
      await new Promise((resolve) => setImmediate(resolve))
      expect(drain).toHaveBeenCalledTimes(1)
      expect(process.logger.error).toHaveBeenCalled()
      expect(exit).toHaveBeenCalledWith(0)
    } finally {
      process.logger = originalLogger
      process.sessionController = originalController
      process.sasSessionController = originalSasController
      on.mockRestore()
      exit.mockRestore()
    }
  })

  it('waits for listener shutdown then drains sessions created by in-flight requests only once', async () => {
    let finishClose!: () => void
    const closeGate = new Promise<void>((resolve) => (finishClose = resolve))
    let finishSession!: () => void
    const sessionGate = new Promise<void>(
      (resolve) => (finishSession = resolve)
    )
    mockClose.mockReset().mockReturnValue(closeGate)
    mockListen.mockResolvedValue({ description: 'test', close: mockClose })
    const handlers: Record<string, () => void> = {}
    const on = jest.spyOn(process, 'on').mockImplementation(((
      event: string,
      fn: () => void
    ) => {
      handlers[event] = fn
      return process
    }) as typeof process.on)
    const exit = jest
      .spyOn(process, 'exit')
      .mockImplementation((() => undefined) as never)
    const originalLogger = process.logger
    const originalController = process.sessionController
    const originalSasController = process.sasSessionController
    process.logger = {
      info: jest.fn(),
      error: jest.fn(),
      warn: jest.fn()
    } as any
    process.sessionController = undefined as any
    process.sasSessionController = undefined as any
    const drain = jest.fn(() => sessionGate)
    try {
      jest.isolateModules(() => require('../server'))
      await new Promise((resolve) => setImmediate(resolve))
      handlers.SIGTERM()
      handlers.SIGINT()
      expect(mockClose).toHaveBeenCalledTimes(1)
      expect(drain).not.toHaveBeenCalled()
      process.sessionController = { drain } as any
      finishClose()
      await new Promise((resolve) => setImmediate(resolve))
      expect(drain).toHaveBeenCalledTimes(1)
      expect(exit).not.toHaveBeenCalled()
      finishSession()
      await new Promise((resolve) => setImmediate(resolve))
      expect(exit).toHaveBeenCalledWith(0)
    } finally {
      finishClose()
      finishSession()
      process.logger = originalLogger
      process.sessionController = originalController
      process.sasSessionController = originalSasController
      on.mockRestore()
      exit.mockRestore()
    }
  })
})
