import React, { useRef, useState } from 'react'
import axios from 'axios'
import {
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  DialogContentText,
  DialogTitle
} from '@mui/material'
import UploadFileIcon from '@mui/icons-material/UploadFile'

import type {
  LocalFile,
  UploadOutcome,
  UploadRequest
} from '../utils/driveUpload'
import { replaceFiles, uploadFiles } from '../utils/driveUpload'

/**
 * The real write, on the app's shared axios instance.
 *
 * The shared instance carries `baseURL` and `withCredentials`, which is what
 * makes this work under the dev server and on a deployment on another origin.
 * `filePath` travels as a form field, the spelling the explorer's own "Add File"
 * uses, so a path with a space or a `+` is not something the query string has to
 * survive.
 */
const uploadRequest: UploadRequest = async (path, file, method) => {
  const formData = new FormData()

  formData.append('file', file as Blob)
  formData.append('filePath', path)

  await axios[method === 'PATCH' ? 'patch' : 'post'](
    '/SASjsApi/drive/file',
    formData
  )
}

interface Props {
  /** The drive folder the files land in. */
  folderPath: string
  /**
   * Called once a batch is over, with what the drive wrote and what it refused.
   *
   * The caller refreshes the folder and says the outcome, because both are its
   * own concerns: this component owns the picker, the requests and the question
   * about files that are already there, and nothing else.
   */
  onFinished: (outcome: UploadOutcome) => void
  /**
   * The control the reader clicks.
   *
   * A render prop rather than a styled button: the same flow is offered from the
   * folder page (a button) and from the explorer's context menu (a menu item),
   * and wrapping either in a button of this component's choosing would make one
   * of them a button inside a menu item.
   */
  trigger: (open: () => void, busy: boolean) => React.ReactNode
}

/** The files a picker returned, as the drive helper needs them. */
const chosen = (files: FileList | null): File[] =>
  files ? Array.from(files) : []

/**
 * The upload flow, from the file picker to the drive.
 *
 * Two writes, in this order: create what the folder does not have, then ask
 * about what it does. The second is a question because the drive answers a
 * duplicate with `409` rather than overwriting - a file the reader cannot see
 * from here is not one to replace without being told.
 *
 * The refused files are still reported when some of the batch succeeded: a
 * dialog that said "Uploaded" while a blocked `.exe` was quietly dropped would
 * be the failure this whole component exists to avoid.
 */
const FileUpload = ({ folderPath, onFinished, trigger }: Props) => {
  const picker = useRef<HTMLInputElement>(null)
  const [busy, setBusy] = useState(false)
  const [pending, setPending] = useState<{
    files: File[]
    outcome: UploadOutcome
  } | null>(null)

  const open = () => picker.current?.click()

  const done = (outcome: UploadOutcome) => {
    setPending(null)
    setBusy(false)
    onFinished(outcome)
  }

  const onPicked = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const files = chosen(event.target.files)

    // the same name twice in one session must reopen the picker, and a picker
    // that still holds the last answer would not fire a change event
    event.target.value = ''

    if (!files.length) return

    setBusy(true)

    const outcome = await uploadFiles(
      folderPath,
      files as unknown as LocalFile[],
      uploadRequest
    )

    if (outcome.conflicts.length) {
      // the created and refused files are held with the question, so cancelling
      // the replacement still reports the rest of the batch
      setPending({ files, outcome })
      setBusy(false)

      return
    }

    done(outcome)
  }

  const replace = async () => {
    if (!pending) return

    setBusy(true)

    const replaced = await replaceFiles(
      pending.outcome.conflicts,
      pending.files as unknown as LocalFile[],
      uploadRequest
    )

    done({
      created: pending.outcome.created.concat(replaced.created),
      conflicts: [],
      refused: pending.outcome.refused.concat(replaced.refused)
    })
  }

  const names = pending?.outcome.conflicts.map((path) => path.split('/').pop())

  return (
    <>
      {trigger(open, busy)}
      <input
        ref={picker}
        type="file"
        multiple
        hidden
        data-testid="drive-upload-input"
        onChange={onPicked}
      />
      <Dialog
        open={pending !== null}
        onClose={() => pending && done(pending.outcome)}
      >
        <DialogTitle>Replace existing files?</DialogTitle>
        <DialogContent>
          <DialogContentText>
            {names?.length === 1
              ? `"${names[0]}" is already in this folder.`
              : `${names?.length} files are already in this folder: ${names?.join(
                  ', '
                )}.`}{' '}
            Replacing a file overwrites what is in it.
          </DialogContentText>
        </DialogContent>
        <DialogActions>
          <Button
            onClick={() => pending && done(pending.outcome)}
            disabled={busy}
          >
            Keep them
          </Button>
          <Button onClick={replace} disabled={busy} variant="contained">
            {busy ? 'Replacing…' : 'Replace'}
          </Button>
        </DialogActions>
      </Dialog>
    </>
  )
}

/** The button the folder page shows. */
export const UploadButton = ({
  folderPath,
  onFinished
}: Omit<Props, 'trigger'>) => (
  <FileUpload
    folderPath={folderPath}
    onFinished={onFinished}
    trigger={(open, busy) => (
      <Button
        startIcon={<UploadFileIcon />}
        onClick={open}
        disabled={busy}
        variant="outlined"
        size="small"
        aria-label="Upload files to this folder"
      >
        {busy ? 'Uploading…' : 'Upload'}
      </Button>
    )}
  />
)

export default FileUpload
