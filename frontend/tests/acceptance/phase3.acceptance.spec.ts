/**
 * Phase 3 manual visual acceptance: the whole document-management workflow, slowly, in a
 * visible browser, with a human watching.
 *
 * This is **not** an addition to the automated suite. `npm run test:e2e` is unchanged and
 * still runs headless in seconds. This run exists for one reason the automated tests
 * cannot serve: a person needs to *see* the application work, and in particular needs to
 * see whether a PDF is actually painted inside the preview modal — which
 * docs/document-management.md lists as outstanding manual verification, because headless
 * Chromium has no PDF viewer and so can neither confirm nor deny it.
 *
 * Rules this file keeps to:
 *
 *  - **Observation pauses never stand in for assertions.** Every step asserts with
 *    `expect`/auto-waiting locators first; `observe()` is called only *after* the state is
 *    already proven, purely so the human eye can catch up. Removing every `observe()` call
 *    would leave the test just as rigorous, only unwatchable.
 *  - **Isolation is inherited, not reinvented**: the e2e `globalSetup` builds the
 *    throwaway database, the throwaway storage directory and the test-only backend.
 *  - **No real credentials.** Accounts are generated per run by `newAccount()`.
 */
import { expect, test, type Locator, type Page } from '@playwright/test'
import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  documentCard,
  fakePdfUpload,
  newAccount,
  pdfUpload,
  registerAndLogIn,
  registerThrough,
  submitLogin,
  expectSignedIn,
  expectSignedOut,
  uploadFiles,
} from '../e2e/fixtures'
import { PREVIEW_PAGES, readablePdfUpload } from './readable-pdf'

// --------------------------------------------------------------------------------------
// Watching aids
// --------------------------------------------------------------------------------------

const HERE = dirname(fileURLToPath(import.meta.url))
/**
 * Checkpoint screenshots, in their own gitignored directory **outside** `test-results/`.
 *
 * Not under `test-results/` at any depth. Playwright empties a config's `outputDir` when a
 * run starts, and the standard suite leaves `outputDir` at its default of `test-results/`
 * — which clears the whole tree. So both `test-results/acceptance-screenshots/` (a
 * sibling) and `test-results/acceptance/screenshots/` (nested inside this config's own
 * `outputDir`) were deleted by any `npm run test:e2e`, including one started afterwards to
 * check something unrelated. Measured, not assumed: 22 screenshots became 0 after a
 * six-test e2e run.
 *
 * These exist for a human to look at *after* the run finishes, possibly much later, so
 * another suite deleting them defeats their entire purpose. A separate top-level directory
 * is the only placement no Playwright config will clean.
 */
const SHOT_DIR = join(HERE, '..', '..', 'acceptance-screenshots')

/** How long to hold still after a major operation, so the result can be read on screen. */
const OBSERVE_MS = Number(process.env.ACCEPTANCE_OBSERVE_MS ?? 3000)

let shotIndex = 0

function say(message: string): void {
  console.log(`\n  ▶ ${message}`)
}

function note(message: string): void {
  console.log(`      · ${message}`)
}

/**
 * Hold the browser still so a human can look at what was just asserted.
 *
 * Deliberately dumb: a fixed wait, never a substitute for waiting on a condition. It is
 * always called *after* the assertions for a step have already passed, so the state it
 * shows is a state the test has proven — not one it is hoping for.
 */
async function observe(page: Page, what: string): Promise<void> {
  note(`observing: ${what} (${OBSERVE_MS} ms)`)
  await page.waitForTimeout(OBSERVE_MS)
}

/** A numbered checkpoint screenshot, with password fields masked. */
async function checkpoint(page: Page, name: string): Promise<string> {
  shotIndex += 1
  const file = join(SHOT_DIR, `${String(shotIndex).padStart(2, '0')}-${name}.png`)
  await page.screenshot({
    path: file,
    fullPage: false,
    // Nothing secret is ever typed on screen, but masking the password field keeps even a
    // mistyped-into-the-wrong-box value out of the recordings.
    mask: [page.locator('input[type="password"]')],
    maskColor: '#334155',
  })
  note(`screenshot: ${file}`)
  return file
}

// --------------------------------------------------------------------------------------
// The acceptance run
// --------------------------------------------------------------------------------------

test.describe.configure({ mode: 'serial' })

