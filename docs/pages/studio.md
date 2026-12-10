---
layout: article
title: Studio
description: SASjs Studio is an executor and log/results manager for SAS and JS code
---

# SASjs Studio

Run SAS or JS code in a single interface! Just select your preferred runtime from the dropdown next to the running man.

<video controls autoplay loop muted playsinline width="1000" height="646">
  <source src="../img/studio-demo.webm" type="video/webm">
  <source src="../img/studio-demo.mp4" type="video/mp4">
  Running code in SASjs Studio, and switching runtime.
</video>

The running man runs the code - the selection when there is one, otherwise the whole buffer - and Ctrl+Enter does the same from the keyboard.

Untitled drafts are stored in this browser, not on the drive. Save important work to the drive.

## Saving

The disk icon above the editor saves the file, as does Ctrl+S. When the editor holds changes the drive does not have yet, a blue dot sits on the disk. Saving clears it. While the file matches what the drive holds the disk is greyed out, so a click on it always has something to do. While a save runs the disk shows a spinner instead, because with **Format On Save** on the file is laid out first, and the formatter is a server round trip: a pause with no state of its own reads as a missed keypress.

A rewrite never takes the editor away. When **Format**, **Fix Lint Issues** or Ctrl+S changes the buffer, the result is applied in place and a notice says what happened, with **Review** to show the comparison and **Undo** to put the text back. The comparison opens in a pane beside the editor, not instead of it, so you can keep typing while it is on screen.

To see the buffer against the last load or save, click the changes icon (the two overlapping sheets in the file menu) or press Ctrl+Shift+D - the shortcut works anywhere in Studio, including inside the editor. The comparison follows your edits as you type, and the shortcut again - or **Close diff** - puts it away. A file with nothing unsaved has nothing to compare, and both the button and the shortcut say so rather than opening an empty pane.

A JSON file that is minified - one line with no spaces between the tokens - opens indented, so a generated config reads as a document rather than one long line. The editor only re-indents text it can reproduce character for character, so a one-line file with its own spacing, or one that already carries indentation, opens exactly as it is stored. The file on the drive keeps its bytes either way until it is saved.

## Finding a file

The search box in the header searches the drive while you are in Studio. A file's own name is matched first and the folders above it second, so `orders` finds `orders.sas` wherever it lives, and `demo/services` finds what that folder holds. Choosing a result opens it in the editor at its own address - `/studio?filePath=%2FPublic%2Fdemo%2Forders.csv` - which is the form a deep link, a reload and the back button already use. Ctrl+K puts the cursor in the box.

The drive is read one folder at a time, so the first search in a page session walks it: a moment on a large drive, during which the box says it is searching. The list is then kept until the page is reloaded, so reload to include files created after the walk.

A folder is searched from its own page, not from the header. Right-click it in the tree and choose **Search in this Folder**: that opens the folder - see **A folder** below - with the cursor already in its search box. The box searches descendant folder and file names and the text inside files, so `orders` finds a file called `orders.sas` first and then the `%include "orders";` at line 2 of `run.sas`. A folder-name result opens that folder, including when it is empty; a file or text result opens the file in the editor. The header's box is left alone: it answers for the screen it is on, and a folder's contents are something the reader asks the folder for.

Reading the bodies costs one request per file, and the drive answers that request with the whole file: a folder search asks for at most 200 text files and downloads each of them in full, then searches the first 256 KB of it and holds about 4 MB of text in all. When one of those limits left part of the folder unread it says so beneath the results. Pictures, SAS datasets, spreadsheets, documents, archives and `.csv` tables are not read at all. A folder is read once while its page is open, so a second query there answers at once.

## A folder

Clicking a folder's NAME in the tree - rather than its chevron - opens that folder at its own address, `/studio?folderPath=%2FPublic%2Fdemo`, which is a link you can send to someone. The page names where you are as a trail of crumbs you can click back along, and summarises the level the tree has already read: how many files and folders it holds, and when anything in it last changed. Sizes appear when the drive reports them; this build's tree does not, so there is no size column and no total rather than a total that counted only some of the files.

Below the summary is the listing - folders first, then files, each with the dates the drive reported, created and last modified. A row opens what it names: a file in the editor, a folder in this page. The listing stands down while a search is being answered, because the search covers the folders under this one: its results replace the level's rows rather than sitting beside them.

The search box at the top of the page is the folder's own, and it is the page's only one: it searches descendant folders and files by name **and** the text inside files, and it is where the cursor lands when **Search in this Folder** brought you here. Two characters is the shortest query, as in the header's box; clearing it puts the listing back.

## Linting and formatting

SAS code is linted as you edit, about half a second after you stop typing, including changes you have not saved yet. Nothing is executed to do it.

The rules come from a `.sasjslint` file - the same file `sasjs lint` reads in a project, and the same set of options. A file in the drive gets the rules from the **nearest** `.sasjslint` at or above its folder, so a folder carries its own rules for everything beneath it, and the one at the drive root (`/.sasjslint`) is the default for everything else, including an untitled buffer. The file is ordinary content on the drive: edit it in the tree and the next lint uses the new rules, with no reload and no restart.

Findings appear above the editor as a count. Expanding it lists each finding, and clicking one moves the editor to that line. Nothing is shown when the buffer is clean.

