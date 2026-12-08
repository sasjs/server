# CONTRIBUTING

Contributions are very welcome!  Feel free to raise an issue or start a discussion, for help in getting started.

The app is deployed as a standalone executable or as a NodeJS process.

## Git hooks

The repo ships its own git hooks in [`.git-hooks/`](../.git-hooks):

- `pre-commit` - scans staged changes for secrets with gitleaks, and blocks a commit that would add 2MB or more of new blobs
- `commit-msg` - verifies the commit message follows the [Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/#summary) standard

The repo `.npmrc` sets `ignore-scripts=true`, so the `prepare` script that would normally set `core.hooksPath` during `npm i` never runs. After cloning (or if your commits are not being checked), activate the hooks with a one-time command, run from the repo root:

```bash
git config core.hooksPath ./.git-hooks
```

The pre-commit hook runs the gitleaks binary provided by the root `@nogoo9/gitleaks` devDependency, so make sure `npm i` has run in the repo root - not just in `api/` or `web/` - before your first commit.

## Configuration

Configuration is made using `.env` files (per [README.md](https://github.com/sasjs/server#env-var-configuration) settings), _except_ for one case, when running in NodeJS in production - in which case the path to the SAS executable is made in the `configuration` section of `package.json`.

The `.env` file should be created in the location(s) below.  Each folder contains a `.env.example` file that may be adjusted and renamed.

* `api/.env` - this is the primary file used in NodeJS deploys
* `web/.env` - this file is only necessary in NodeJS when running `web` and `api` seperately (on different ports).

The server is configured by environment variables rather than by a file on disk. The ones it reads are listed in the [README](../README.md).

Everything is driven by two processes: the API in `api/` and the web client in `web/`. `npm run build` in `api/` compiles the server and copies the built web bundle into its own tree, so one process serves both.

For single-user work with no database, run the executable (or `npx @sasjs/server`) with `MODE=desktop`.

## Using NodeJS:

Be sure to use v16 or above, and to set your environment variables in the relevant `.env` file(s) - else defaults will be used.

### NodeJS Development Mode

SASjs Server is split between an API server (serving REST requests) and a WEB Server (everything else).  These can be run together, or on seperate ports.

The first API start downloads the SAS_PACKAGES macros and caches them in `api/.sasautos-download`; later starts reinstall them from that cache, because every start rebuilds `api/sas/sasautos` from `@sasjs/core`. To re-fetch the macros - to replace a cache that was edited, or to check the download still works - run `npm run downloadMacros -- --force` from `api/`; a build does that automatically before it starts.

**Every build takes the newest upstream SAS_PACKAGES tag.** `downloadMacros` (run by `prebuild`, so by `npm run build` and `npm run exe`) resolves the highest date-shaped tag with `git ls-remote`, downloads that archive from codeload, and checks every macro against the tag's tree - so a binary, a pull request or a local install carries the macros as upstream has them, without anyone editing a constant. What it resolved is written to `api/.sas-packages-resolved.json`, into `BUILD_INFO`, onto the release page and into `GET /SASjsApi/admin/diagnostics`.

The pins are the reproducible path, not the default: `@sasjs/core` in `api/package.json` and `SAS_PACKAGES_RELEASE` with `SAS_PACKAGES_RELEASE_SHA256` in `api/scripts/downloadMacros.ts`. Set `SASJS_SAS_PACKAGES_PINNED=1` for a build that must not depend on a tag published today, and note that the pin is also the automatic fallback when the tag cannot be listed or verified - the build then records `pinned-fallback` and the reason rather than failing. `@sasjs/core` is still an exact dependency, so the release workflow is what installs the newest one for a release build. Bump the SAS_PACKAGES pin only to move the fallback, with the checksum from `sha256sum` of `https://codeload.github.com/yabwon/SAS_PACKAGES/zip/refs/tags/<tag>`; the script fails naming both hashes if only one is updated.

### NodeJS Dev - Single Port

Here the environment variables should be configured under `api.env`.  Then:

```
cd ./web && npm i && npm build
cd ../api && npm i && npm start
```

### NodeJS Dev - Seperate Ports

Set the backend variables in `api/.env` and the frontend variables in `web/.env`. Then:

#### API server
```
cd api
npm install
npm start
```

#### Web Server 

```
cd web
npm install
npm start
```

#### NodeJS Production Mode

Update the `.env` file in the *api* folder.  Then:

```
npm run server
```

This will install/build `web` and install `api`, then start prod server.


## Executables

In order to generate the final executables:

```
cd ./web && npm i && npm build && cd ../
cd ./api && npm i && npm run exe
```

This will install/build web app and install/create executables of sasjs server at root `./executables`

## Releases

To cut a release, run `npm run release` on the main branch, then push the tags (per the console log link)