test('Phase 3 visual acceptance: the complete document workflow', async ({ page, browser }, testInfo) => {
  mkdirSync(SHOT_DIR, { recursive: true })

  const account = newAccount('acceptance')
  const channel = testInfo.project.use.channel ?? 'chromium (bundled)'

  console.log('\n' + '='.repeat(78))
  console.log('  PHASE 3 — VISUAL ACCEPTANCE RUN')
  console.log('='.repeat(78))
  note(`browser channel: ${channel}`)
  note(`viewport: 1440x900, slow motion is set in playwright.acceptance.config.ts`)
  note(`observation delay after major operations: ${OBSERVE_MS} ms`)
  note(`test account for this run: ${account.email}`)
  note('isolated database, isolated storage, generated password — no development data is used')

  // ---------------------------------------------------------------- 1. open the app
  await test.step('1. Open the application', async () => {
    say('Opening the application and checking it loads signed out.')
    await page.goto('/')
    await expectSignedOut(page)
    await expect(page.getByRole('button', { name: 'Log in' })).toBeVisible()
    await checkpoint(page, 'app-loaded')
    await observe(page, 'the signed-out login screen')
  })

  // ---------------------------------------------------------------- 2. register
  await test.step('2. Register a new test account', async () => {
    say('Registering a brand new account with generated credentials.')
    note(`email: ${account.email}  (password is generated and never shown)`)
    await registerThrough(page, account)
    // registerThrough already asserts the confirmation message.
    await checkpoint(page, 'registered')
    await observe(page, 'the "Account created" confirmation')
  })

  // ---------------------------------------------------------------- 3. log in / out / in
  await test.step('3. Log in, log out, and log in again', async () => {
    say('Logging in for the first time.')
    await submitLogin(page, account.email, account.password)
    await expectSignedIn(page, account)
    await checkpoint(page, 'logged-in')
    await observe(page, 'the signed-in account panel')

    say('Logging out, then logging straight back in to prove the session round-trips.')
    await page.getByRole('button', { name: 'Log out' }).click()
    await expectSignedOut(page)
    await observe(page, 'the signed-out state after logging out')

    await submitLogin(page, account.email, account.password)
    await expectSignedIn(page, account)
    await checkpoint(page, 'logged-in-again')
    await observe(page, 'signed in again after a full log out')
  })

  // ---------------------------------------------------------------- 4. the library
  await test.step('4. Open the document library', async () => {
    say('Checking the document library and its empty state.')
    await expect(page.getByRole('heading', { name: 'My Study Materials' })).toBeVisible()
    await expect(page.getByText(/No documents yet/)).toBeVisible()
    await expect(page.getByText(/50 MB/).first()).toBeVisible()
    await checkpoint(page, 'library-empty')
    await observe(page, 'the empty library, with the 50 MB limit stated up front')
  })

  // ---------------------------------------------------------------- 5. upload the readable PDF
  const previewTitle = 'AI Study Companion Preview Test'
  await test.step('5. Upload a valid multi-page PDF containing readable text', async () => {
    say('Uploading a genuine 3-page PDF whose pages carry large, readable text.')
    for (const [index, pdfPage] of PREVIEW_PAGES.entries()) {
      note(`page ${index + 1}: "${pdfPage.heading}"`)
    }
    await uploadFiles(page, [
      readablePdfUpload(`${previewTitle}.pdf`, PREVIEW_PAGES, 'acceptance-preview'),
    ])

    const card = documentCard(page, previewTitle)
    await expect(card).toBeVisible()
    await checkpoint(page, 'uploaded-readable-pdf')
    await observe(page, 'the uploaded document appearing in the library')
  })

  // ---------------------------------------------------------------- 6. metadata
  await test.step('6. Verify the document metadata', async () => {
    say('Checking the metadata the server derived by actually parsing the PDF.')
    const card = documentCard(page, previewTitle)
    // The page count is the server's own count, not anything the client sent.
    await expect(card).toContainText('3 pages')
    await expect(card).toContainText('Uploaded')
    await expect(card).toContainText(/KB|MB|B\b/)
    note('page count, status and file size all shown — page count came from the server parsing the file')
    await checkpoint(page, 'metadata')
    await observe(page, 'the document metadata: 3 pages, status, size, date')
  })

  // ---------------------------------------------------------------- 7. multiple uploads
  await test.step('7. Upload multiple PDFs at once', async () => {
    say('Selecting three more PDFs in a single selection.')
    await uploadFiles(page, [
      pdfUpload('Algebra Notes.pdf', { pages: 1, marker: 'alg' }),
      pdfUpload('Chemistry Basics.pdf', { pages: 2, marker: 'chem' }),
      pdfUpload('History Timeline.pdf', { pages: 5, marker: 'hist' }),
    ])

    await expect(documentCard(page, 'Algebra Notes')).toBeVisible()
    await expect(documentCard(page, 'Chemistry Basics')).toBeVisible()
    await expect(documentCard(page, 'History Timeline')).toBeVisible()
    await expect(page.getByTestId('document-item')).toHaveCount(4)
    await checkpoint(page, 'multiple-uploads')
    await observe(page, 'four documents now listed')
  })

  // ---------------------------------------------------------------- 8. duplicate rejection
  await test.step('8. Test duplicate rejection', async () => {
    say('Uploading the exact same bytes again under a different filename.')
    note('the server matches on SHA-256 content, so renaming the file must not fool it')
    await uploadFiles(page, [
      { ...pdfUpload('Algebra Notes.pdf', { pages: 1, marker: 'alg' }), name: 'Algebra Copy.pdf' },
    ])

    await expect(page.getByText(/already uploaded/i)).toBeVisible()
    // Rejected, so the library is unchanged.
    await expect(page.getByTestId('document-item')).toHaveCount(4)
    await checkpoint(page, 'duplicate-rejected')
    await observe(page, 'the duplicate rejection message, library still at four documents')
  })

  // ---------------------------------------------------------------- 9. invalid PDF
  await test.step('9. Test invalid PDF rejection', async () => {
    say('Uploading a plain text file that merely claims to be a PDF.')
    await uploadFiles(page, [fakePdfUpload('definitely-a-pdf.pdf')])

    await expect(page.getByText(/not a valid PDF|could not be read/i)).toBeVisible()
    await expect(page.getByTestId('document-item')).toHaveCount(4)
    await checkpoint(page, 'invalid-rejected')
    await observe(page, 'the invalid-file rejection: the name and content type did not fool the server')
  })

  // ---------------------------------------------------------------- 10. upload queue
  await test.step('10. Inspect the upload queue feedback', async () => {
    say('Checking the per-file upload queue shows a separate outcome for each file.')
    const queueItems = page.getByTestId('upload-item')
    // Five selections so far: 1 readable + 3 batch + 1 duplicate + 1 invalid = 6 rows.
    await expect(queueItems.first()).toBeVisible()
    const count = await queueItems.count()
    note(`${count} queue rows, each with its own status`)
    await expect(page.getByText('Uploaded').first()).toBeVisible()
    await expect(page.getByText('Failed').first()).toBeVisible()
    await checkpoint(page, 'upload-queue')
    await observe(page, 'the upload queue: successes and failures listed per file')

    say('Clearing the finished rows.')
    await page.getByRole('button', { name: 'Clear finished' }).click()
    await expect(page.getByTestId('upload-item')).toHaveCount(0)
    await observe(page, 'the cleared upload queue')
  })

  // ================================================================== 11. THE PREVIEW
  await test.step('11. MANDATORY CHECKPOINT — open the PDF.js viewer and inspect it', async () => {
    say('Opening the PDF viewer. This is the checkpoint that needs your eyes.')

    const card = documentCard(page, previewTitle)
    // Wait for the real authenticated request, not just for the modal to appear.
    const previewResponse = page.waitForResponse(
      (response) => response.url().includes('/preview') && response.request().method() === 'GET',
    )
    await card.getByRole('button', { name: /^Preview/ }).click()

    const response = await previewResponse
    expect(response.status()).toBe(200)
    expect(response.headers()['content-type']).toContain('application/pdf')
    expect(response.headers()['content-disposition']).toContain('inline')
    note(`authenticated preview request completed: HTTP ${response.status()}, ${response.headers()['content-type']}`)
    // Reported from the header, which is what the server actually said it sent. Reading
    // the body back through CDP measures the test harness, not the application.
    note(`Content-Length reported by the server: ${response.headers()['content-length'] ?? 'not set'} bytes`)

    const dialog = page.getByRole('dialog')
    await expect(dialog).toBeVisible()

    // --- automated proof that the viewer rendered, before any human looks -------------
    //
    // The page count comes from PDF.js parsing the file, so it is also the proof that the
    // document opened. It is asserted BEFORE the loading indicator check, because an
    // element that does not exist yet also has count 0 — waiting only for its absence
    // would pass in the instant before the viewer mounts.
    await expect(dialog.getByTestId('preview-page-status')).toContainText('of 3')
    // `data-rendered-page` appears only once the render task for that page has resolved,
    // so it is the one signal that cannot be satisfied before the render has begun.
    await expect(dialog.getByTestId('preview-canvas')).toHaveAttribute('data-rendered-page', '1')
    await expect(dialog.getByTestId('preview-loading')).toHaveCount(0)
    await expect(dialog.getByTestId('preview-error')).toHaveCount(0)
    await expect(dialog.getByTestId('preview-page-input')).toHaveValue('1')
    note('viewer reports 3 pages and has painted page 1')

    const canvas = dialog.getByTestId('preview-canvas')
    await expect(canvas).toBeVisible()

    /** Fraction of canvas pixels that are neither transparent nor white. */
    const inkFraction = async (): Promise<number> =>
      await canvas.evaluate((element) => {
        const canvasElement = element as HTMLCanvasElement
        const context = canvasElement.getContext('2d')
        if (!context || canvasElement.width === 0) return 0
        const { data } = context.getImageData(0, 0, canvasElement.width, canvasElement.height)
        let marked = 0
        for (let offset = 0; offset < data.length; offset += 4) {
          if (data[offset + 3] > 10 && (data[offset] < 240 || data[offset + 1] < 240 || data[offset + 2] < 240)) {
            marked += 1
          }
        }
        return marked / (data.length / 4)
      })

    const backing = await canvas.evaluate((element) => ({
      width: (element as HTMLCanvasElement).width,
      height: (element as HTMLCanvasElement).height,
    }))
    const ink = await inkFraction()
    expect(backing.width).toBeGreaterThan(100)
    expect(backing.height).toBeGreaterThan(100)
    // Something was genuinely painted. This is the assertion the old sandboxed iframe
    // could never have passed in Chrome, where it rendered nothing at all.
    expect(ink).toBeGreaterThan(0.001)
    note(`canvas backing store ${backing.width}x${backing.height}, ${(ink * 100).toFixed(1)}% of pixels inked`)

    // --- automated page navigation, before handing over -------------------------------
    say('Verifying page navigation automatically, before you inspect it by hand.')
    for (const target of [2, 3] as const) {
      await dialog.getByTestId('preview-next').click()
      await expect(dialog.getByTestId('preview-page-input')).toHaveValue(String(target))
      await expect(canvas).toHaveAttribute('data-rendered-page', String(target))
      await expect(dialog.getByTestId('preview-loading')).toHaveCount(0)
      await expect(dialog.getByTestId('preview-error')).toHaveCount(0)
      expect(await inkFraction()).toBeGreaterThan(0.001)
      note(`page ${target} rendered with visible content`)
    }
    // At the end, Next must be disabled rather than running off the document.
    await expect(dialog.getByTestId('preview-next')).toBeDisabled()

    await dialog.getByTestId('preview-page-input').fill('1')
    await dialog.getByTestId('preview-page-input').press('Enter')
    await expect(dialog.getByTestId('preview-page-input')).toHaveValue('1')
    // The typed page is painted before the run moves on: the input reflects the typed
    // text synchronously, so it alone does not prove a render happened.
    await expect(canvas).toHaveAttribute('data-rendered-page', '1')
    expect(await inkFraction()).toBeGreaterThan(0.001)
    await expect(dialog.getByTestId('preview-previous')).toBeDisabled()
    note('direct page navigation works and the first/last page boundaries are enforced')

    // --- automated zoom -------------------------------------------------------------
    say('Verifying zoom and fit-to-width automatically.')
    const cssWidth = async (): Promise<number> =>
      await canvas.evaluate((element) => (element as HTMLCanvasElement).getBoundingClientRect().width)

    const fitted = await cssWidth()
    await dialog.getByTestId('preview-zoom-in').click()
    // The zoom readout is the signal that the new scale is live. A fast re-render may
    // never show the loading indicator, so waiting on its absence alone would race.
    await expect(dialog.getByTestId('preview-zoom-level')).toContainText('125%')
    await expect(dialog.getByTestId('preview-loading')).toHaveCount(0)
    const zoomedWidth = await cssWidth()
    expect(await inkFraction()).toBeGreaterThan(0.001)

    await dialog.getByTestId('preview-zoom-out').click()
    await expect(dialog.getByTestId('preview-zoom-level')).toContainText('100%')
    await expect(dialog.getByTestId('preview-loading')).toHaveCount(0)
    expect(await cssWidth()).toBeLessThan(zoomedWidth)

    await dialog.getByTestId('preview-fit-width').click()
    await expect(dialog.getByTestId('preview-zoom-level')).toContainText('Fit')
    await expect(canvas).toHaveAttribute('data-rendered-page', '1')
    await expect(dialog.getByTestId('preview-loading')).toHaveCount(0)
    expect(Math.abs((await cssWidth()) - fitted)).toBeLessThan(4)
    // The page the human is about to inspect really is painted, at the fitted scale.
    expect(await inkFraction()).toBeGreaterThan(0.001)
    note(`zoom in/out and fit-to-width all re-rendered (fit width ${Math.round(fitted)} px)`)

    await observe(page, 'the rendered PDF, before pausing for your inspection')
    const shot = await checkpoint(page, 'pdf-preview-MANUAL-CHECK')

    const userAgent = await page.evaluate(() => navigator.userAgent)

    console.log('\n' + '='.repeat(78))
    console.log('  MANUAL CHECK REQUIRED — PDF PREVIEW')
    console.log('='.repeat(78))
    console.log(`
  The viewer is open in the browser window and will STAY open.

  What the test has already proven automatically:
    - the authenticated GET /preview returned HTTP ${response.status()} as application/pdf
    - PDF.js parsed the file and reports 3 pages
    - the page canvas has a real backing store (${backing.width}x${backing.height})
    - ${(ink * 100).toFixed(1)}% of its pixels are inked, so content really was painted
    - next/previous, direct page entry and both page boundaries behave correctly
    - zoom in, zoom out and fit-to-width each re-rendered the page

  What the test still CANNOT prove, and why you are being asked:
    pixel counts cannot tell you the page is the RIGHT page, that the text is
    legible, or that the layout is not scrambled. Only your eyes settle that.

  Rendering is done by PDF.js on a canvas in this origin — there is no iframe and
  no dependence on a browser PDF plugin, so navigator.pdfViewerEnabled is no longer
  relevant to this check and is not reported.

  user agent = ${userAgent}
    (Playwright's "Desktop Chrome" device descriptor sets a Windows UA string
     regardless of the host OS. That is emulation chosen by the test config, not a
     property of your machine — see docs/testing.md.)

  PLEASE NOW LOOK AT THE BROWSER WINDOW AND CHECK:

    1. Is the text of the PDF actually readable in the viewer?
       Expected on the three pages:
         Page 1: "AI Study Companion - PDF Preview Test"
         Page 2: "Document Management Verification"
         Page 3: "End of Preview Test"
       Each page also shows a very large page number (1, 2, 3).

    2. Use the ‹ and › buttons, and the page box, to visit all three pages.

    3. Try zoom out, zoom in and "Fit width", and check the page stays sharp
       and correctly laid out.

    4. Optionally try "Open in new tab", which hands the PDF to the browser's own
       viewer, and "Download".

  Screenshot of this moment: ${shot}

  WHEN YOU ARE FINISHED INSPECTING:
    press the ▶ (Resume) button in the Playwright Inspector window,
    or press F8. The test will then carry on.
    There is no timeout on this test, so take as long as you need.
`)
    console.log('='.repeat(78) + '\n')

    // Hands the browser to the human. Nothing closes while this is waiting.
    //
    // ACCEPTANCE_NO_PAUSE=1 skips the wait, for re-running the workflow unattended once
    // the preview has already been judged by eye. It deliberately does NOT skip any of
    // the assertions above or below it.
    if (process.env.ACCEPTANCE_NO_PAUSE === '1') {
      note('ACCEPTANCE_NO_PAUSE=1 — skipping the manual pause (nothing else is skipped)')
      await observe(page, 'the rendered PDF (unattended run)')
    } else {
      await page.pause()
    }

    say('Resumed. Closing the preview.')
    // The viewer must still be open and intact after the inspection, whatever was
    // clicked during it.
    await expect(dialog).toBeVisible()
    await expect(dialog.getByTestId('preview-error')).toHaveCount(0)
    await dialog.getByRole('button', { name: 'Close' }).click()
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await observe(page, 'the library after closing the preview')
  })

  // ---------------------------------------------------------------- 12. download
  await test.step('12. Download the PDF and verify its bytes', async () => {
    say('Downloading the document and checking the bytes that actually arrived.')
    const downloadPromise = page.waitForEvent('download')
    await documentCard(page, previewTitle).getByRole('button', { name: /^Download/ }).click()

    const download = await downloadPromise

    // The filename, asserted explicitly. This is the Phase 3 regression: the browser used
    // to be handed no usable name and fell back to the blob URL's UUID.
    const suggested = download.suggestedFilename()
    expect(suggested).toBe(`${previewTitle}.pdf`)
    // Exactly one extension, and nothing that looks like a path.
    expect(suggested.toLowerCase().endsWith('.pdf.pdf')).toBe(false)
    expect(suggested).not.toContain('/')
    expect(suggested).not.toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-/i) // not a bare UUID

    const stream = await download.createReadStream()
    const chunks: Buffer[] = []
    for await (const chunk of stream) chunks.push(chunk as Buffer)
    const content = Buffer.concat(chunks)

    expect(content.subarray(0, 5).toString('latin1')).toBe('%PDF-')
    expect(content.subarray(-6).toString('latin1')).toContain('%%EOF')
    // The downloaded file really is the document that was uploaded: its own text is in it.
    const asText = content.toString('latin1')
    expect(asText).toContain('AI Study Companion - PDF Preview Test')
    expect(asText).toContain('End of Preview Test')
    note(
      `downloaded "${suggested}", ${content.length} bytes, starts %PDF-, ends %%EOF, ` +
        'contains the expected page text',
    )
    await observe(page, 'the completed download')
  })

  // ------------------------------------------------------ 12b. download from the preview
  await test.step('12b. Download from inside the PDF preview', async () => {
    say('Re-opening the preview and downloading from inside the viewer.');
    await documentCard(page, previewTitle).getByRole('button', { name: /^Preview/ }).click()
    const dialog = page.getByRole('dialog')
    await expect(dialog.getByTestId('preview-canvas')).toBeVisible()

    const downloadPromise = page.waitForEvent('download')
    await dialog.getByTestId('preview-download').click()
    const download = await downloadPromise

    // The exact symptom that was reported: the preview's Download button handed Chrome a
    // name it could not use, so the file was saved as the blob URL's UUID.
    const suggested = download.suggestedFilename()
    expect(suggested).toBe(`${previewTitle}.pdf`)

    const stream = await download.createReadStream()
    const chunks: Buffer[] = []
    for await (const chunk of stream) chunks.push(chunk as Buffer)
    const content = Buffer.concat(chunks)
    expect(content.subarray(0, 5).toString('latin1')).toBe('%PDF-')
    expect(content.toString('latin1')).toContain('AI Study Companion - PDF Preview Test')

    // Downloading must not dismiss the viewer.
    await expect(dialog).toBeVisible()
    await expect(dialog.getByTestId('preview-error')).toHaveCount(0)
    note(`preview download: "${suggested}", ${content.length} bytes, same name as the library button`)
    await observe(page, 'the preview after downloading from it')

    await dialog.getByRole('button', { name: 'Close' }).click()
    await expect(page.getByRole('dialog')).toHaveCount(0)
  })

  // ---------------------------------------------------------------- 13. rename
  const renamedTitle = 'Renamed Preview Document'
  await test.step('13. Rename a document', async () => {
    say('Renaming the document through the inline rename control.')
    // Held by position: rename mode replaces the heading, so a title filter would stop
    // matching the card halfway through the interaction.
    // Resolved to a concrete index *before* entering rename mode, then held by position:
    // rename mode replaces the heading with the input, so a title-based filter would stop
    // matching this card halfway through the interaction.
    const cards = page.getByTestId('document-item')
    const count = await cards.count()
    let index = -1
    for (let candidate = 0; candidate < count; candidate += 1) {
      if ((await cards.nth(candidate).innerText()).includes(previewTitle)) {
        index = candidate
        break
      }
    }
    expect(index, `"${previewTitle}" is not in the library`).toBeGreaterThanOrEqual(0)

    const card = cards.nth(index)
    await card.getByRole('button', { name: /^Rename/ }).click()
    await observe(page, 'the rename input, pre-filled with the current title')

    // Scoped to the card: the library's own "Search by title" box also matches "Title".
    await card.getByLabel('Title').fill(renamedTitle)
    await card.getByRole('button', { name: 'Save' }).click()

    await expect(documentCard(page, renamedTitle)).toBeVisible()
    await expect(documentCard(page, previewTitle)).toHaveCount(0)
    await checkpoint(page, 'renamed')
    await observe(page, 'the document under its new title')

    // The download must follow the new title. `original_filename` is still the name of the
    // uploaded file, so naming the download after it would silently keep the old name.
    say('Downloading again, to confirm the file now arrives under the new title.')
    const downloadPromise = page.waitForEvent('download')
    await documentCard(page, renamedTitle).getByRole('button', { name: /^Download/ }).click()
    const download = await downloadPromise
    expect(download.suggestedFilename()).toBe(`${renamedTitle}.pdf`)
    expect(download.suggestedFilename()).not.toContain(previewTitle)

    const stream = await download.createReadStream()
    const chunks: Buffer[] = []
    for await (const chunk of stream) chunks.push(chunk as Buffer)
    const content = Buffer.concat(chunks)
    // Renaming changes the name only: the bytes are still the uploaded document.
    expect(content.subarray(0, 5).toString('latin1')).toBe('%PDF-')
    expect(content.toString('latin1')).toContain('AI Study Companion - PDF Preview Test')
    note(`renamed download: "${download.suggestedFilename()}", ${content.length} bytes, content unchanged`)
    await observe(page, 'the download taken after the rename')
  })

  // ---------------------------------------------------------------- 14. search
  await test.step('14. Search for the renamed document', async () => {
    say('Searching the library by title.')
    await page.getByLabel('Search by title').fill('Renamed')
    await expect(documentCard(page, renamedTitle)).toBeVisible()
    await expect(documentCard(page, 'Algebra Notes')).toHaveCount(0)
    await checkpoint(page, 'search-filtered')
    await observe(page, 'the filtered result: only the renamed document')

    say('Clearing the search box.')
    await page.getByLabel('Search by title').fill('')
    await expect(page.getByTestId('document-item')).toHaveCount(4)
    await observe(page, 'all four documents back')
  })

  // ---------------------------------------------------------------- 15. sorting
  await test.step('15. Verify sorting', async () => {
    say('Sorting the library A→Z, then Z→A.')
    const first = page.getByTestId('document-item').first()

    await page.getByLabel('Sort by').selectOption('title')
    await expect(first).toContainText('Algebra Notes')
    await checkpoint(page, 'sorted-title-asc')
    await observe(page, 'sorted A→Z, Algebra Notes first')

    await page.getByLabel('Sort by').selectOption('-title')
    await expect(first).toContainText(renamedTitle)
    await checkpoint(page, 'sorted-title-desc')
    await observe(page, 'sorted Z→A, the renamed document first')

    await page.getByLabel('Sort by').selectOption('-created_at')
    await expect(page.getByTestId('document-item')).toHaveCount(4)
    await observe(page, 'back to newest first')
  })

  // ---------------------------------------------------------------- 16. persistence
  await test.step('16. Refresh the page and verify persistence', async () => {
    say('Reloading the page: the session and the library must both survive.')
    await page.reload()

    // The session is restored from the refresh cookie, with no re-login.
    await expectSignedIn(page, account)
    await expect(documentCard(page, renamedTitle)).toBeVisible()
    await expect(documentCard(page, renamedTitle)).toContainText('3 pages')
    await expect(page.getByTestId('document-item')).toHaveCount(4)
    note('session restored from the refresh cookie; the renamed title and page count persisted')
    await checkpoint(page, 'after-reload')
    await observe(page, 'still signed in, all four documents still listed')
  })

  // ---------------------------------------------------------------- 17. delete
  await test.step('17. Delete a document through the confirmation dialog', async () => {
    say('Deleting a document, declining first, then confirming.')
    const card = documentCard(page, 'History Timeline')
    await card.getByRole('button', { name: /^Delete/ }).click()
    await expect(page.getByText(/cannot be undone/)).toBeVisible()
    await checkpoint(page, 'delete-confirm')
    await observe(page, 'the confirmation prompt — nothing is deleted yet')

    say('Declining the deletion first, to prove the confirmation is real.')
    await page.getByRole('button', { name: 'Keep it' }).click()
    await expect(documentCard(page, 'History Timeline')).toBeVisible()
    await observe(page, 'the document kept after declining')

    say('Now confirming the deletion.')
    await documentCard(page, 'History Timeline').getByRole('button', { name: /^Delete/ }).click()
    await page.getByRole('button', { name: 'Yes, delete' }).click()
    await expect(documentCard(page, 'History Timeline')).toHaveCount(0)
    await expect(page.getByTestId('document-item')).toHaveCount(3)
    await checkpoint(page, 'deleted')
    await observe(page, 'the document gone, three remaining')

    say('Reloading to confirm the deletion persisted.')
    await page.reload()
    await expect(documentCard(page, 'History Timeline')).toHaveCount(0)
    await expect(page.getByTestId('document-item')).toHaveCount(3)
    await observe(page, 'still deleted after a reload')
  })

  // ---------------------------------------------------------------- 18. isolation
  await test.step('18. Verify document isolation with a second account', async () => {
    say('Opening a second, unrelated browser context and registering another account.')
    const stranger = newAccount('stranger')
    const strangerContext = await browser.newContext({ viewport: { width: 1440, height: 900 } })
    const strangerPage = await strangerContext.newPage()

    await registerAndLogIn(strangerPage, stranger)
    note(`second account: ${stranger.email}`)

    // This user must see nothing of the first user's library.
    await expect(strangerPage.getByText(/No documents yet/)).toBeVisible()
    await expect(strangerPage.getByTestId('document-item')).toHaveCount(0)
    await expect(strangerPage.getByText(renamedTitle)).toHaveCount(0)
    await checkpoint(strangerPage, 'isolation-empty-library')
    await observe(strangerPage, "the second account's empty library")

    say("Searching for the first account's document from the second account.")
    await strangerPage.getByLabel('Search by title').fill(renamedTitle)
    await expect(strangerPage.getByText(/No documents match/)).toBeVisible()
    note("the other user's document is not findable by title")
    await checkpoint(strangerPage, 'isolation-search-empty')
    await observe(strangerPage, 'no match — documents are private to their owner')

    await strangerContext.close()

    // The first user's library is untouched by any of that.
    await expect(page.getByTestId('document-item')).toHaveCount(3)
  })

  // ---------------------------------------------------------------- 19. mobile viewport
  await test.step('19. Verify mobile viewport usability', async () => {
    say('Opening the same account on a phone-sized viewport.')
    const mobileContext = await browser.newContext({
      viewport: { width: 393, height: 852 },
      deviceScaleFactor: 3,
      isMobile: true,
      hasTouch: true,
    })
    const mobilePage = await mobileContext.newPage()

    await mobilePage.goto('/')
    await submitLogin(mobilePage, account.email, account.password)
    await expectSignedIn(mobilePage, account)
    await observe(mobilePage, 'signed in on a phone-sized screen')

    await expect(mobilePage.getByRole('heading', { name: 'My Study Materials' })).toBeVisible()
    const card = documentCard(mobilePage, renamedTitle)
    await expect(card).toBeVisible()

    // Nothing may spill sideways: that would mean scrolling horizontally to use the app.
    const viewport = mobilePage.viewportSize()!
    const cardBox = await card.boundingBox()
    expect(cardBox!.x).toBeGreaterThanOrEqual(0)
    expect(cardBox!.x + cardBox!.width).toBeLessThanOrEqual(viewport.width + 1)

    for (const action of ['Preview', 'Download', 'Rename', 'Delete'] as const) {
      const button: Locator = card.getByRole('button', { name: new RegExp(`^${action}`) })
      const box = await button.boundingBox()
      expect(box, `${action} has no box on mobile`).not.toBeNull()
      expect(box!.x + box!.width).toBeLessThanOrEqual(viewport.width + 1)
    }

    const overflow = await mobilePage.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    )
    expect(overflow).toBeLessThanOrEqual(1)
    note('no horizontal overflow; all four card actions stay inside the viewport')

    await checkpoint(mobilePage, 'mobile-library')
    await observe(mobilePage, 'the library on a phone-sized screen')

    await mobileContext.close()
  })

  // ---------------------------------------------------------------- done
  console.log('\n' + '='.repeat(78))
  console.log('  AUTOMATED PORTION COMPLETE')
  console.log('='.repeat(78))
  console.log(`
  Every assertion in this run passed. That covers the workflow mechanics only.

  It does NOT constitute manual visual acceptance of the PDF preview. Whether the
  PDF was actually painted inside the modal is YOUR observation from step 11, and
  only you can record it.

  Screenshots: ${SHOT_DIR}
  Video + trace: see the test-results/ directory printed by the reporter below.
`)
  console.log('='.repeat(78) + '\n')
})
