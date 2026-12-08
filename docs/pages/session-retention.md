# Retained Sessions - design

A design, not a shipped feature. It describes what "keep my session" would mean in SASjs Server, the two ways to build it, and which one to build first.

## The problem

Studio runs code with `POST /SASjsApi/code/execute`. Each call takes a session from the pool, runs the program, and the process ends. So every run starts from nothing:

- WORK is empty - a table built in one run is gone in the next;
- `%let` values are gone, including any the user set in an earlier run;
- assigned librefs, filenames, options, `ods` destinations and formats are gone;
- `proc fcmp` functions and macros compiled at run time are gone;
- the SAS startup cost (and the `autoexec.sas` compile) is paid again.

That is the right default: a stored program should not inherit another request's state, and a pooled process that has run one program is spent. But it is the wrong behaviour for the way people actually develop. A developer exploring data wants `WORK.orders` to still exist on the second run, and wants `%let region=EMEA;` to still be set.

The ask is a checkbox in Studio - "retain session" - which makes consecutive runs share one SAS session, and there are two plausible ways to do it.

## What a session is today

Worth stating precisely, because the design turns on it.

| Fact | Where it lives |
|---|---|
| A session is one OS process with one folder under `sasjs_root/sessions/<id>` | `SASSessionController.createSession` |
| SAS starts with `-SYSIN code.sas -AUTOEXEC autoexec.sas -WORK <folder> -SASUSER <folder>/sasuser` | `buildSessionArgs` |
| The autoexec deletes the empty `code.sas` and then polls until a file reappears at that path, then `stop`s | `autoExecContent` |
| So a "pending" session is a SAS process parked inside its autoexec, waiting for a SYSIN | `SessionState.pending` |
| Writing `code.sas` releases it; SAS runs that file as its SYSIN and, at end of file, exits | `processProgram`, `runSessionProcess` |
| The program's output goes to `webout.txt`, log to `log.log`, listing to `output.lst` | `ExecutionController.executeProgram` |
| A session is deleted about 15 minutes after creation (`deathTimeStamp`), or `expiresAfterMins` later, and the folder goes with it | `scheduleSessionDestroy` |
| The pool keeps up to three parked sessions warm; `getSession()` claims one and spawns a replacement | `SessionController.getSession` |
| `getSessionForId(id, user, idleMs)` already reuses a named session for the emulated Viya Compute API | `routes/viya/services.ts` |

The last row matters: the concept of a **named, reused, caller-owned session with an idle window** already exists. What does not exist is a local SAS process that survives its first program - which is exactly why the emulated path is fine for JS twins and would hang as soon as it were pointed at a real parked SAS process (that limitation is why this design exists rather than a config flag).

## Option 1 - leave the session alive

One long-lived SAS process runs many programs. State is retained because it is never lost: same process, same WORK, same macro symbol table.

### Mechanics

The parked process has to stop exiting. That means the autoexec must never return to SYSIN: instead of waiting once, it loops, and each iteration runs the program itself.

```
sas -sysin code.sas -autoexec autoexec.sas -work <session> -sasuser <session>/sasuser
  |
  +-- autoexec.sas
        %macro sasjs_session_loop;
          %do %while(1);
            /* wait for run.stdin (a request) or stop.requested (shutdown/expiry) */
            /* %include the program the request staged                       */
            /* write run.done, then loop                                      */
          %end;
        %mend;
        %sasjs_session_loop
```

Because the macro loop never ends, SAS never reaches SYSIN, so the process stays alive. `runSessionProcess` already tracks the pid and start time, so liveness, expiry and shutdown keep working as they do now - the process simply stops finishing.

Per-run files inside the session folder, superseding today's single `code.sas`:

| File | Meaning |
|---|---|
| `run.stdin` | the next program, written create-then-rename as `code.sas` is today |
| `run.ack` | the loop has picked it up (the server can then stop polling for the pickup) |
| `run.done` | that program finished; carries an exit marker (`ok` / `abort` / `error`) |
| `run.<n>.log` | that run's log - the session log is a single file today, and four runs sharing it is not a log |
| `stop.requested` | end the session cleanly (`endsas`) |

Client and server changes:

- `POST /SASjsApi/code/execute` gains `sessionMode: 'fresh' | 'retained'` and, for `retained`, an optional `sessionId`.
- `retained` without an id creates a session and returns its id in the response (`sessionId` is already in `TriggerCodeResponse`); with an id it resumes that session, after checking the caller owns it (the `sessionIds` map is already keyed `user:id`).
- Studio keeps the id in the editor session (not in `localStorage` across logins) and shows the checkbox beside the Run button; unchecking it, or the session expiring, silently falls back to `fresh`.
- The adapter needs nothing for Studio (it talks to the route directly), but a `sasjs.request(..., { sessionMode })` pass-through is the natural public form for app developers.

