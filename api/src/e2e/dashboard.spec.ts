/**
 * Browser test of the landing page and the Apps tab.
 *
 * Three things a unit test cannot see:
 *
 *   - the Apps tab is where apps live now, and the home page says who you are
 *     and what you were doing rather than listing everything;
 *   - opening an app and opening a file are recorded, so the dashboard knows
 *     about them on return - the wiring, not just the rendering;
 *   - the tab underline follows the route. It fell back to Home on a tabbed
 *     route the header's list did not include, which looked to a reader like a
 *     broken tab rather than a missing entry.
 *
 * Navigation here is mostly by URL with the underline asserted, rather than by
 * clicking every tab: the underline is what the bug was, and a click on a tab
 * whose label MUI renders in capitals is a locator question that says nothing
 * about the behaviour. One tab is clicked for real, to prove the tab works.
 */
import path from 'path'
import { mkdirSync, writeFileSync } from 'fs'
import { Express } from 'express'
import mongoose, { Mongoose } from 'mongoose'
import { MongoMemoryServer } from 'mongodb-memory-server'
import { Browser, Page, chromium } from 'playwright'
import { requireWebBuild } from './fixture'
import { createFile, fileExists } from '@sasjs/utils'
import {
  appStreamService,
  getFilesFolder,
  refreshAppStreamIndex,
  RunTimeType,
  sysInitCompiledPath
} from '../utils/'
import { UserController } from '../controllers/'

const screenshotDir =
  process.env.E2E_SCREENSHOT_DIR ?? path.join(__dirname, 'screenshots')

const user = {
  displayName: 'Dashboard User',
  // Lowercase alphanumeric, at most 16 characters (usernameSchema).
  username: 'dashuser',
  password: '87654321',
  isAdmin: true,
  isActive: true
}

const NEW_PASSWORD = 'newpass123'

