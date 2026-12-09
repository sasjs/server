import React, { useState, useEffect, useCallback, useRef } from 'react'
import { useSearchParams } from 'react-router-dom'
import axios from 'axios'

import CssBaseline from '@mui/material/CssBaseline'
import Box from '@mui/material/Box'
import CircularProgress from '@mui/material/CircularProgress'

import {
  ROOT_PATH,
  ancestorPathsOf,
  folderAndAncestorsOf,
  childPrefixOf,
  expandedDescendantsOf,
  graftLevel,
  isRootPath,
  nodeAt,
  parentPathOf,
  withRootPath
} from '../../utils/driveTree'
import { onFolderSearch } from '../../utils/folderSearch'
import { TreeNode } from '../../utils/types'
import { homeFilePathFor } from '../../utils/userHome'
import {
  forgetLastFile,
  recallLastFile,
  rememberLastFile
} from '../../utils/lastFile'
import { rememberRecentFile } from '../../utils/recent'
import { AppContext } from '../../context/appContext'
import { useSetting } from '../../utils/hooks'

import SideBar from './sideBar'
import SASjsEditor from './editor'

const Studio = () => {
  const { username, runTimes } = React.useContext(AppContext)
  const [searchParams, setSearchParams] = useSearchParams()
  const [selectedFilePath, setSelectedFilePath] = useState('')
  /**
   * The folder the URL names, when it names one instead of a file.
   *
   * A folder is a place people share - "the macros are in /code/macro-core" - so
   * it needs an address of its own, and the tree is where that address is made.
   */
  const [selectedFolderPath, setSelectedFolderPath] = useState('')
  const [directoryData, setDirectoryData] = useState<TreeNode | null>(null)
  const [expanded, setExpanded] = useState<string[]>([ROOT_PATH])
  const [tab, setTab] = useState('code')
  /**
   * Whether the opening file has been decided yet.
   *
   * The editor used to mount before the drive answered, so the first paint was
   * whichever file the previous render held - the flash of one file before the
   * right one. Nothing is painted now until the file is known; the wait is a
   * drive listing that was happening anyway.
   */
  const [initialising, setInitialising] = useState(true)

  // Remembered, because it is about the user's screen: someone on a laptop
  // collapses the explorer for editor width and expects it to stay collapsed.
  const [sideBarCollapsed, setSideBarCollapsed] = useSetting(
    'workbench.sideBarCollapsed'
  )

  // One default-file resolution per Studio session: a re-render or a tab
  // switch must not re-create the program or fight the user's open file.
  const defaultFileRequested = useRef(false)
  // Never replace an active untitled buffer when delayed startup resolves.
  const untitledOwned = useRef(false)
  try {
    if (localStorage.getItem('fileContent')) untitledOwned.current = true
  } catch {
    // The editor remains usable when browser storage is unavailable.
  }

  // Refs, not state: these are consulted inside callbacks that must not be
  // rebuilt on every fetch, and a folder must never be requested twice.
  const loadedFolders = useRef<Set<string>>(new Set())
  const expandedRef = useRef<Set<string>>(new Set([ROOT_PATH]))
  // The in-flight request per folder, as a promise. Deduplicating on the
  // promise (rather than on a set of paths) is what lets a caller AWAIT a
  // request another caller started - the deep-link walk depends on that to sit
  // behind the root fetch instead of racing it.
  const folderRequests = useRef<Map<string, Promise<void>>>(new Map())
  // The authoritative tree. State mirrors it for rendering; keeping the
  // readable copy in a ref is what lets a fetch decide whether its level can be
  // grafted BEFORE it records the folder as loaded, and is why this callback
  // needs no state updater.
  const treeRef = useRef<TreeNode | null>(null)

  useEffect(() => {
    const fromUrl = searchParams.get('filePath') ?? ''
    const folderFromUrl = searchParams.get('folderPath') ?? ''

    setSelectedFilePath(fromUrl)
    setSelectedFolderPath(fromUrl ? '' : folderFromUrl)

    // Whatever the user opens is what they expect to find again - and a file
    // can arrive two ways: from the tree (handleSelect) or from the URL (a
    // deep link, a reload, the back button). Both land here, so this is the
    // one place that remembers it.
    if (fromUrl && username) {
      rememberLastFile(username, fromUrl)
      // The dashboard's "recently opened files" reads this list. Recorded here
      // because every open lands here - a tree click, a deep link, a reload.
      rememberRecentFile(username, fromUrl)
    }
  }, [searchParams, username])

  /**
   * Fetches one folder's immediate children and grafts them into the tree.
   *
   * The drive is loaded a level at a time - the whole tree is not requested on
   * page load, so opening Studio costs one readdir of the root instead of a
   * stat and a readdir for every entry on the drive.
   */
  const fetchFolder = useCallback(
    (folderPath: string, force?: boolean): Promise<void> => {
      if (!force && loadedFolders.current.has(folderPath))
        return Promise.resolve()

      const inFlight = folderRequests.current.get(folderPath)

      if (!force && inFlight) return inFlight

      const request = (async () => {
        try {
          const res = await axios.get('/SASjsApi/drive/fileTree', {
            params: { _folderPath: folderPath }
          })

          if (res.data?.status === 'success') {
            /* The root is keyed ROOT_PATH whatever the host called it: the browser
               host answers @sasjs/api's '/' for the drive root while sasjs/server
               answers '', and every later graft walks from the root's path. */
            const level = withRootPath({
              ...res.data.tree,
              childrenLoaded: true
            } as TreeNode)
            const previous = treeRef.current

            // A folder level arriving before the root must never BECOME the
            // tree: the drive root is the only node whose relativePath is '' and
            // every later graft walks from it. That, and a level whose path no
            // node carries, both come back as null - and a level that was not
            // grafted is NOT recorded as loaded, so the next expand requests it
            // again instead of leaving a childless node for ever.
            const next =
              previous === null
                ? isRootPath(folderPath)
                  ? level
                  : null
                : graftLevel(previous, folderPath, level)

            if (next !== null) {
              // Replacing a level replaces its whole subtree, so anything loaded
              // underneath it is now stale.
              const prefix = childPrefixOf(folderPath)

              Array.from(loadedFolders.current).forEach((loaded) => {
                if (loaded.startsWith(prefix))
                  loadedFolders.current.delete(loaded)
              })

              loadedFolders.current.add(folderPath)
              treeRef.current = next
              setDirectoryData(next)

              // ...but the folders the user has OPEN under it stay open, and
              // expansion is what triggers a fetch - so re-read them here, or
              // the tree settles on a placeholder that never resolves.
              const reopen = expandedDescendantsOf(
                expandedRef.current,
                folderPath
              )

              for (const descendant of reopen) await fetchFolder(descendant)
            }
          }
        } catch (err) {
          console.log(err)
        } finally {
          folderRequests.current.delete(folderPath)
        }
      })()

      folderRequests.current.set(folderPath, request)

      return request
    },
    []
  )

  useEffect(() => {
    fetchFolder(ROOT_PATH)
  }, [fetchFolder])

  // A deep link (?filePath=/Public/app/services/run.sas) has to open the folders
  // above the file, and their contents arrive one level at a time, so walk the
  // ancestors in order before expanding them.
  useEffect(() => {
    if (!selectedFilePath) return

    let cancelled = false

    const openAncestors = async () => {
      const ancestors = ancestorPathsOf(selectedFilePath)

      // The root is awaited first: the ancestors are grafted onto it, so a
      // level that resolves before the root has nowhere to go.
      await fetchFolder(ROOT_PATH)

      for (const ancestor of ancestors) {
        if (cancelled) return
        await fetchFolder(ancestor)
      }

      if (cancelled) return

      const next = new Set(Array.from(expandedRef.current).concat(ancestors))
      expandedRef.current = next
      setExpanded(Array.from(next))
    }

    openAncestors()

    return () => {
      cancelled = true
    }
  }, [selectedFilePath, fetchFolder])

  // A deep link to a folder (?folderPath=/code/macro-core) opens the way to it,
  // the same walk a file's link does - the folder itself is expanded, because the
  // reason to link a folder is to show what is in it.
  useEffect(() => {
    if (!selectedFolderPath) return

    let cancelled = false

    const openFolder = async () => {
      const ancestors = folderAndAncestorsOf(selectedFolderPath).slice(0, -1)

      await fetchFolder(ROOT_PATH)

      for (const ancestor of ancestors) {
        if (cancelled) return
        await fetchFolder(ancestor)
      }

      if (cancelled) return
      await fetchFolder(selectedFolderPath)
      if (cancelled) return

      const next = new Set(
        Array.from(expandedRef.current).concat(ancestors, [selectedFolderPath])
      )
      expandedRef.current = next
      setExpanded(Array.from(next))
    }

    openFolder()

    return () => {
      cancelled = true
    }
  }, [selectedFolderPath, fetchFolder])

  const handleExpandedChange = useCallback(
    (expandedPaths: string[]) => {
      const newlyExpanded = expandedPaths.filter(
        (path) => !expandedRef.current.has(path)
      )

      expandedRef.current = new Set(expandedPaths)
      setExpanded(expandedPaths)

      // Expanding a folder is the moment its contents are needed.
      newlyExpanded.forEach((path) => fetchFolder(path))
    },
    [fetchFolder]
  )

  /**
   * The tree's "Search in this Folder" opens the folder's own page with its search
   * box focused.
   *
   * The header's box is deliberately not involved: it answers for the screen it is
   * on, and a menu item elsewhere on the screen changing its scope was answering a
   * question the reader had not asked there. The folder page is where a reader who
   * opened a folder is already looking.
   */
  useEffect(
    () =>
      onFolderSearch((folderPath) => {
        setSearchParams({ folderPath, search: '1' })
        setSelectedFolderPath(folderPath)
        setSelectedFilePath('')
      }),
    [setSearchParams]
  )

  /** Opens a folder: the URL names it, and the editor stops showing a file. */
  const handleFolderSelect = (folderPath: string) => {
    setSearchParams({ folderPath })
    setSelectedFolderPath(folderPath)
    setSelectedFilePath('')
  }

  const handleSelect = (filePath: string, refreshSideBar?: boolean) => {
    setSearchParams({ filePath })
    setSelectedFilePath(filePath)
    setSelectedFolderPath('')
    if (refreshSideBar) fetchFolder(parentPathOf(filePath), true)
  }

  /**
   * Where the editor opens when Studio is entered without a file.
   *
   * A fresh buffer used to have no path at all: Run injected no `_program`,
   * Save needed a modal before anything could be written, and the explorer
   * showed nothing - a file with no home. Studio now resolves one:
   *
   *   1. the file the user was last in, unless the drive says it is gone;
   *   2. otherwise their default program for the host's first runtime.
   *
   * "The drive says it is gone" means a 404 and nothing else: a check that could
   * not be answered - a refusal, a timeout, a 5xx - is not a deletion, and
   * treating it as one opened the default program over the file the user was
   * last writing.
   *
   * The default program is only ever CREATED. The drive refuses a second POST
   * for an existing file with 409 and that is treated as success, so reopening
   * Studio shows the program instead of replacing it.
   *
   * A refusal - no drive grant, a read-only drive - is not fatal: it is logged
   * and the editor falls back to the unsaved buffer it had before.
   */
  useEffect(() => {
    // Wait for the session: the home path is built from the username.
    if (!username) return

    // The URL wins: opening Studio at a file must not create or replace one.
    // `selectedFilePath` is still empty on the first pass - the search-params
    // effect above has set it as state, not as a render value - so the query
    // string is consulted directly.
    if (
      selectedFilePath ||
      searchParams.get('filePath') ||
      searchParams.get('folderPath') ||
      untitledOwned.current ||
      defaultFileRequested.current
    ) {
      setInitialising(false)

      return
    }

    // Do not invent a runtime while the host information is still loading.
    if (!runTimes.length) {
      setInitialising(false)
      return
    }
    defaultFileRequested.current = true

    let cancelled = false

    /**
     * Whether the folder holding this file lists it.
     *
     * Three answers, not two. A listing that arrives without the file is the
     * drive saying it is not there; a listing that could not be asked for - a
     * refusal, a timeout, a `500` - is a question that went unanswered, and
     * reading that as an absence is what opened the default program over the
     * file the user was last writing.
     *
     * A LISTING rather than a read of the file itself: reading a file that is
     * not there is a 404 the browser logs, and asking for the folder is one
     * request that answers for both paths below.
     */
    const listed = async (
      filePath: string
    ): Promise<'present' | 'absent' | 'unknown'> => {
      const folder = filePath.replace(/\/[^/]+$/, '') || '/'

      try {
        const response = await axios.get('/SASjsApi/drive/fileTree', {
          params: { _folderPath: folder }
        })

        const children = Array.isArray(response.data?.tree?.children)
          ? response.data.tree.children
          : []

        return children.some(
          (child: TreeNode) => child.relativePath === filePath
        )
          ? 'present'
          : 'absent'
      } catch (error: any) {
        return error?.response?.status === 404 ? 'absent' : 'unknown'
      }
    }

    const resolveDefaultFile = async (): Promise<string> => {
      const remembered = recallLastFile(username)

      if (remembered) {
        const presence = await listed(remembered)
        if (cancelled || untitledOwned.current) return ''

        // An unanswered check opens the remembered file anyway: the editor's
        // own read will say what is wrong, and it says it about a path the
        // user recognises rather than about a program they did not ask for.
        if (presence === 'present' || presence === 'unknown') return remembered

        // Gone since it was remembered (deleted, moved, renamed).
        forgetLastFile(username)
      }

      if (cancelled || untitledOwned.current) return ''
      const filePath = homeFilePathFor(username, runTimes[0])

      // Created only when it is not there. Posting regardless and treating the
      // refusal as success works, but it costs a 409 on every visit - a console
      // error beside a screen that behaved perfectly - so the listing above
      // answers the question the refusal was being used to ask.
      if ((await listed(filePath)) === 'present') return filePath
      if (cancelled || untitledOwned.current) return ''

      const formData = new FormData()
      formData.append('file', new Blob([''], { type: 'text/plain' }))
      formData.append('filePath', filePath)

      await axios.post('/SASjsApi/drive/file', formData).catch((err) => {
        // 409: another visit created it between the listing and this write.
        // Open it, never replace it.
        if (err?.response?.status !== 409) throw err
      })

      return filePath
    }

    resolveDefaultFile()
      // The root was read before the home folder existed, so re-read it before
      // pointing the editor at the file: the deep-link walk can only open the
      // ancestors of a path whose top level is already in the tree.
      .then(async (filePath) => {
        if (cancelled || untitledOwned.current || !filePath) return

        await fetchFolder(ROOT_PATH, true)

        if (cancelled || untitledOwned.current) return

        handleSelect(filePath)
        setInitialising(false)
      })
      .catch((err) => {
        console.log(err)
        setInitialising(false)
      })

    // A resolution that finishes after the component has gone - or after another
    // one has opened a file - must not move the editor: that is the same switch
    // by a second route.
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedFilePath, username, searchParams, runTimes])

  const removeFileFromTree = (path: string) => {
    if (treeRef.current) {
      const newTree = JSON.parse(JSON.stringify(treeRef.current)) as TreeNode
      findAndRemoveNode(newTree, newTree, path)
      treeRef.current = newTree
      setDirectoryData(newTree)

      // A deleted folder takes its loaded levels with it, and its parent may now
      // be empty - so let the next visit fetch it again.
      loadedFolders.current.forEach((loaded) => {
        if (loaded === path || loaded.startsWith(`${path}/`))
          loadedFolders.current.delete(loaded)
      })
    }
  }

  const findAndRemoveNode = (
    node: TreeNode,
    parentNode: TreeNode,
    path: string
  ) => {
    if (node.relativePath === path) {
      removeNodeFromParent(parentNode, path)
      // reset selected file path and file path query param
      if (
        node.relativePath === selectedFilePath ||
        selectedFilePath.startsWith(node.relativePath)
      ) {
        // The open file is gone: forget it so the next Studio entry does not
        // try to open a path that no longer exists, and let the default-file
        // effect run again.
        forgetLastFile(username)
        defaultFileRequested.current = false
        setSearchParams({})
      }
      return true
    }
    if (Array.isArray(node.children)) {
      for (let i = 0; i < node.children.length; i++) {
        if (findAndRemoveNode(node.children[i], node, path)) return
      }
    }
  }

  const removeNodeFromParent = (parent: TreeNode, path: string) => {
    const index = parent.children.findIndex(
      (node) => node.relativePath === path
    )
    if (index !== -1) {
      parent.children.splice(index, 1)
    }
  }

  return (
    <Box sx={{ display: 'flex' }}>
      <CssBaseline />
      {/* The explorer is part of the screen, not part of the Code tab: a run
          switches the right-hand pane to the log, and hiding the tree with it
          took the file list away exactly when the user needed it. */}
      {!sideBarCollapsed && (
        <SideBar
          selectedFilePath={selectedFilePath}
          directoryData={directoryData}
          expanded={expanded}
          onExpandedChange={handleExpandedChange}
          handleSelect={handleSelect}
          handleFolderSelect={handleFolderSelect}
          removeFileFromTree={removeFileFromTree}
          refreshFolder={(folderPath: string) => fetchFolder(folderPath, true)}
        />
      )}
      {initialising ? (
        <Box
          sx={{ flexGrow: 1, display: 'flex', justifyContent: 'center', p: 6 }}
          aria-busy="true"
          aria-label="Opening Studio"
        >
          <CircularProgress size={28} />
        </Box>
      ) : (
        <SASjsEditor
          selectedFilePath={selectedFilePath}
          onUntitledEdit={() => {
            untitledOwned.current = true
          }}
          selectedFolderPath={selectedFolderPath}
          folderNode={nodeAt(directoryData, selectedFolderPath)}
          openFolder={handleFolderSelect}
          refreshFolder={(folderPath: string) => fetchFolder(folderPath, true)}
          focusSearch={searchParams.get('search') === '1'}
          setSelectedFilePath={handleSelect}
          tab={tab}
          setTab={setTab}
          sideBarCollapsed={sideBarCollapsed}
          onToggleSideBar={() => setSideBarCollapsed(!sideBarCollapsed)}
        />
      )}
    </Box>
  )
}

export default Studio
