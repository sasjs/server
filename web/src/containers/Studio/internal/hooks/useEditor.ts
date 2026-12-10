import axios from 'axios'
import {
  Dispatch,
  SetStateAction,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState
} from 'react'
import { EditorDidMount, monaco } from 'react-monaco-editor'
import { SelectChangeEvent } from '@mui/material'
import { getSelection, programPathInjection } from '../helper'
import { bindSaveShortcut, createSaveKeyHandler } from '../saveShortcut'
import {
  bindChangesShortcut,
  createChangesKeyHandler
} from '../changesShortcut'
import { AppContext, RunTimeType } from '../../../../context/appContext'
import { useRetainedSession } from '../../../../context/retainedSessionContext'
import { applyRunTimeSelection, runTimeForPath } from '../runTime'
import { extensionOf } from '../../../../utils/files'
import { AlertSeverityType } from '../../../../components/snackbar'
import type { SnackbarAction } from '../../../../components/snackbar'
import {
  useModal,
  useSnackbar,
  useStateWithCallback
} from '../../../../utils/hooks'
import {
  asImageBlob,
  countLines,
  isImageFile,
  parseErrorsAndWarnings,
  LogObject,
  parseExecutionResponse
} from '../../../../utils'
import { applyLintMarkers, clearLintModel, lintModel } from '../lint'
import { lintAppliesTo } from '../lintScope'
import { formatSasCode } from '../format'
import type { SasFormatMode } from '../format'
import { displayKindOf } from '../displayMode'
import { formatJson } from '../render/jsonFormat'
import { prettyJson } from '../pretty'
import { guardMousePaste } from '../mousePasteGuard'
import { readSettings } from '../settings'
import {
  formatKindFor,
  rewriteBuffer,
  saveSnapshot,
  undoFormatting
} from '../changes'
import type { Review } from '../changes'

type RevertContext = {
  editor: monaco.editor.IStandaloneCodeEditor | null
  path: string
  generation: number
  baseline: string
  reviewBaseline: string | null
  busy: boolean
  saveEpoch: number
}

type RevertSnapshot = {
  editor: monaco.editor.IStandaloneCodeEditor
  model: monaco.editor.ITextModel
  path: string
  generation: number
  baseline: string
  version: number
  text: string
  saveEpoch: number
}

function captureRevert(context: RevertContext): RevertSnapshot | null {
  const { editor, baseline, reviewBaseline, busy } = context
  const model = editor?.getModel()
  if (!editor || !model || busy || reviewBaseline !== baseline) return null
  return {
    editor,
    model,
    path: context.path,
    generation: context.generation,
    baseline,
    version: model.getVersionId(),
    text: model.getValue(),
    saveEpoch: context.saveEpoch
  }
}

function applyRevert(
  snapshot: RevertSnapshot,
  context: RevertContext
): 'applied' | 'stale' | 'unavailable' {
  const { model, editor } = snapshot
  if (
    context.busy ||
    context.editor !== editor ||
    editor.getModel() !== model ||
    context.path !== snapshot.path ||
    context.generation !== snapshot.generation ||
    context.baseline !== snapshot.baseline ||
    context.reviewBaseline !== snapshot.baseline ||
    context.saveEpoch !== snapshot.saveEpoch ||
    model.getVersionId() !== snapshot.version ||
    model.getValue() !== snapshot.text
  )
    return 'stale'
  editor.pushUndoStop()
  const applied = editor.executeEdits('sasjs-revert-saved', [
    {
      range: model.getFullModelRange(),
      text: snapshot.baseline,
      forceMoveMarkers: true
    }
  ])
  editor.pushUndoStop()
  return applied ? 'applied' : 'unavailable'
}

type UseEditorParams = {
  selectedFilePath: string
  selectedFolderPath?: string
  setSelectedFilePath: (filePath: string, refreshSideBar?: boolean) => void
  setTab: Dispatch<SetStateAction<string>>
}