### What persists, and what must be reset

This is the design's hard part, and it is a policy question rather than a mechanical one.

Retained by the process: WORK tables, macro variables, assigned librefs/filenames, options, titles/footnotes, `ods` state, formats and fcmp functions in WORK/SASUSER catalogs, `sysecho`, open libname engines.

Must be reset or deliberately carried, per run:

1. **`_webout`** - the filename points at `webout.txt` with `mod`; a run that does not truncate it would return the previous run's payload. Each run must re-point `_webout` at a fresh file (or truncate it) before the program starts.
2. **Log** - switch to a per-run log file, because the editor reads one run's log and the executor concatenates runs otherwise.
3. **`%abort` / `errorabort`** - an aborted program ends the whole session today. In a retained session it must end only the run: `options errorabort=off` plus `%abort cancel` handling, and a session that reports itself `failed` while its process still runs.
4. **Leaked WORK** - the point of retaining is that tables persist, so nothing may clear WORK. A session left open for hours will hold whatever it was asked to build; that is the user's choice, and the expiry/lease (below) is what bounds it.
5. **Accidental dependence** - a program that worked because `WORK.orders` happened to exist. The escape hatch is the checkbox, and the log should state, once per run, `NOTE: retained session <id> - WORK and macro variables persist from the previous run`, so a reader is never surprised by state they forgot.

### Lifecycle and safety

- **Ownership**: one session belongs to one account and is used by that account's requests in order. A second concurrent request for a retained session must not share it: return `409` and let the client decide (queue, or run fresh). Sharing one SAS process between two programs is not a feature.
- **Lease/expiry**: reuse `deathTimeStamp` and the `idleMs` mechanism `getSessionForId` already has. Suggested default 30 minutes idle, configurable (`RETAINED_SESSION_IDLE_MINS`), with a hard cap on total life so a session cannot hold a licence seat indefinitely.
- **Shutdown**: `drain()` already ends parked sessions by writing an `endsas` program. For a retained session the same mechanism writes `stop.requested`, and the loop exits - the graceful path stays graceful.
- **Crash**: a retained process that dies leaves `run.stdin` unconsumed. The server sees the pid gone, marks the session `failed` and the caller gets the failure on the next run rather than a hang; the client falls back to `fresh`.
- **Security**: retained state is user data. The session folder is inside the session root and is deleted with it; nothing in the retained state may cross accounts, and the `sessionId` is already unguessable (timestamp + random + epoch). The `js`/`py`/`r` runtimes get nothing from this: their "session" is a process per program by design, and retaining them would be a different feature.
- **Viya runtime**: unchanged. `sasviya` already submits to a compute session that the adapter pools, and `sessionId` is part of the emulated Compute contract.

### Cost

A SAS process per retained editor session, held for as long as the window. On a desktop that is one seat; on a server it is one seat per concurrently retained user, which is the same thing an idle pooled session costs today but without the 15-minute reclaim. That is the number to gate the feature behind (an env-var cap, and `MAX_RETAINED_SESSIONS`), not an argument against it.

## Option 2 - pack up the session state

Keep one process per run. Before the run ends, write the state that matters to the Drive; on the next run, restore it into the fresh process. ("Snapshot" below.)

### What can travel, and how

| State | Capture | Restore |
|---|---|---|
| Global macro variables | `select name, value from dictionary.macros where scope='GLOBAL' and name not in ('SYS...')` - a DATA step writing `name=value` pairs | `%let` per row, generated by the same DATA step |
| WORK tables | `proc copy in=work out=<snapshot libref> memtype=data` (and `memtype=catalog` for fcmp/format catalogs) | `proc copy` back into `work` |
| Assigned librefs | `dictionary.libnames` (`libref`, `path`, `engine`) | `libname <libref> "<path>" <engine>` |
| Assigned filerefs | `dictionary.extfil` | `filename <fileref> "<path>"` |
| Options | `proc optsave out=<snapshot>.options` | `proc optload` |
| Titles/footnotes | `dictionary.titles` / `dictionary.footnotes` | `title`/`footnote` statements |
| Formats, fcmp functions | the catalogs above, plus `library=` formats written to `sasuser` or a snapshot catalog | `options fmtsearch=` / `library=` |

### Why it is not just "dump and restore"