describe('Home dashboard and Apps tab', () => {
  let con: Mongoose
  let mongoServer: MongoMemoryServer
  let server: ReturnType<Express['listen']>
  let browser: Browser
  let baseUrl: () => string
  /**
   * The URL the tile carries, and the id URL that still opens the app.
   *
   * The tile links to the readable form when one app holds the name (it does
   * here), and the id form remains valid - the id is what a redeploy keeps, so a
   * link shared before a rename still opens the app. Both are asserted, because
   * "linkable by id and by name" is the promise this screen makes.
   */
  let appUrl: string
  let appIdUrl: string

  /** The name the fixture app is published under, which is its readable URL. */
  const APP_NAME = 'Dashdemo'

  /** Publishes the demo app through the service the Admin screen uses. */
  const publishDemoApp = async () => {
    const entry = await appStreamService().publish({
      appLoc: '/Public/dashdemo',
      streamWebFolder: 'web',
      name: APP_NAME
    })

    await refreshAppStreamIndex()

    appUrl = `/app/${APP_NAME}/`
    appIdUrl = `/app/${entry.id}/`
  }

  beforeAll(async () => {
    if (!(await fileExists(sysInitCompiledPath))) {
      await createFile(sysInitCompiledPath, '')
    }

    mkdirSync(screenshotDir, { recursive: true })

    requireWebBuild()

    mongoServer = await MongoMemoryServer.create()
    process.env.DB_CONNECT = mongoServer.getUri()

    const app = (await import('../app')).default
    con = await mongoose.connect(mongoServer.getUri())

    await new UserController().createUser(user)

    // Test mode skips the normal process runtime initialization. Match this
    // suite's JS-only host rather than reporting no runtimes to the browser.
    process.runTimes = [RunTimeType.JS]
    process.nodeLoc = process.execPath

    server = (await app).listen(0)
    baseUrl = () => `http://localhost:${(server.address() as any).port}`

    // One published app, so the Apps tab has something to list, toggle, open and
    // unpublish - published through the service the Admin screen calls, so the
    // registry entry and the served folder are the real pair.
    const deployment = path.join(
      getFilesFolder(),
      'Public',
      'dashdemo',
      'services',
      'web'
    )
    mkdirSync(deployment, { recursive: true })
    writeFileSync(
      path.join(deployment, 'index.html'),
      '<!doctype html><title>Dashdemo</title><h1>Dashdemo</h1>'
    )
    await publishDemoApp()

    browser = await chromium.launch(
      process.env.CHROMIUM_PATH
        ? { executablePath: process.env.CHROMIUM_PATH }
        : {}
    )
  }, 120000)

  afterAll(async () => {
    await browser?.close()
    server?.close()
    await con?.connection.dropDatabase()
    await con?.connection.close()
    await mongoServer?.stop()
  }, 60000)

  /**
   * The label of the selected tab, lowercased: MUI renders tab text in capitals,
   * so the comparison is on the word rather than on the styling.
   */
  const selectedTab = async (page: Page): Promise<string> =>
    (
      await page
        .locator('[role="tab"][aria-selected="true"]')
        .first()
        .innerText()
    )
      .trim()
      .toLowerCase()

  it('lands on a dashboard, records what was opened, and clears it', async () => {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 900 }
    })
    const page = await context.newPage()

    await page.goto(baseUrl())
    await page.waitForSelector('#username', { timeout: 30000 })
    await page.fill('#username', user.username)
    await page.fill('#password', user.password)
    await page.click('form button[type="submit"]')

    // First sign-in sets a new password.
    await page.waitForSelector('text=STUDIO', { timeout: 30000 })
    await page.getByLabel('Current Password').fill(user.password)
    await page.getByLabel('New Password').fill(NEW_PASSWORD)
    await page.click('form button[type="submit"]')

    // The landing page is the dashboard: a welcome, and two empty lists that
    // say what would fill them.
    await page.waitForSelector(`text=Welcome, ${user.displayName}`, {
      timeout: 30000
    })
    expect(await selectedTab(page)).toBe('home')
    expect(await page.getByText('Apps you open appear here.').count()).toBe(1)
    expect(
      await page.getByText('Files you open in Studio appear here.').count()
    ).toBe(1)

    // The banner names the screens it describes, and each name is the way there.
    // Clicked rather than navigated to, so a link pointing at the wrong route
    // fails here instead of shipping. The paragraph is found by its test id, not
    // by its copy: the wording differs between the two hosts (this suite renders
    // the server's), and a reworded sentence must not turn a broken link into a
    // locator timeout. `waitForURL` is the assertion - the tab underline is not,
    // because the Studio tab only exists on a host that offers a run time for it.
    const banner = page.getByTestId('dashboard-banner')

    await banner.getByRole('link', { name: 'Studio' }).click()
    await page.waitForURL(/\/studio/, { timeout: 30000 })

    await page.goBack()
    await page.waitForSelector('text=Apps you open appear here.', {
      timeout: 30000
    })

    // Apps live on their own tab now - clicked, not navigated to, so the tab is
    // known to work. It lists published apps and nothing else: Studio and the
    // API explorer are header tabs on every screen.
    await page.click('[role="tablist"] a[href="/apps"]')
    // The tile is found by its title, not by its href: the href is what this
    // test is about, so a selector that encodes the expected spelling turns a
    // wrong URL into a 30-second timeout instead of an assertion naming both
    // values. Read `appUrl` each time rather than capturing it once - an
    // unpublish takes the app's id with it, so publishing it again mints a new
    // one and the id form moves.
    const appTile = () => page.locator('a', { hasText: APP_NAME })
    const appRow = page.locator('.MuiListItemButton-root', {
      hasText: APP_NAME
    })

    await appTile().first().waitFor({ timeout: 30000 })

    // The tile opens the readable URL, and the id URL opens the same app: one
    // address survives a rename, the other is what a person shares.
    expect(await appTile().first().getAttribute('href')).toBe(appUrl)
    const byId = await page.request.get(`${baseUrl()}${appIdUrl}`)
    expect(byId.status()).toBe(200)

    expect(await selectedTab(page)).toBe('apps')
    expect(page.url()).toContain('/apps')
    expect(await page.getByText('Run ad hoc code').count()).toBe(0)

    // Two views of the same list, and the choice is remembered. A tile is a
    // Paper inside the app's link; a list row is not, so the paper's presence is
    // what tells the two apart.
    const tiles = () =>
      page.locator('a', { hasText: APP_NAME }).locator('.MuiPaper-root')

    await page.getByRole('button', { name: 'List view' }).click()
    await appRow.first().waitFor({ timeout: 30000 })
    expect(await tiles().count()).toBe(0)

    await page.reload()
    await appRow.first().waitFor({ timeout: 30000 })
    expect(await tiles().count()).toBe(0)

    await page.screenshot({
      path: path.join(screenshotDir, 'apps-list.png')
    })

    // The row states the server's publish date, which is the registry's own
    // record rather than this browser's first sight of the app.
    // The locale decides whether the day or the month comes first, so the date's
    // shape is asserted, not its order.
    expect(
      await page
        .getByText(
          /published (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec|\d)/
        )
        .count()
    ).toBeGreaterThan(0)

    // The bin on the row unpublishes, and the dialog says what goes with it and
    // what does not, because the listing does not say which shape an app is.
    await page
      .getByRole('button', { name: 'Unpublish Dashdemo', exact: true })
      .click()
    await page.waitForSelector('text=Unpublish Dashdemo?', { timeout: 30000 })
    expect(await page.getByText('apps/Dashdemo').count()).toBe(1)
    await page.getByRole('button', { name: 'Unpublish', exact: true }).click()
    await page.waitForSelector('text=No apps are published', { timeout: 30000 })

    // Publishing it again brings it back: this fixture is the older shape, whose
    // files stay where its deployment put them.
    await publishDemoApp()
    await page.reload()
    await appRow.first().waitFor({ timeout: 30000 })

    await page.getByRole('button', { name: 'Grid view' }).click()
    await tiles().first().waitFor({ timeout: 30000 })

    // Opening an app is recorded. A row opens a tab, as a tile does.
    const popupPromise = context.waitForEvent('page')
    await appTile().first().click()
    const popup = await popupPromise
    await popup.waitForLoadState('domcontentloaded')
    expect(popup.url()).toContain(appUrl)
    await popup.close()

    // A file opened in Studio is recorded the same way; the Studio tab in the
    // header is the path to it now. This host reports JS as its first runtime.
    await page.goto(`${baseUrl()}/studio`)
    await page.waitForSelector('text=STUDIO', { timeout: 30000 })
    const defaultPath = '/home/dashuser/program.js'
    await page.waitForURL(
      (url) => url.searchParams.get('filePath') === defaultPath,
      {
        timeout: 30000
      }
    )
    // URL selection happens before the effect that records recent files.
    await page.waitForFunction(
      (expected) => {
        const files = JSON.parse(
          localStorage.getItem('sasjs-dashboard:files:dashuser') || '[]'
        )
        return files.some((file: { path: string }) => file.path === expected)
      },
      defaultPath,
      { timeout: 30000 }
    )

    await page.goto(`${baseUrl()}/`)
    await page.waitForSelector('text=Recently used apps', { timeout: 30000 })

    expect(await page.getByText('Dashdemo').count()).toBeGreaterThan(0)
    await page
      .getByText(defaultPath, { exact: true })
      .waitFor({ timeout: 30000 })
    expect(await page.getByText(defaultPath, { exact: true }).count()).toBe(1)

    await page.screenshot({ path: path.join(screenshotDir, 'dashboard.png') })

    // The Docs and API tabs are links to pages the server serves, not screens of
    // the app, so there is no underline to assert: the target is what has to be
    // right.
    expect(await page.locator('[role="tablist"] a[href="/docs"]').count()).toBe(
      1
    )
    expect(await page.locator('[role="tablist"] a[href="/api"]').count()).toBe(
      1
    )

    // Clearing the history empties both lists.
    await page.goto(`${baseUrl()}/`)
    await page.waitForSelector('text=Recently used apps', { timeout: 30000 })
    await page
      .getByRole('button', { name: "Clear this browser's history" })
      .click()

    await page.waitForSelector('text=Apps you open appear here.', {
      timeout: 30000
    })
    expect(
      await page.getByText('Files you open in Studio appear here.').count()
    ).toBe(1)

    await context.close()
  }, 180000)

  it('describes a browser host when the page says it is one', async () => {
    // A browser host states what it is in the document it builds - the mock
    // site's loader injects `<meta name="sasjs-host" content="browser">`. The
    // server does not, so the page says it is talking to the server. Here the
    // document is served as a browser host would serve it, which is the whole
    // difference the intro has to explain.
    const context = await browser.newContext({
      viewport: { width: 1280, height: 900 }
    })

    await context.route(`${baseUrl()}/`, async (route) => {
      const response = await route.fetch()
      const html = await response.text()

      await route.fulfill({
        status: 200,
        contentType: 'text/html',
        body: html.replace(
          '</head>',
          '<meta name="sasjs-host" content="browser" /></head>'
        )
      })
    })

    const page = await context.newPage()

    await page.goto(baseUrl())
    await page.waitForSelector('#username', { timeout: 30000 })
    await page.fill('#username', user.username)
    await page.fill('#password', NEW_PASSWORD)
    await page.click('form button[type="submit"]')

    await page.waitForSelector('text=running in this browser', {
      timeout: 30000
    })

    expect(await page.getByText('The server process').count()).toBe(0)
    expect(await page.getByText('A service worker in this page').count()).toBe(
      1
    )

    // This wording is the one the demo site renders, and it names five screens.
    // One of them is clicked: a `to` that points elsewhere fails here rather than
    // on the published site. 'the apps' is the label to pick - the paragraph
    // carries two Studio links, so a click by that name would be ambiguous.
    const banner = page.getByTestId('dashboard-banner')

    await banner.getByRole('link', { name: 'the apps' }).click()
    await page.waitForURL(/\/apps/, { timeout: 30000 })

    await page.goBack()
    await page.waitForSelector('text=running in this browser', {
      timeout: 30000
    })

    // The wipe control exists where there is something to wipe, and it asks
    // first. The cancel path is taken on purpose: the suite must not wipe the
    // state the rest of it has just built up.
    const wipe = page.getByTestId('wipe-site')

    expect(await wipe.count()).toBe(1)

    await wipe.click()

    const confirmation = page.getByRole('heading', {
      name: "Wipe this browser's copy of the site?"
    })

    await confirmation.waitFor({ timeout: 30000 })

    await page.getByRole('button', { name: 'Cancel' }).click()
    await confirmation.waitFor({ state: 'detached', timeout: 30000 })

    await page.screenshot({
      path: path.join(screenshotDir, 'dashboard-browser-host.png')
    })
    await context.close()
  }, 120000)

  it('says it is talking to the server when the page carries no such statement', async () => {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 900 }
    })
    const page = await context.newPage()

    await page.goto(baseUrl())
    await page.waitForSelector('#username', { timeout: 30000 })
    await page.fill('#username', user.username)
    await page.fill('#password', NEW_PASSWORD)
    await page.click('form button[type="submit"]')

    await page.waitForSelector('text=You are talking to', { timeout: 30000 })

    expect(
      await page.getByText('The server process', { exact: true }).count()
    ).toBe(1)

    // Nothing to wipe on a server: the answer does not come from the browser, so
    // offering the button there would be a reload with a misleading name.
    expect(await page.getByTestId('wipe-site').count()).toBe(0)

    await context.close()
  }, 120000)
})
