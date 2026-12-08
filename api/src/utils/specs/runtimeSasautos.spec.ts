import fs from 'fs'
import os from 'os'
import path from 'path'
import { getMacrosFolder } from '../file'
import { copySASjsCore } from '../copySASjsCore'
import { instantiateLogger } from '../instantiateLogger'

let mockBundle: string
jest.mock('../file', () => {
  const actual = jest.requireActual('../file')
  Object.defineProperties(actual, {
    sasJSCoreMacros: { get: () => mockBundle },
    sasJSCoreMacrosInfo: { get: () => path.join(mockBundle, '.macrolist') }
  })
  return actual
})

describe('runtime SASAUTOS seeding', () => {
  let root: string
  let drive: string
  let oldDrive: string
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'sasautos-runtime-'))
    drive = path.join(root, 'drive')
    mockBundle = path.join(root, 'bundle')
    fs.mkdirSync(path.join(drive, 'files'), { recursive: true })
    fs.mkdirSync(mockBundle)
    fs.writeFileSync(
      path.join(mockBundle, '.macrolist'),
      'ms_webout.sas\nbytes.sas\n'
    )
    fs.writeFileSync(path.join(mockBundle, 'ms_webout.sas'), 'bundled one')
    fs.writeFileSync(
      path.join(mockBundle, 'bytes.sas'),
      Buffer.from([0xff, 0, 0xfe])
    )
    oldDrive = process.driveLoc
    process.driveLoc = drive
    instantiateLogger()
  })
  afterEach(() => {
    process.driveLoc = oldDrive
    fs.rmSync(root, { recursive: true, force: true })
  })

  it('refreshes bundled bytes on restart and preserves custom and legacy files', async () => {
    const legacy = path.join(drive, 'sas', 'sasautos')
    const packages = path.join(drive, 'sas', 'sas_packages')
    fs.mkdirSync(legacy, { recursive: true })
    fs.mkdirSync(packages)
    fs.writeFileSync(path.join(legacy, 'custom.sas'), 'legacy')
    fs.writeFileSync(path.join(packages, 'package.sas'), 'package')
    await copySASjsCore()
    expect(getMacrosFolder()).toBe(path.join(drive, 'files', 'sasautos'))
    expect(fs.readFileSync(path.join(getMacrosFolder(), 'bytes.sas'))).toEqual(
      Buffer.from([0xff, 0, 0xfe])
    )
    fs.writeFileSync(path.join(getMacrosFolder(), 'ms_webout.sas'), 'user edit')
    fs.writeFileSync(
      path.join(getMacrosFolder(), 'webout.sas'),
      'user webout edit'
    )
    fs.writeFileSync(path.join(getMacrosFolder(), 'custom.sas'), 'custom')
    fs.writeFileSync(path.join(mockBundle, 'ms_webout.sas'), 'bundled two')
    await copySASjsCore()
    expect(
      fs.readFileSync(path.join(getMacrosFolder(), 'ms_webout.sas'), 'utf8')
    ).toBe('bundled two')
    expect(
      fs.readFileSync(path.join(getMacrosFolder(), 'custom.sas'), 'utf8')
    ).toBe('custom')
    expect(
      fs.readFileSync(path.join(getMacrosFolder(), 'webout.sas'), 'utf8')
    ).toContain('%macro webout')
    expect(fs.readFileSync(path.join(legacy, 'custom.sas'), 'utf8')).toBe(
      'legacy'
    )
    expect(fs.readFileSync(path.join(packages, 'package.sas'), 'utf8')).toBe(
      'package'
    )
  })

  it('supports a symlinked configured Drive root', async () => {
    const linkedDrive = path.join(root, 'linked-drive')
    fs.symlinkSync(
      drive,
      linkedDrive,
      process.platform === 'win32' ? 'junction' : 'dir'
    )
    process.driveLoc = linkedDrive
    await copySASjsCore()
    expect(
      fs.readFileSync(
        path.join(drive, 'files', 'sasautos', 'ms_webout.sas'),
        'utf8'
      )
    ).toBe('bundled one')
  })

  it('rejects a static linked files directory or linked SASAUTOS directory', async () => {
    const outside = path.join(root, 'outside')
    fs.mkdirSync(outside)
    const files = path.join(drive, 'files')
    fs.rmdirSync(files)
    fs.symlinkSync(
      outside,
      files,
      process.platform === 'win32' ? 'junction' : 'dir'
    )
    await expect(copySASjsCore()).rejects.toThrow()
    expect(fs.readdirSync(outside)).toEqual([])
    const secondDrive = path.join(root, 'second-drive')
    const secondFiles = path.join(secondDrive, 'files')
    fs.mkdirSync(secondFiles, { recursive: true })
    process.driveLoc = secondDrive
    fs.symlinkSync(
      outside,
      path.join(secondFiles, 'sasautos'),
      process.platform === 'win32' ? 'junction' : 'dir'
    )
    await expect(copySASjsCore()).rejects.toThrow()
    expect(fs.readdirSync(outside)).toEqual([])
  })

  it('replaces a hardlinked managed file without changing its other link', async () => {
    await copySASjsCore()
    const victim = path.join(root, 'private')
    const macro = path.join(getMacrosFolder(), 'ms_webout.sas')
    fs.writeFileSync(victim, 'private')
    fs.unlinkSync(macro)
    fs.linkSync(victim, macro)
    await copySASjsCore()
    expect(fs.readFileSync(victim, 'utf8')).toBe('private')
    expect(fs.readFileSync(macro, 'utf8')).toBe('bundled one')
  })

  it('replaces a symlinked managed file without changing its target', async () => {
    await copySASjsCore()
    const victim = path.join(root, 'private')
    const macro = path.join(getMacrosFolder(), 'ms_webout.sas')
    fs.writeFileSync(victim, 'private')
    fs.unlinkSync(macro)
    try {
      fs.symlinkSync(victim, macro, 'file')
    } catch (error: any) {
      if (process.platform === 'win32' && error.code === 'EPERM') return
      throw error
    }
    await copySASjsCore()
    expect(fs.readFileSync(victim, 'utf8')).toBe('private')
    expect(fs.lstatSync(macro).isFile()).toBe(true)
  })

  it('rejects an invalid inventory name before writing', async () => {
    fs.writeFileSync(path.join(mockBundle, '.macrolist'), '../private\n')
    await expect(copySASjsCore()).rejects.toThrow('Invalid bundled macro name')
    expect(fs.readdirSync(path.join(drive, 'files'))).toEqual([])
  })
})
