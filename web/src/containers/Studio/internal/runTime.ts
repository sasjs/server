import { extensionOf } from '../../../utils/files'

/** A named file can run only in its own supported runtime; only an untitled buffer defaults. */
export const runTimeForPath = (
  filePath: string,
  runTimes: string[]
): string => {
  if (!filePath) return runTimes[0] || ''
  const extension = extensionOf(filePath)
  return runTimes.includes(extension) ? extension : ''
}

/** Select a matching runtime, leaving the current selection alone for other files. */
export const applyRunTimeSelection = (
  setSelectedRunTime: (runTime: string) => void,
  filePath: string,
  runTimes: string[]
): void => {
  const runTime = runTimeForPath(filePath, runTimes)
  if (runTime) setSelectedRunTime(runTime)
}