const useEditor = ({
  selectedFilePath,
  selectedFolderPath,
  setSelectedFilePath,
  setTab
}: UseEditorParams) => {
  const appContext = useContext(AppContext)
  const retained = useRetainedSession()
  const {
    retainOn,
    setRetainOn,
    available,
    runtimes: retainedRuntimes,
    active: sessionActive,
    logText,
    printText,
    weboutText,
    endReason,
    run: retainedRun,
    terminate
  } = retained
  const { Dialog, setOpenModal, setModalTitle, setModalPayload } = useModal()
  const { Snackbar, setOpenSnackbar, setSnackbarMessage, setSnackbarSeverity } =
    useSnackbar()
  const [isLoading, setIsLoading] = useState(false)
  const [prevFileContent, setPrevFileContentState] = useStateWithCallback('')
  const baselineRef = useRef('')
  const setPrevFileContent = useCallback(
    (value: string) => {
      baselineRef.current = value
      setPrevFileContentState(value)
    },
    [setPrevFileContentState]
  )
  const [fileContent, setFileContent] = useState('')
  const setEditorContent = (value: string) => {
    if (!selectedFilePath && value !== fileContent) {
      try {
        localStorage.setItem('fileContent', value)
      } catch {
        // Browser storage is optional; editing and drive saves must still work.
      }
    }
    setFileContent(value)
  }
  const [log, setLog] = useState<LogObject | string>()
  const [webout, setWebout] = useState<string>()
  const [printOutput, setPrintOutput] = useState<string>()
  const [runTimes, setRunTimes] = useState<string[]>([])
  const [selectedRunTime, setSelectedRunTime] = useState<RunTimeType>(
    (retained.sessionRuntime as RunTimeType | null) ?? RunTimeType.SAS
  )
  const [selectedFileExtension, setSelectedFileExtension] = useState('')
  const [openFilePathInputModal, setOpenFilePathInputModal] = useState(false)
  // A picture opens as a URL for its own bytes: the drive endpoint needs the
  // session, so the file is fetched as a blob rather than pointed at directly.
  const [imageUrl, setImageUrl] = useState('')

  /**
   * What the last lint found, for the Code tab's issue list.
   *
   * The markers themselves, so the list is a view of the same set Monaco paints
   * with - never a second lint that could disagree with the squiggles.
   */
  const [lintMarkers, setLintMarkers] = useState<monaco.editor.IMarkerData[]>(
    []
  )

  /**
   * The file the panel describes.
   *
   * A lint request outlives the switch that follows it, so the answer is checked
   * against this before it is shown - see `lint`.
   */
  const selectedFilePathRef = useRef(selectedFilePath)
  const fileGeneration = useRef(0)
  if (selectedFilePathRef.current !== selectedFilePath) {
    selectedFilePathRef.current = selectedFilePath
    fileGeneration.current++
  }
  const [review, setReview] = useState<Review | null>(null)
  const formattingRef = useRef(false)
  const savingRef = useRef(false)
  // Even a completed save invalidates a confirmation opened beforehand.
  const saveEpoch = useRef(0)

  const editorRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null)
  // Detaches the mouse-paste guard from the editor that was unmounted, so a
  // remount (the diff view toggling) does not leave a listener behind.
  const releaseMousePasteGuard = useRef<(() => void) | null>(null)

  const handleEditorDidMount: EditorDidMount = (editor) => {
    editorRef.current = editor
    editor.focus()

    releaseMousePasteGuard.current?.()

    const node = editor.getDomNode()
    if (node) releaseMousePasteGuard.current = guardMousePaste(node)
  }

  /**
   * Whether a rewrite of the buffer is in flight.
   *
   * Both buttons are disabled while one is: two clicks race, and the second
   * answer would replace a buffer the first had already rewritten.
   */
  const [formatting, setFormatting] = useState(false)

  /**
   * Whether a save is in flight.
   *
   * The formatter is a server round trip, so Ctrl+S is not instant; without a
   * visible state the pause reads as a missed keypress and invites a second one.
   * It disables the save control for the same reason.
   */
  const [saving, setSaving] = useState(false)

  /**
   * Undo one formatting rewrite, if the buffer still holds its result.
   *
   * Takes the rewrite rather than reading `review`, because the Undo offered by
   * the notice after a save refers to a comparison that is not on screen.
   */
  const undoRewrite = useCallback(
    (target: Review): boolean => {
      if (target.kind !== 'format') return false
      const editor = editorRef.current
      const result = editor
        ? undoFormatting(
            editor,
            target,
            () =>
              fileGeneration.current === target.generation &&
              selectedFilePathRef.current === selectedFilePath &&
              !savingRef.current &&
              !formattingRef.current
          )
        : 'unavailable'
      if (result === 'applied') {
        setReview(null)
        return true
      }
      setSnackbarMessage(
        'Formatting cannot be undone because the buffer changed or another operation is in progress. Your code is unchanged.'
      )
      setSnackbarSeverity(AlertSeverityType.Warning)
      setOpenSnackbar(true)
      return false
    },
    [selectedFilePath, setSnackbarMessage, setSnackbarSeverity, setOpenSnackbar]
  )

  /**
   * The buttons a rewrite's notice offers: see the comparison, or take the
   * rewrite back.
   *
   * The rewrite happens in place and says so in a notice, rather than opening
   * the diff over the editor: an author who pressed Ctrl+S wants to keep
   * typing, and the comparison is one click away when they want it.
   */
  const rewriteActions = useCallback(
    (target: Review): SnackbarAction[] => [
      { label: 'Review', onClick: () => setReview(target) },
      { label: 'Undo', onClick: () => void undoRewrite(target) }
    ],
    [undoRewrite]
  )

  /**
   * Rewrites the buffer, either with the layout engine (`format`) or with the
   * fixes pass alone (`fix`).
   *
   * Two jobs, two buttons, one flow. `fix` is the fixes pass on its own -
   * trailing spaces, line endings, the Doxygen header, the wrapping a line over
   * the length limit gets, and the removal of macro declarations a header lists
   * but the file never invokes. `format` lays the program out first - statement
   * breaks, indentation and the macro-call boundaries that come with them - and
   * then runs that same fixes pass over the layout. Doing the second when the
   * author asked for the first is not a cosmetic difference - it rewrites lines
   * the author did not ask to have touched.
   *
   * Three things this has to get right, and the first version got none of them:
   *
   * - the buffer is submitted, so unsaved edits are rewritten, and nothing
   *   reaches the drive until Save
   * - the answer is applied only if the buffer still holds the text that was
   *   sent. The request takes as long as the server needs to read the rules
   *   file, and replacing the whole controlled value on return would discard
   *   whatever was typed meanwhile
   * - a failure is said out loud. The formatter rejects rather than returning
   *   the text unchanged precisely so the caller can surface it; swallowing it
   *   left the user pressing a button that did nothing
   */
  const applyFormatting = useCallback(
    async (mode: SasFormatMode) => {
      const editor = editorRef.current
      const path = selectedFilePath
      const formatContext = { path, runtime: selectedRunTime, mode }
      const kind = formatKindFor(formatContext)
      if (!editor || formattingRef.current || savingRef.current || !kind) return
      const generation = fileGeneration.current
      let applied: Review | null = null
      formattingRef.current = true
      setFormatting(true)
      try {
        const result = await rewriteBuffer({
          editor,
          formatContext,
          isCurrent: () =>
            fileGeneration.current === generation &&
            selectedFilePathRef.current === path,
          format: async (sent) => {
            if (kind === 'json') {
              const formatted = formatJson(sent)
              if (!formatted.ok) throw new Error(formatted.error)
              return formatted.text
            }
            return formatSasCode(sent, path || undefined, mode)
          },
          onApplied: (before, after, snapshot) => {
            applied = {
              kind: 'format',
              before,
              after,
              generation,
              ...snapshot
            }
          }
        })
        if (fileGeneration.current !== generation) return
        const rewrite = applied as Review | null
        /* A rewrite that landed is announced in place, with the comparison and
           the undo behind one click each. Opening the diff here took the editor
           away at the moment the author asked to keep writing. */
        if (result === 'applied' && rewrite)
          setSnackbarMessage(
            mode === 'fix' ? 'Lint fixes applied.' : 'Formatting applied.',
            rewriteActions(rewrite),
            8000
          )
        else
          setSnackbarMessage(
            result === 'unchanged'
              ? mode === 'fix'
                ? 'No lint fixes to apply.'
                : 'Already formatted.'
              : 'The buffer changed; formatting was not applied.'
          )
        setSnackbarSeverity(
          result === 'stale' || result === 'unavailable'
            ? AlertSeverityType.Warning
            : AlertSeverityType.Info
        )
        setOpenSnackbar(true)
      } catch (error) {
        if (fileGeneration.current !== generation) return
        setSnackbarMessage(
          error instanceof Error && displayKindOf(path) === 'json'
            ? error.message
            : 'The formatter could not run. Your code is unchanged.'
        )
        setSnackbarSeverity(AlertSeverityType.Error)
        setOpenSnackbar(true)
      } finally {
        formattingRef.current = false
        setFormatting(false)
      }
    },
    [
      selectedFilePath,
      selectedRunTime,
      rewriteActions,
      setOpenSnackbar,
      setSnackbarMessage,
      setSnackbarSeverity
    ]
  )

  /** Undo the comparison on screen, when it is a formatting rewrite. */
  const undoFormat = useCallback(
    (): boolean => (review ? undoRewrite(review) : false),
    [review, undoRewrite]
  )

  const revertContext = (): RevertContext => ({
    editor: editorRef.current,
    path: selectedFilePathRef.current,
    generation: fileGeneration.current,
    baseline: baselineRef.current,
    reviewBaseline: review?.kind === 'saved' ? review.before : null,
    busy: savingRef.current || formattingRef.current,
    saveEpoch: saveEpoch.current
  })
  const revertSnapshot = useRef<RevertSnapshot | null>(null)
  const warnRevertStale = () => {
    setSnackbarMessage(
      'The buffer or saved baseline changed, or another operation is in progress. Nothing was reverted.'
    )
    setSnackbarSeverity(AlertSeverityType.Warning)
    setOpenSnackbar(true)
  }
  const beginRevert = (): boolean => {
    revertSnapshot.current = captureRevert(revertContext())
    if (!revertSnapshot.current) warnRevertStale()
    return !!revertSnapshot.current
  }
  const cancelRevert = () => {
    revertSnapshot.current = null
  }
  const confirmRevert = (): boolean => {
    const snapshot = revertSnapshot.current
    revertSnapshot.current = null
    if (!snapshot || applyRevert(snapshot, revertContext()) !== 'applied') {
      warnRevertStale()
      return false
    }
    setReview(null)
    return true
  }

  /** The fixes pass alone: the rules and the passes they do not own. */
  const fixLintIssues = useCallback(
    () => applyFormatting('fix'),
    [applyFormatting]
  )

  /** The rules and the layout engine, which is what "format" means. */
  const formatDocument = useCallback(
    () => applyFormatting('format'),
    [applyFormatting]
  )

  const canStartSave = useCallback(() => {
    if (formattingRef.current || savingRef.current) {
      setSnackbarMessage(
        'Save was not started because formatting or saving is in progress. Please save again when it finishes.'
      )
      setSnackbarSeverity(AlertSeverityType.Warning)
      setOpenSnackbar(true)
      return false
    }
    if (selectedFilePathRef.current !== selectedFilePath) {
      setSnackbarMessage('The selected file changed. Please save again.')
      setSnackbarSeverity(AlertSeverityType.Warning)
      setOpenSnackbar(true)
      return false
    }
    return true
  }, [
    selectedFilePath,
    setSnackbarMessage,
    setSnackbarSeverity,
    setOpenSnackbar
  ])

  const saveFile = useCallback(
    async (filePath?: string, content?: string) => {
      const target = filePath ?? selectedFilePath
      if (isImageFile(target)) {
        setSnackbarMessage('A picture cannot be edited here.')
        setSnackbarSeverity(AlertSeverityType.Warning)
        setOpenSnackbar(true)
        return
      }
      const savedAs = !!filePath
      if (savedAs && !canStartSave()) return
      if (savedAs) {
        savingRef.current = true
        saveEpoch.current++
      }
      const generation = fileGeneration.current
      const model = editorRef.current?.getModel()
      const version = model?.getVersionId()
      const text = content ?? model?.getValue() ?? fileContent
      const normalizedPath =
        filePath && (filePath.startsWith('/') ? filePath : `/${filePath}`)
      const formData = new FormData()
      formData.append('file', new Blob([text], { type: 'text/plain' }))
      formData.append('filePath', normalizedPath ?? selectedFilePath)
      setIsLoading(true)
      try {
        if (normalizedPath) await axios.post('/SASjsApi/drive/file', formData)
        else await axios.patch('/SASjsApi/drive/file', formData)
        if (fileGeneration.current !== generation) return
        if (normalizedPath) {
          if (
            model &&
            (editorRef.current?.getModel() !== model ||
              model.getVersionId() !== version)
          ) {
            setSnackbarMessage(
              'File saved, but the buffer changed. Save as again to include your edits.'
            )
            setSnackbarSeverity(AlertSeverityType.Warning)
            setOpenSnackbar(true)
            return
          }
        }
        setPrevFileContent(text)
        /* The comparison is between the buffer and the last save, so a save
           ends it: leaving it up would show an empty diff of the file against
           itself, and the editor gets its full width back. A formatting
           comparison is left alone - it describes a rewrite, not the save. */
        setReview((current) => (current?.kind === 'saved' ? null : current))
        if (normalizedPath) {
          if (!selectedFilePath) {
            try {
              localStorage.removeItem('fileContent')
            } catch {
              // The drive save already succeeded, even if storage is blocked.
            }
          }
          setSelectedFilePath(normalizedPath, true)
        }
        setSnackbarMessage('File saved!')
        setSnackbarSeverity(AlertSeverityType.Success)
        setOpenSnackbar(true)
      } catch (err: any) {
        if (fileGeneration.current !== generation) return
        setModalTitle('Abort')
        setModalPayload(
          typeof err.response?.data === 'object'
            ? JSON.stringify(err.response.data)
            : (err.response?.data ?? 'Save failed.')
        )
        setOpenModal(true)
      } finally {
        if (savedAs) savingRef.current = false
        if (fileGeneration.current === generation) setIsLoading(false)
      }
    },
    [
      fileContent,
      selectedFilePath,
      canStartSave,
      setSelectedFilePath,
      setPrevFileContent,
      setSnackbarMessage,
      setSnackbarSeverity,
      setOpenSnackbar,
      setModalTitle,
      setModalPayload,
      setOpenModal
    ]
  )

  const handleTabChange = (_e: any, newValue: string) => {
    setTab(newValue)
  }

  /**
   * Moves the cursor to a line and scrolls it into view.
   *
   * The log's issue list and the Code tab's lint list both jump this way, so a
   * finding is one click from the text it is about.
   */
  const revealLine = useCallback((lineNumber: number) => {
    const editor = editorRef.current

    if (!editor) return

    editor.revealLineInCenter(lineNumber)
    editor.setPosition({ lineNumber, column: 1 })
    editor.focus()
  }, [])

  const handleRunBtnClick = () =>
    runCode(getSelection(editorRef.current as any) || fileContent)

  /** The one-shot path used when Retain is off or the runtime is not SAS. */
  const runViaAxios = useCallback(
    (code: string) => {
      setIsLoading(true)

      // Scroll to bottom of log
      const logElement = document.getElementById('log')
      if (logElement) logElement.scrollTop = logElement.scrollHeight

      setIsLoading(false)

      axios
        .post(`/SASjsApi/code/execute`, {
          code: programPathInjection(
            code,
            selectedFilePath,
            selectedRunTime as RunTimeType
          ),
          runTime: selectedRunTime
        })
        .then((res: { data: string }) => {
          // INFO: the order of payload parts is set in @sasjs/server/api/src/controllers/internal/Execution.ts
          const { webout, log, printOutput } = parseExecutionResponse(res.data)

          let hasErrors = false

          if (selectedRunTime === RunTimeType.SAS) {
            const { errors, warnings, notes } = parseErrorsAndWarnings(log)

            hasErrors = errors.length > 0

            const logObject: LogObject = {
              body: log,
              errors,
              warnings,
              notes,
              linesCount: countLines(log)
            }

            setLog(logObject)
          } else {
            setLog(log)
          }

          setWebout(webout)
          setPrintOutput(printOutput)

          // Where a successful run leaves the reader: an error is the one thing
          // to read first, so the log wins when there is one; with none, the
          // output the program produced is what the run was for, and the webout
          // is the page it wrote - print output only when there is no page. A
          // run with neither lands on the log, which is all it had.
          setTab(
            hasErrors
              ? 'log'
              : webout
                ? 'webout'
                : printOutput
                  ? 'printOutput'
                  : 'log'
          )

          // Scroll to bottom of log
          const logElement = document.getElementById('log')
          if (logElement) logElement.scrollTop = logElement.scrollHeight
        })
        .catch((err) => {
          setModalTitle('Abort')
          setModalPayload(
            typeof err.response.data === 'object'
              ? JSON.stringify(err.response.data)
              : err.response.data
          )
          setOpenModal(true)
        })
        .finally(() => setIsLoading(false))
    },
    [
      selectedFilePath,
      selectedRunTime,
      setModalPayload,
      setModalTitle,
      setOpenModal,
      setTab
    ]
  )

  /** A retained submission is sent unchanged, with no HTTP fallback. */
  const runCode = useCallback(
    (code: string) => {
      if (retained.isLogoutBlocked()) {
        setSnackbarMessage('Logout is in progress. Your code was NOT run.')
        setSnackbarSeverity(AlertSeverityType.Error)
        setOpenSnackbar(true)
        return
      }
      const fileRuntime = runTimeForPath(selectedFilePath, runTimes)
      if (
        !runTimes.includes(selectedRunTime) ||
        (selectedFilePath && fileRuntime !== selectedRunTime) ||
        (!selectedFilePath && selectedFolderPath)
      ) {
        setSnackbarMessage(
          'This file cannot run in the selected runtime. Your code was NOT run.'
        )
        setSnackbarSeverity(AlertSeverityType.Error)
        setOpenSnackbar(true)
        return
      }
      if (retainOn) {
        if (
          (selectedRunTime !== RunTimeType.SAS &&
            selectedRunTime !== RunTimeType.JS) ||
          !retainedRuntimes[selectedRunTime]
        ) {
          setSnackbarMessage(
            'Retained sessions are unavailable for this runtime. Your code was NOT run.'
          )
          setSnackbarSeverity(AlertSeverityType.Error)
          setOpenSnackbar(true)
          return
        }
        void retainedRun(code, selectedRunTime).then((ok) => {
          if (!ok) {
            setSnackbarMessage(
              'Retained session could not be started (unavailable or not permitted). Your code was NOT run.'
            )
            setSnackbarSeverity(AlertSeverityType.Error)
            setOpenSnackbar(true)
            return
          }
          setTab('log')
        })
        return
      }

      runViaAxios(code)
    },
    [
      retainOn,
      selectedFilePath,
      selectedFolderPath,
      runTimes,
      selectedRunTime,
      retainedRuntimes,
      retainedRun,
      retained.isLogoutBlocked,
      setTab,
      runViaAxios,
      setSnackbarMessage,
      setSnackbarSeverity,
      setOpenSnackbar
    ]
  )

  const selectedRuntimeRef = useRef(selectedRunTime)
  const supportsRetainedRuntime =
    available &&
    (selectedRunTime === RunTimeType.SAS ||
      selectedRunTime === RunTimeType.JS) &&
    retainedRuntimes[selectedRunTime]
  useEffect(() => {
    if (selectedRuntimeRef.current !== selectedRunTime) {
      selectedRuntimeRef.current = selectedRunTime
      terminate()
    }
    if (retainOn && !supportsRetainedRuntime) setRetainOn(false)
  }, [
    selectedRunTime,
    terminate,
    retainOn,
    supportsRetainedRuntime,
    setRetainOn
  ])

  const handleChangeRunTime = (event: SelectChangeEvent) => {
    const next = event.target.value as RunTimeType
    if (next !== selectedRunTime) {
      if (
        retainOn &&
        (!available ||
          (next !== RunTimeType.SAS && next !== RunTimeType.JS) ||
          !retainedRuntimes[next])
      )
        setRetainOn(false)
      else terminate()
    }
    setSelectedRunTime(next)
  }

  const handleFilePathInput = (filePath: string) => {
    if (!canStartSave()) return
    setOpenFilePathInputModal(false)
    void saveFile(filePath)
  }

  /**
   * Whether the buffer holds a SAS program.
   *
   * The same question the lint flow asks, from the same helper: the model's
   * language id is not consulted, because the editor sets it from the extension
   * (`getLanguageFromExtension`) - a second copy of an answer that would then
   * drift from this one. An untitled buffer mounts as plaintext, which is the
   * case the selected run time covers.
   */
  const isSasBuffer = useCallback(
    () => lintAppliesTo(selectedFilePath, selectedRunTime),
    [selectedFilePath, selectedRunTime]
  )

  /** Save an exact model snapshot, aborting if formatting raced an edit or switch. */
  const saveBuffer = useCallback(async () => {
    if (isImageFile(selectedFilePath) || !canStartSave()) return
    if (!selectedFilePath) {
      setOpenFilePathInputModal(true)
      return
    }
    const editor = editorRef.current
    if (!editor) return
    const generation = fileGeneration.current
    let rewrite: Review | null = null
    savingRef.current = true
    saveEpoch.current++
    setSaving(true)
    try {
      const result = await saveSnapshot({
        editor,
        formatContext: {
          path: selectedFilePath,
          runtime: selectedRunTime,
          mode: 'format'
        },
        isCurrent: () =>
          fileGeneration.current === generation &&
          selectedFilePathRef.current === selectedFilePath,
        format:
          readSettings()['editor.formatOnSave'] && isSasBuffer()
            ? (text) => formatSasCode(text, selectedFilePath || undefined)
            : undefined,
        onFormatted: (before, after, snapshot) => {
          rewrite = {
            kind: 'format',
            before,
            after,
            generation,
            ...snapshot
          }
        },
        write: async (text) => {
          if (text !== prevFileContent) await saveFile(undefined, text)
        }
      })
      const formatted = rewrite as Review | null
      /* A save that laid the file out says both, and leaves the comparison
         behind one click. Opening the diff here - which is what this used to
         do - took the editor away from an author who had only asked to write
         the file. */
      if (result === 'saved' && formatted) {
        setSnackbarMessage(
          'Saved and formatted.',
          rewriteActions(formatted),
          8000
        )
        setSnackbarSeverity(AlertSeverityType.Success)
        setOpenSnackbar(true)
      }
      if (result !== 'saved' && fileGeneration.current === generation) {
        setSnackbarMessage(
          'The buffer changed; save was cancelled. Save again to include your edits.'
        )
        setSnackbarSeverity(AlertSeverityType.Warning)
        setOpenSnackbar(true)
      }
    } catch {
      if (fileGeneration.current === generation) {
        setSnackbarMessage('Formatting failed; the file was not saved.')
        setSnackbarSeverity(AlertSeverityType.Error)
        setOpenSnackbar(true)
      }
    } finally {
      savingRef.current = false
      setSaving(false)
    }
  }, [
    selectedFilePath,
    selectedRunTime,
    canStartSave,
    isSasBuffer,
    prevFileContent,
    saveFile,
    rewriteActions,
    setSnackbarMessage,
    setSnackbarSeverity,
    setOpenSnackbar
  ])

  /**
   * Ctrl+S anywhere in Studio.
   *
   * Monaco's action covers the key while the editor has focus; with focus in the file tree,
   * the log or a dialog it reached the browser instead, which offered to save the page. This
   * listener covers those, and `createSaveKeyHandler` keeps the two from both firing.
   */
  useEffect(() => {
    const onKeyDown = createSaveKeyHandler({
      save: () => void saveBuffer(),
      hasFocus: () => editorRef.current?.hasTextFocus() ?? false
    })

    return bindSaveShortcut(document, onKeyDown)
  }, [saveBuffer])

  /**
   * Shows the comparison between the buffer and its baseline, or hides it.
   *
   * The baseline is read at call time, so the diff always describes the file
   * that is open now - not the one that was open when the handler was made.
   * What the toolbar button and the shortcut both do, including saying so when
   * there is nothing to compare: a shortcut that silently does nothing reads as
   * a broken key.
   */
  const showChanges = useCallback(() => {
    if (review?.kind === 'saved') {
      setReview(null)
      return
    }

    const nothingToSay = isImageFile(selectedFilePathRef.current)
      ? 'A picture has no text to compare.'
      : fileContent === prevFileContent
        ? 'No changes since the last load or save.'
        : null

    if (nothingToSay) {
      setSnackbarMessage(nothingToSay)
      setSnackbarSeverity(AlertSeverityType.Info)
      setOpenSnackbar(true)
      return
    }

    setReview({ kind: 'saved', before: baselineRef.current })
  }, [
    review,
    fileContent,
    prevFileContent,
    setSnackbarMessage,
    setSnackbarSeverity,
    setOpenSnackbar
  ])

  /**
   * Ctrl+Shift+D anywhere in Studio shows the changes.
   *
   * Unlike Save there is no Monaco action to cover the focused editor, so the
   * document listener is the only path and it covers every focus.
   */
  useEffect(() => {
    const onKeyDown = createChangesKeyHandler({
      showChanges: () => showChanges()
    })

    return bindChangesShortcut(document, onKeyDown)
  }, [showChanges])

  useEffect(() => {
    const saveFileAction = editorRef.current?.addAction({
      // An unique identifier of the contributed action.
      id: 'save-file',

      // A label of the action that will be presented to the user.
      label: 'Save',

      // An optional array of keybindings for the action.
      keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS],

      contextMenuGroupId: '9_cutcopypaste',

      // Method that will be executed when the action is triggered.
      // @param editor The editor instance is passed in as a convenience
      run: () => void saveBuffer()
    })

    const formatAction = editorRef.current?.addAction({
      // An unique identifier of the contributed action.
      id: 'format-code',

      // A label of the action that will be presented to the user.
      label: 'Format Code',

      // An optional array of keybindings for the action.
      keybindings: [
        monaco.KeyMod.Alt | monaco.KeyMod.Shift | monaco.KeyCode.KeyF
      ],

      contextMenuGroupId: 'navigation',

      // Method that will be executed when the action is triggered.
      // @param editor The editor instance is passed in as a convenience
      run: () => formatDocument()
    })

    const runCodeAction = editorRef.current?.addAction({
      // An unique identifier of the contributed action.
      id: 'run-code',

      // A label of the action that will be presented to the user.
      label: 'Run Code',

      // An optional array of keybindings for the action.
      keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.Enter],

      contextMenuGroupId: 'navigation',

      // Method that will be executed when the action is triggered.
      // @param editor The editor instance is passed in as a convenience
      run: function () {
        runCode(getSelection(editorRef.current as any) || fileContent)
      }
    })

    return () => {
      saveFileAction?.dispose()
      formatAction?.dispose()
      runCodeAction?.dispose()
    }
  }, [
    fileContent,
    prevFileContent,
    selectedFilePath,
    saveFile,
    saveBuffer,
    runCode,
    formatDocument,
    setOpenSnackbar,
    setSnackbarMessage,
    setSnackbarSeverity
  ])

  // The guard listens on the editor's own DOM node, which the unmount removes
  // anyway; detaching keeps a stale listener from holding the node alive.
  useEffect(() => () => releaseMousePasteGuard.current?.(), [])

  useEffect(() => {
    setRunTimes(Object.values(appContext.runTimes))
  }, [appContext.runTimes])

  // A supported program selects its own runtime; other files do not change it.
  // The untitled editor remount must keep the provider's live runtime, rather
  // than replacing it with the host default when its runtime list arrives.
  const resumedUntitledRuntime = useRef(
    !selectedFilePath ? retained.sessionRuntime : null
  )
  useEffect(() => {
    // A folder is not a program and must not select the host's default runtime.
    if (selectedFolderPath && !selectedFilePath) return
    if (selectedFilePath) resumedUntitledRuntime.current = null
    if (!selectedFilePath && resumedUntitledRuntime.current) return
    applyRunTimeSelection(
      (runTime) => setSelectedRunTime(runTime as RunTimeType),
      selectedFilePath,
      runTimes
    )
  }, [selectedFilePath, selectedFolderPath, runTimes])

  useEffect(() => {
    const generation = fileGeneration.current
    setReview(null)
    if (selectedFilePath) {
      setIsLoading(true)
      setSelectedFileExtension(extensionOf(selectedFilePath))

      if (isImageFile(selectedFilePath)) {
        // A picture is shown, not edited: its bytes become a blob URL and the
        // editor's buffer stays empty, so nothing can save over the image.
        setFileContent('')
        setPrevFileContent('')

        axios
          .get(`/SASjsApi/drive/file?_filePath=${selectedFilePath}`, {
            responseType: 'blob'
          })
          // the drive types every non-text file as octet-stream, which
          // `<img>` will not draw an SVG from: the blob is re-typed from the
          // file's own extension before it becomes an object URL
          .then((res: any) => {
            if (fileGeneration.current !== generation) return
            setImageUrl(
              URL.createObjectURL(asImageBlob(res.data, selectedFilePath))
            )
          })
          .catch((err) => {
            if (fileGeneration.current !== generation) return
            setModalTitle('Abort')
            setModalPayload(
              typeof err.response?.data === 'object'
                ? JSON.stringify(err.response.data)
                : err.response?.data
            )
            setOpenModal(true)
          })
          .finally(() => {
            if (fileGeneration.current === generation) setIsLoading(false)
          })

        setWebout('')
        setTab('code')

        return
      }

      setImageUrl('')

      axios
        .get(`/SASjsApi/drive/file?_filePath=${selectedFilePath}`, {
          // Ask for the file as text whatever its type. axios otherwise parses
          // a JSON file into an object, and stringifying that back minifies it,
          // so a prettified file on the drive opened in the editor with its
          // formatting stripped. The whitespace below is the file's own; only a
          // minified JSON file is re-indented for display.
          responseType: 'text'
        })
        .then((res: any) => {
          if (fileGeneration.current !== generation) return
          // A JSON file is usually stored minified, which is one long line in
          // the editor. It opens indented instead, and indented is what it
          // holds, so the buffer starts clean and the drive keeps the file it
          // has until the user saves.
          const content =
            extensionOf(selectedFilePath) === 'json'
              ? prettyJson(res.data)
              : res.data

          setPrevFileContent(content)
          setFileContent(content)

          // Opening a file is opening it for typing: with focus left on the tree the next
          // keystroke goes nowhere, which is what made a newly added file feel inert.
          editorRef.current?.focus()
        })
        .catch((err) => {
          if (fileGeneration.current !== generation) return
          setModalTitle('Abort')
          setModalPayload(
            typeof err.response?.data === 'object'
              ? JSON.stringify(err.response.data)
              : (err.response?.data ?? 'File could not be opened.')
          )
          setOpenModal(true)
        })
        .finally(() => {
          if (fileGeneration.current === generation) setIsLoading(false)
        })
    } else {
      // A buffer with no file behind it is restored from local storage, and
      // that restored text is its baseline: the dot on the save icon means
      // edits made in this session, not the absence of a file on the drive.
      let content = ''
      try {
        content = localStorage.getItem('fileContent') ?? ''
      } catch {
        // Browser storage is optional.
      }
      setPrevFileContent(content)
      setFileContent(content)
      setImageUrl('')
      setIsLoading(false)
    }
    setWebout('')
    setTab('code')
    /* And the lint panel empties with the file. It lists findings about the
       buffer that was open, so leaving it up describes the new file in the old
       file's terms - the case that reported a .js file with "Line exceeds
       maximum length by 1 characters", which is a SAS column rule. */
    setLintMarkers([])
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedFilePath])

  // The image's bytes live until the next file is opened, and no longer.
  useEffect(() => {
    if (!imageUrl) return

    return () => URL.revokeObjectURL(imageUrl)
  }, [imageUrl])

  /**
   * Lints SAS code and marks the editor with the findings.
   *
   * The endpoint applies SAS rules, so a program in another runtime is left
   * unmarked rather than reported against rules that do not apply to it. A
   * buffer with no path is judged by the run time the user selected.
   *
   * A buffer the rules do not apply to CLEARS what the panel holds rather than
   * returning quietly: the panel is state, so it outlives the file the findings
   * described, and a .js file opened after a .sas program was reported with that
   * program's findings.
   */
  const lint = useCallback(
    (code: string, filePath?: string) => {
      if (!lintAppliesTo(filePath ?? '', selectedRunTime) || !code) {
        clearLintModel(editorRef.current?.getModel() ?? null)
        setLintMarkers([])

        return
      }

      // The file's own path drives the `.sasjslint` resolution on the server,
      // so the buffer is judged by the rules that apply where it lives.
      const requestedFor = filePath ?? ''

      void lintModel(code, filePath || undefined).then((markers) => {
        /* A lint outlives a file switch: the answer for the previous buffer can
           arrive after the next one is open, and painting it would put that
           file's findings back for a debounce - the symptom this flow exists to
           avoid. The answer is dropped unless it describes what is open now. */
        if (requestedFor !== selectedFilePathRef.current) return

        applyLintMarkers(editorRef.current?.getModel() ?? null, markers)
        setLintMarkers(markers)
      })
    },
    [selectedRunTime]
  )

  /**
   * Re-measures the editor when the lint panel appears or disappears.
   *
   * Monaco caches its container's size and only re-measures on a window
   * resize, so a panel opening above the editor leaves it drawing at the old
   * height - taller than the space it now has. The panel's presence is the one
   * thing that changes the editor's container without a window resize.
   */
  useEffect(() => {
    editorRef.current?.layout()
  }, [lintMarkers.length === 0])

  useEffect(() => {
    // Linting the buffer on a delay keeps a request off the keystroke path,
    // and the cleanup cancels the pending one as soon as typing continues.
    const timer = setTimeout(() => lint(fileContent, selectedFilePath), 500)

    return () => clearTimeout(timer)
  }, [fileContent, selectedFilePath, lint])

  /**
   * Re-measures the editor.
   *
   * Monaco caches its container's size, so a pane opening beside it - the display
   * modes split the width - leaves it drawing at the old width until something
   * tells it to measure again. A window resize is not coming, so the caller says.
   */
  const relayout = useCallback(() => {
    editorRef.current?.layout()
  }, [])

  return {
    fileContent,
    imageUrl,
    lintMarkers,
    relayout,
    revealLine,
    isLoading,
    log,
    openFilePathInputModal,
    prevFileContent,
    runTimes,
    selectedFileExtension,
    selectedRunTime,
    webout,
    printOutput,
    Dialog,
    handleChangeRunTime,
    handleEditorDidMount,
    handleFilePathInput,
    handleRunBtnClick,
    handleTabChange,
    saveBuffer,
    fixLintIssues,
    formatDocument,
    undoFormat,
    showChanges,
    beginRevert,
    cancelRevert,
    confirmRevert,
    formatting,
    saving,
    review,
    setReview,
    saveFile,
    setOpenFilePathInputModal,
    setFileContent: setEditorContent,
    Snackbar,
    // Retained-session state, exposed so editor.tsx can render the streamed
    // text, the toggle, the live status and the End button.
    retainOn,
    setRetainOn,
    available,
    retainedRuntimes,
    sessionActive,
    logText,
    printText,
    weboutText,
    endReason,
    terminate
  }
}

export default useEditor