Two buttons in the file menu rewrite the buffer, because they are two different jobs. **Fix Lint Issues** (the wand) runs the fixes pass on its own - among the changes it makes are trailing spaces, line endings, the Doxygen header, the wrapping a line over the length limit gets, and the removal of macro declarations a header lists but the file never invokes. **Format** (the alignment icon) lays the program out first - statement breaks, indentation and the boundaries between macro calls - and then runs that same fixes pass over the layout, which is a bigger change, so it is a separate click. What the fixes pass leaves alone is reported and left to you: a tab used for indentation, or a line it cannot break. **Format** re-indents that line with spaces, so the tab finding goes, and splits an over-long line after its keyword - which can still leave it over the limit, and so still a finding.

**Format On Save** in Settings > Editor is off by default. Turn it on to lay out SAS files when saving, the same as the **Format** button; the result is announced in a notice with Review and Undo. A previously saved preference is retained. All of these take the `.sasjslint` for the file's folder, so a project's indentation, header and naming conventions travel with its content.

## Clipboard

Pasting is a keyboard action - Ctrl+V, or Paste in the editor's own menu. A paste that follows a right or middle click on the code is ignored, so text cannot appear in the program from a mouse gesture. The keyboard is never suppressed: the key press clears that guard before the paste it produces, so Ctrl+V works as usual.

## Retained sessions

By default, each execution uses a clean session. On a supported Unix server, select a configured SAS or JS runtime and turn on **Retain session** to keep state between submissions. The first Run opens a session for this browser tab. Output streams into the log asynchronously; there is no per-run completion signal, and Run remains available.

A session ends if its process exits, the server shuts down, you click **End**, use **Terminate session** in the header, turn Retain off, or switch runtimes. Closing or reloading the tab, logging out, or losing the connection also ends it; there is no reconnect or resume. Navigating between pages in the same tab does not end it. When Studio receives an ended event, it writes the reason to the log. If Retain is still on, the next Run starts a new session. With Retain off, Run uses the ordinary clean-session execution.

A session also ends after **30 minutes of inactivity**: no code submitted and no process output. A long-running step that keeps writing output remains active, but one that produces no output for 30 minutes times out even if it is still executing.

Server-mode live sessions recheck login, user and execute permission approximately every five seconds after a completed check, as well as for each submission. Revocation or an authorization-store error closes the connection and stops its process; a check stalled for 15 seconds also closes it. This is not atomic revocation: output or an already-authorized submission can run until a check observes the change, and checks across the session and permission stores can race with changes. When another component also registers an upgrade listener, it must reject its own unmatched paths; Node provides no way for this handler to know whether another listener claimed a socket.

Every retained session - whether opened from Studio over WebSocket or created directly over HTTP - is tracked in one UUID-keyed session manager bound to the user who created it and sharing the same 30-minute inactivity timeout. API clients can manage sessions with a bearer token or session cookie: `GET /SASjsApi/code/sessions` lists the caller's sessions, `POST /SASjsApi/code/sessions` creates a session and returns a `sessionId` UUID, `POST /SASjsApi/code/sessions/{sessionId}/run` writes code to stdin, `GET /SASjsApi/code/sessions/{sessionId}/output` returns buffered log, listing and `_webout` slices from optional character offsets (`logOffset`, `printOffset`, `outOffset`), and `DELETE /SASjsApi/code/sessions/{sessionId}` terminates it. Passing an existing `sessionId` to `POST /SASjsApi/code/retained-session` mints a WebSocket ticket that attaches to that session, replays buffered output and streams live updates without terminating it when the socket disconnects.

## SAS specific

In a retained SAS session, WORK tables, macro variables, librefs and options remain available to subsequent submissions. The server does not automatically update `_program` for each retained submission; set it explicitly in your SAS code if needed. The log appends as output arrives, with listing and `_webout` shown separately. An ERROR or ABORT in the log alone does not end the session.

Every session also has the [SASjs core](https://core.sasjs.io) macros on its `SASAUTOS` path, so they can be called without a `%include`. They are editable in the Drive at `/sasautos`, subject to ordinary Drive permissions. On every server startup, bundled macro files (including `webout.sas`) are overwritten with the shipped versions; other files in the folder are left unchanged. A macro that a later release stops shipping is not removed: it stays in the folder, and on the `SASAUTOS` path, until it is deleted. Changes to macros can affect programs run by other users, so restrict write access appropriately.

Other than that, everything works as you would expect. The log is sent to the log window, and the WEBOUT page contains any content sent to the _webout fileref.

## JS specific

For ordinary one-shot JS execution, `console.log()` goes to the log window and content assigned to `_webout` goes to the webout page.

Retained JS is a Node interactive REPL, not one-shot file execution. Declarations and other state persist between submissions; Node handles multiline input and may wait for it to be completed. Prompts, expression results, errors and stdout/stderr appear in the log, including asynchronous output. There are no product-injected completion markers. Unlike one-shot JS, the REPL has no `_webout` output or SASjs automatic bindings such as `webout()` and request variables.

Retained JS can execute arbitrary host code with the server process's privileges; it is not a sandbox. Enable it only for trusted users.

## Launch Mode

The launch icon opens the program in a new window (or tab), as a fresh execution of the file on the drive:

`/SASjsApi/stp/execute?_program=/Public/subfolder/someprog.sas`

Save the file first: the URL names the file on the drive, not the buffer in the editor, so an unsaved change is not part of what runs. The response is the program's own output, which makes the URL usable from a bookmark, a scheduler or another application.
