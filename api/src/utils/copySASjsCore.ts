import fs from 'fs'
import path from 'path'
import { asyncForEach } from '@sasjs/utils'
import {
  getFilesFolder,
  getMacrosFolder,
  sasJSCoreMacros,
  sasJSCoreMacrosInfo
} from './file'

const weboutMacro = `%macro webout(action,ds,dslabel=,fmt=,missing=NULL,showmeta=NO,maxobs=MAX);
  %ms_webout(&action,ds=&ds,dslabel=&dslabel,fmt=&fmt
    ,missing=&missing
    ,showmeta=&showmeta
    ,maxobs=&maxobs
  )  
%mend;`

/** Copy bundled macros without changing their bytes. */
export const copyMacrosByteForByte = async (
  source: string,
  destination: string,
  macroNames: string[]
) => {
  await asyncForEach(macroNames.filter(Boolean), async (macroName) => {
    await fs.promises.copyFile(
      path.join(source, macroName),
      path.join(destination, macroName)
    )
  })
}

/** Seed the physical Drive folder on each start. Unrelated files are left alone. */
export const copySASjsCore = async () => {
  const names = (await fs.promises.readFile(sasJSCoreMacrosInfo, 'utf8'))
    .split(/\r?\n/)
    .filter(Boolean)
  if (
    names.some(
      (name) =>
        path.basename(name) !== name ||
        name === '.' ||
        name === '..' ||
        name.includes('\\')
    )
  )
    throw new Error('Invalid bundled macro name')

  // DRIVE_LOCATION itself may be a symlink. Refuse links below that root;
  // these path checks are not atomic against concurrent directory swaps.
  const files = getFilesFolder()
  if (!(await fs.promises.lstat(files)).isDirectory())
    throw new Error('Drive files is not a directory')
  const target = getMacrosFolder()
  try {
    await fs.promises.mkdir(target)
  } catch (error: any) {
    if (error.code !== 'EEXIST') throw error
  }
  if (!(await fs.promises.lstat(target)).isDirectory())
    throw new Error('SASAUTOS destination is not a directory')

  // Rename replaces a pre-existing file or link, never writes through it.
  const staging = await fs.promises.mkdtemp(
    path.join(target, '.sasautos-stage-')
  )
  try {
    await copyMacrosByteForByte(sasJSCoreMacros, staging, names)
    await fs.promises.writeFile(path.join(staging, 'webout.sas'), weboutMacro)
    for (const name of Array.from(new Set([...names, 'webout.sas'])))
      await fs.promises.rename(
        path.join(staging, name),
        path.join(target, name)
      )
  } finally {
    await fs.promises.rm(staging, { recursive: true, force: true })
  }
  process.logger.info('Macros Drive Path:', target)
}