- `dictionary.macros` does not carry a macro variable's **scope chain**, only values. Restoring a local macro variable as global changes what a later `%local` shadowing would do - usually harmless in a top-level program, wrong inside a macro. Restricting to GLOBAL is the honest subset.
- WORK can be large. A 4 GB `WORK.big` should not be copied to the Drive on every run; the snapshot needs a size cap and a statement of what was skipped (`NOTE: 2 tables were too large to keep: ...`), otherwise "retained" becomes "silently partial".
- Some state cannot travel at all: open database connections, `proc sql` remote sessions, datastep `_N_`, in-flight `ods` documents, hash objects, `call symputx` with a scoping macro still on the stack.
- The restore has to happen **after** `autoexec`/system-init but **before** the user program, and the prelude already exists for exactly that ordering (`createSASProgram`).

### Where the snapshot lives

`<drive>/sessions/<id>/state` - a folder the user owns, not a temp folder, so it can survive the process and, if desired, a server restart:

```
/sasjs_root/drive/sessions/<sessionId>/
  snapshot.sas        generated restore program (%let/libname/filename/options/title)
  work/*.sas7bdat     copied WORK members (under the size cap)
  sasuser/            formats and fcmp catalogs
  manifest.json       id, owner, created, last used, counts, what was skipped
```

Writing into the Drive rather than the session folder is what makes the snapshot able to outlive an expiry, and the Drive already has permissions, tree listing and an upload path. It also means a snapshot is inspectable and deletable by the user, which a hidden temp file is not.

### Cost

Every run pays: capture at the end, restore at the start, and the copy cost scales with WORK. For a small development session this is milliseconds. For a data-heavy one it can exceed the SAS startup it was meant to save - which is precisely the case where option 1 wins.

## Comparison

| | Option 1 - live session | Option 2 - snapshot |
|---|---|---|
| State fidelity | complete: it is the same process | a declared subset; big WORK is skipped or slow |
| Per-run overhead | one file write and a poll | copy WORK in and out, restore program |
| Startup cost | paid once per retained session | still paid every run |
| Survives a server restart | no | yes, if the snapshot is on the Drive |
| Survives an expiry | no (the folder goes) | yes, if snapshots outlive sessions |
| Concurrency hazard | one request at a time per session | none: each run has its own process |
| Licence cost | one process held for the window | unchanged (pooled) |
| Implementation size | autoexec loop + per-run files + reset policy | capture/restore SAS program + snapshot lifecycle |
| Failure modes | abort inside the loop, runaway WORK, leaks | silent partial state, scope changes, slow restore |

## Recommendation

Build **option 1** for the Studio checkbox, because the user asking for this is a developer who wants `WORK` and `%let` to survive, and only option 1 delivers that without a copy tax. Build **option 2** after, and independently, as a "session snapshot" the editor can save and load - it is the portable answer for CI, for a shared demo, and for surviving a restart, and it is the only one of the two that can be tested without a SAS licence.

The two compose: option 1 is the transport (a process that stays), option 2 is the checkpoint (state that can leave it). A retained session hitting its expiry can snapshot itself one last time, which is the one place the two meet, and it is optional.

## Delivery plan

1. **Contract first** (`api`): `sessionMode`/`sessionId` on the code route, ownership check, `409` on concurrent use, `409`-free fallback to `fresh` when a retained id is unknown or expired. Tests: a retained run then a fresh run must not see each other's state; an expired id must not 500.
2. **Local SAS loop** (`api`): per-run stdin/ack/done files, per-run log, `_webout` re-point, `errorabort=off` handling, `stop.requested` on drain. Tests with a stand-in process: one session runs two programs and the second sees the first's WORK and macro variables; an `%abort` ends the run and not the session; a shutdown ends the session with `endsas`.
3. **Expiry and caps** (`api`): idle window, total-life cap, `MAX_RETAINED_SESSIONS`, logging on create/reuse/expire.
4. **Studio** (`web`): checkbox beside Run, session id held in the editor, a visible marker (`Retained session - WORK persists`) and a "Forget session" action. Browser test: two runs share state only while checked.
5. **Docs**: this page, plus a Studio page section on what is retained and what is reset.
6. **Snapshot (option 2)**: separate change, gated on the capture/restore tests, shipping as an explicit Save/Load rather than an implicit tax.

## Open questions

- Should the checkbox default to off, or remember the last choice per user (a setting, like `workbench.sideBarCollapsed`)? Leaning: remember it, default off.
- Should a retained session survive a page reload? It costs one process to say yes, and the alternative is a user who reloads and silently loses `WORK`. Leaning: yes, within the idle window, keyed by user.
- Is 30 minutes the right idle default, or should it match `expiresAfterMins` at 15 to reuse one number? Leaning: 30 for retained, because a human thinking time is different from a poller reading output.
- Does a retained session show up in the session list and diagnostics like a pooled one? It should - an operator needs to see who is holding a seat - and `GET /SASjsApi/session/{id}` already serves that shape.
