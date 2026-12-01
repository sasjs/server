import { ModeType } from '../../../utils'
import {
  isViyaDebugKeywords,
  viyaDebugWantsLog,
  viyaJobDebugValue,
  viyaWebDebugRefused
} from '../viyaDebug'

describe('Viya _DEBUG values', () => {
  it.each([
    'log',
    'LOG',
    'log,results',
    'fields , log , time , trace',
    ' Log '
  ])('reads %j as a keyword list', (value) => {
    expect(isViyaDebugKeywords(value)).toBe(true)
  })

  it.each([
    '',
    ' ',
    '131',
    'log,',
    ',log',
    'log,,time',
    '12abc',
    'log;x',
    'log 131',
    'log\n,time',
    'log\r\n',
    'log,131',
    131,
    null,
    undefined,
    ['log']
  ])('does not read %j as a keyword list', (value) => {
    expect(isViyaDebugKeywords(value)).toBe(false)
  })

  it.each(['log', 'LOG', 'log,results', 'fields, Log ,time'])(
    'finds the log keyword in %j',
    (value) => {
      expect(viyaDebugWantsLog(value)).toBe(true)
    }
  )

  // `catalog` and `logs` are other words, and a number is not a keyword list:
  // the numeric levels keep the rules they already had
  it.each(['fields,time', 'results', 'catalog', 'logs', '131', '128', 131, ''])(
    'finds no log keyword in %j',
    (value) => {
      expect(viyaDebugWantsLog(value)).toBe(false)
    }
  )

  describe('what a job receives', () => {
    it('keeps a keyword list exactly as it was sent', () => {
      expect(viyaJobDebugValue('log,results')).toBe('log,results')
      expect(viyaJobDebugValue(' Fields , LOG ')).toBe(' Fields , LOG ')
    })

    it('reads a level as a number, and nothing as 0', () => {
      expect(viyaJobDebugValue('131')).toBe(131)
      expect(viyaJobDebugValue(131)).toBe(131)
      expect(viyaJobDebugValue('0')).toBe(0)
      expect(viyaJobDebugValue(undefined)).toBe(0)
      expect(viyaJobDebugValue(null)).toBe(0)
      expect(viyaJobDebugValue('')).toBe(0)
    })

    it.each(['log;x', 'log,', '12abc', Number.NaN, {}, ['log'], true])(
      'has no value for %j',
      (value) => {
        expect(viyaJobDebugValue(value)).toBeUndefined()
      }
    )
  })

  describe('the web tier', () => {
    const saved = process.env.MODE
    afterEach(() => {
      if (saved === undefined) delete process.env.MODE
      else process.env.MODE = saved
    })

    it('runs the levels and keyword lists it can answer on a desktop', () => {
      process.env.MODE = ModeType.Desktop
      for (const value of ['', '0', '131', 'log', 'log,results', 'fields,time'])
        expect(viyaWebDebugRefused(value)).toBe(false)
    })

    it('refuses every other level and anything that is not a list', () => {
      process.env.MODE = ModeType.Desktop
      for (const value of ['128', '2048', '132', 'log;x', 'log,', null, 131])
        expect(viyaWebDebugRefused(value)).toBe(true)
    })

    it('refuses the log outside a desktop, by level or by keyword', () => {
      process.env.MODE = ModeType.Server
      for (const value of ['131', 'log', 'LOG,results'])
        expect(viyaWebDebugRefused(value)).toBe(true)
      for (const value of ['', '0', 'fields,time'])
        expect(viyaWebDebugRefused(value)).toBe(false)
    })
  })
})
