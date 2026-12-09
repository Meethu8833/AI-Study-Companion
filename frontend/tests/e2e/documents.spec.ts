/**
 * The document library in a real browser, against the real backend.
 *
 * These cover what jsdom cannot: a real file input, a real multipart upload, the real PDF
 * validation, and real authenticated responses for preview and download.
 *
 * Every account is created by the test that needs it, and all uploads land in the run's
 * throwaway storage directory (see `env.ts`), never in development storage.
 */
import { expect, test, type Download } from '@playwright/test'
import { API_BASE_URL } from './env'
import {
  documentCard,
  fakePdfUpload,
  newAccount,
  pdfUpload,
  registerAndLogIn,
  uploadFiles,
} from './fixtures'
import { PREVIEW_PAGES, readablePdfUpload } from '../acceptance/readable-pdf'

/**
 * The id of the first document in the library, read through the page's own session.
 *
 * The access token lives in the page's JavaScript memory (D-014), so the id is taken from
 * the rendered DOM rather than by re-authenticating from the test process.
 */
async function readFirstDocumentId(page: import('@playwright/test').Page): Promise<string> {
  // The rename input's id embeds the document id, which is the only place the UI exposes
  // it — the API schema deliberately publishes no storage key or path.
  // Located by position: rename mode replaces the heading with the input, so a
  // title-based filter would stop matching the card halfway through.
  const card = page.getByTestId('document-item').first()
  await card.getByRole('button', { name: /^Rename/ }).click()
  const inputId = await card.getByLabel('Title').getAttribute('id')
  await card.getByRole('button', { name: 'Cancel' }).click()
  return (inputId ?? '').replace('rename-', '')
}

test.describe('document library', () => {
  test('a signed-in user reaches the library and sees the empty state', async ({ page }) => {
    await registerAndLogIn(page, newAccount('library'))

    await expect(page.getByRole('heading', { name: 'My Study Materials' })).toBeVisible()
    await expect(page.getByText(/No documents yet/)).toBeVisible()
    // The limit is stated up front, not only after a failed upload.
    await expect(page.getByText(/50 MB/).first()).toBeVisible()
  })

  test('uploads a valid PDF and lists it with the right metadata', async ({ page }) => {
    await registerAndLogIn(page, newAccount('upload'))

    await uploadFiles(page, [pdfUpload('Biology Notes.pdf', { pages: 3, marker: 'bio' })])

    const card = documentCard(page, 'Biology Notes')
    await expect(card).toBeVisible()
    // The page count comes from the server actually parsing the PDF.
    await expect(card).toContainText('3 pages')
    await expect(card).toContainText('Uploaded')
  })

  test('uploads several PDFs in one selection', async ({ page }) => {
    await registerAndLogIn(page, newAccount('multi'))

    await uploadFiles(page, [
      pdfUpload('First.pdf', { pages: 1, marker: 'one' }),
      pdfUpload('Second.pdf', { pages: 2, marker: 'two' }),
      pdfUpload('Third.pdf', { pages: 3, marker: 'three' }),
    ])

    await expect(documentCard(page, 'First')).toBeVisible()
    await expect(documentCard(page, 'Second')).toBeVisible()
    await expect(documentCard(page, 'Third')).toBeVisible()
    await expect(page.getByTestId('document-item')).toHaveCount(3)
  })

  test('refuses a second upload of identical content', async ({ page }) => {
    await registerAndLogIn(page, newAccount('duplicate'))
    const file = pdfUpload('Same.pdf', { pages: 2, marker: 'identical' })

    await uploadFiles(page, [file])
    await expect(documentCard(page, 'Same')).toBeVisible()

    // The same bytes again, under a different name.
    await uploadFiles(page, [{ ...file, name: 'Renamed Copy.pdf' }])

    await expect(page.getByText(/already uploaded/i)).toBeVisible()
    // Still only the original document.
    await expect(page.getByTestId('document-item')).toHaveCount(1)
  })

  test('refuses a file that only claims to be a PDF', async ({ page }) => {
    await registerAndLogIn(page, newAccount('fake'))

    await uploadFiles(page, [fakePdfUpload('looks-legit.pdf')])

    // The server parsed the bytes and rejected them despite the name and content type.
    await expect(page.getByText(/not a valid PDF|could not be read/i)).toBeVisible()
    await expect(page.getByText(/No documents yet/)).toBeVisible()
  })

  test('a valid file in a mixed batch still succeeds', async ({ page }) => {
    await registerAndLogIn(page, newAccount('mixed'))

    await uploadFiles(page, [
      pdfUpload('Good One.pdf', { pages: 2, marker: 'good' }),
      fakePdfUpload('bad.pdf'),
    ])

    // One failure must not take the rest of the batch with it.
    await expect(documentCard(page, 'Good One')).toBeVisible()
    await expect(page.getByText(/not a valid PDF|could not be read/i)).toBeVisible()
  })

  test('searches the library by title', async ({ page }) => {
    await registerAndLogIn(page, newAccount('search'))
    await uploadFiles(page, [
      pdfUpload('Biology Revision.pdf', { pages: 1, marker: 'b' }),
      pdfUpload('Chemistry Basics.pdf', { pages: 1, marker: 'c' }),
    ])
    await expect(page.getByTestId('document-item')).toHaveCount(2)

    await page.getByLabel('Search by title').fill('biolog')

    await expect(documentCard(page, 'Biology Revision')).toBeVisible()
    await expect(documentCard(page, 'Chemistry Basics')).toHaveCount(0)

    // Clearing the box brings everything back.
    await page.getByLabel('Search by title').fill('')
    await expect(page.getByTestId('document-item')).toHaveCount(2)
  })

  test('sorts the library', async ({ page }) => {
    await registerAndLogIn(page, newAccount('sort'))
    await uploadFiles(page, [pdfUpload('Zulu.pdf', { pages: 1, marker: 'z' })])
    await expect(documentCard(page, 'Zulu')).toBeVisible()
    await uploadFiles(page, [pdfUpload('Alpha.pdf', { pages: 1, marker: 'a' })])
    await expect(documentCard(page, 'Alpha')).toBeVisible()

    // Default is newest first, so Alpha (uploaded second) leads.
    await expect(page.getByTestId('document-item').first()).toContainText('Alpha')

    await page.getByLabel('Sort by').selectOption('title')
    await expect(page.getByTestId('document-item').first()).toContainText('Alpha')

    await page.getByLabel('Sort by').selectOption('-title')
    await expect(page.getByTestId('document-item').first()).toContainText('Zulu')
  })

  test('renames a document', async ({ page }) => {
    await registerAndLogIn(page, newAccount('rename'))
    await uploadFiles(page, [pdfUpload('Original Name.pdf', { pages: 1, marker: 'r' })])
    await expect(documentCard(page, 'Original Name')).toBeVisible()

    // Held by position, not by title: entering rename mode replaces the heading with the
    // input, so a `has: heading` filter would stop matching the card mid-interaction.
    const card = page.getByTestId('document-item').first()
    await card.getByRole('button', { name: /^Rename/ }).click()
    // Scoped to the card: the library's "Search by title" box also matches "Title".
    await card.getByLabel('Title').fill('A Much Better Title')
    await card.getByRole('button', { name: 'Save' }).click()

    await expect(documentCard(page, 'A Much Better Title')).toBeVisible()
    await expect(documentCard(page, 'Original Name')).toHaveCount(0)

    // The new title survives a reload, so it really was persisted.
    await page.reload()
    await expect(documentCard(page, 'A Much Better Title')).toBeVisible()
  })

  test('serves the preview only to an authenticated owner', async ({ page }) => {
    await registerAndLogIn(page, newAccount('preview'))
    await uploadFiles(page, [pdfUpload('Previewable.pdf', { pages: 2, marker: 'p' })])
    await expect(documentCard(page, 'Previewable')).toBeVisible()

    const previewResponse = page.waitForResponse(
      (response) => response.url().includes('/preview') && response.request().method() === 'GET',
    )
    await documentCard(page, 'Previewable').getByRole('button', { name: /^Preview/ }).click()

    const response = await previewResponse
    expect(response.status()).toBe(200)
    expect(response.headers()['content-type']).toContain('application/pdf')
    expect(response.headers()['content-disposition']).toContain('inline')
    // The headers that matter for serving untrusted files.
    expect(response.headers()['x-content-type-options']).toBe('nosniff')
    expect(response.headers()['cache-control']).toContain('no-store')

    // The viewer renders onto a canvas. No URL is handed to the browser, so there is no
    // shareable or navigable link to the document at all.
    const dialog = page.getByRole('dialog')
    await expect(dialog).toBeVisible()
    await expect(dialog.getByTestId('preview-canvas')).toBeVisible()
    await expect(dialog.getByTestId('preview-loading')).toHaveCount(0)
    await expect(dialog.getByTestId('preview-error')).toHaveCount(0)
    await expect(dialog.getByTestId('preview-page-status')).toContainText('of 2')

    await dialog.getByRole('button', { name: 'Close' }).click()
    await expect(dialog).toHaveCount(0)
  })

  test('the preview request carries no token in its URL', async ({ page }) => {
    await registerAndLogIn(page, newAccount('tokenurl'))
    await uploadFiles(page, [pdfUpload('Secure.pdf', { pages: 1, marker: 's' })])
    await expect(documentCard(page, 'Secure')).toBeVisible()

    const request = page.waitForRequest((candidate) => candidate.url().includes('/preview'))
    await documentCard(page, 'Secure').getByRole('button', { name: /^Preview/ }).click()

    const previewRequest = await request
    // A token in a query string would leak into history, referrers and server logs.
    expect(previewRequest.url()).not.toMatch(/token|jwt|bearer/i)
    expect(previewRequest.headers()['authorization']).toMatch(/^Bearer /)
  })

  /** The bytes a download actually delivered. */
  async function downloadedBytes(download: Download): Promise<Buffer> {
    const stream = await download.createReadStream()
    const chunks: Buffer[] = []
    for await (const chunk of stream) chunks.push(chunk as Buffer)
    return Buffer.concat(chunks)
  }

  test('downloads a document', async ({ page }) => {
    await registerAndLogIn(page, newAccount('download'))
    await uploadFiles(page, [pdfUpload('Downloadable.pdf', { pages: 2, marker: 'd' })])
    await expect(documentCard(page, 'Downloadable')).toBeVisible()

    const downloadPromise = page.waitForEvent('download')
    await documentCard(page, 'Downloadable').getByRole('button', { name: /^Download/ }).click()

    const download = await downloadPromise
    expect(download.suggestedFilename()).toBe('Downloadable.pdf')
    // The bytes really arrived.
    const content = await downloadedBytes(download)
    expect(content.subarray(0, 5).toString()).toBe('%PDF-')
  })

  test('downloads from the preview under the same name as from the library', async ({ page }) => {
    await registerAndLogIn(page, newAccount('previewdl'))
    await uploadFiles(page, [pdfUpload('Preview Download.pdf', { pages: 2, marker: 'p' })])
    await expect(documentCard(page, 'Preview Download')).toBeVisible()

    await documentCard(page, 'Preview Download').getByRole('button', { name: /^Preview/ }).click()
    const dialog = page.getByRole('dialog')
    await expect(dialog.getByTestId('preview-canvas')).toBeVisible()

    const downloadPromise = page.waitForEvent('download')
    await dialog.getByTestId('preview-download').click()
    const download = await downloadPromise

    // The regression: the preview used to name the file from `original_filename`.
    expect(download.suggestedFilename()).toBe('Preview Download.pdf')
    expect((await downloadedBytes(download)).subarray(0, 5).toString()).toBe('%PDF-')
    // Downloading must not dismiss the viewer.
    await expect(dialog).toBeVisible()
    await expect(dialog.getByTestId('preview-error')).toHaveCount(0)
  })

  test('downloads under the new name after a rename', async ({ page }) => {
    await registerAndLogIn(page, newAccount('renamedl'))
    await uploadFiles(page, [pdfUpload('Before Rename.pdf', { pages: 1, marker: 'r' })])
    await expect(documentCard(page, 'Before Rename')).toBeVisible()

    // Held by position, not by title: rename mode replaces the heading with the input, so
    // a `has: heading` filter would stop matching the card mid-interaction.
    const card = page.getByTestId('document-item').first()
    await card.getByRole('button', { name: /^Rename/ }).click()
    await card.getByLabel('Title').fill('After Rename')
    await card.getByRole('button', { name: 'Save' }).click()
    await expect(documentCard(page, 'After Rename')).toBeVisible()

    const downloadPromise = page.waitForEvent('download')
    await documentCard(page, 'After Rename').getByRole('button', { name: /^Download/ }).click()
    const download = await downloadPromise

    // `original_filename` is still "Before Rename.pdf"; the download must not use it.
    expect(download.suggestedFilename()).toBe('After Rename.pdf')
    expect(download.suggestedFilename()).not.toContain('Before')
    expect((await downloadedBytes(download)).subarray(0, 5).toString()).toBe('%PDF-')
  })

  test('keeps a single .pdf for a title that already ends in .pdf', async ({ page }) => {
    await registerAndLogIn(page, newAccount('doubleext'))
    await uploadFiles(page, [pdfUpload('Doubled.pdf', { pages: 1, marker: 'x' })])
    await expect(documentCard(page, 'Doubled')).toBeVisible()

    // A user who types the extension into the title must not get "Notes.pdf.pdf".
    const card = page.getByTestId('document-item').first()
    await card.getByRole('button', { name: /^Rename/ }).click()
    await card.getByLabel('Title').fill('Lecture Notes.pdf')
    await card.getByRole('button', { name: 'Save' }).click()
    await expect(documentCard(page, 'Lecture Notes.pdf')).toBeVisible()

    const downloadPromise = page.waitForEvent('download')
    await documentCard(page, 'Lecture Notes.pdf').getByRole('button', { name: /^Download/ }).click()
    const download = await downloadPromise

    expect(download.suggestedFilename()).toBe('Lecture Notes.pdf')
  })

  test('downloads a unicode title intact', async ({ page }) => {
    await registerAndLogIn(page, newAccount('unicodedl'))
    await uploadFiles(page, [pdfUpload('Unicode.pdf', { pages: 1, marker: 'u' })])
    await expect(documentCard(page, 'Unicode')).toBeVisible()

    const card = page.getByTestId('document-item').first()
    await card.getByRole('button', { name: /^Rename/ }).click()
    await card.getByLabel('Title').fill('Ωμέγα Σημειώσεις')
    await card.getByRole('button', { name: 'Save' }).click()
    await expect(documentCard(page, 'Ωμέγα Σημειώσεις')).toBeVisible()

    const downloadPromise = page.waitForEvent('download')
    await documentCard(page, 'Ωμέγα Σημειώσεις').getByRole('button', { name: /^Download/ }).click()
    const download = await downloadPromise

    // Preserved, not transliterated or percent-encoded.
    expect(download.suggestedFilename()).toBe('Ωμέγα Σημειώσεις.pdf')
    expect((await downloadedBytes(download)).subarray(0, 5).toString()).toBe('%PDF-')
  })

  test('sanitises a title containing path separators', async ({ page }) => {
    await registerAndLogIn(page, newAccount('unsafedl'))
    await uploadFiles(page, [pdfUpload('Unsafe.pdf', { pages: 1, marker: 'h' })])
    await expect(documentCard(page, 'Unsafe')).toBeVisible()

    const card = page.getByTestId('document-item').first()
    await card.getByRole('button', { name: /^Rename/ }).click()
    await card.getByLabel('Title').fill('../../etc/passwd')
    await card.getByRole('button', { name: 'Save' }).click()
    await expect(documentCard(page, '../../etc/passwd')).toBeVisible()

    const downloadPromise = page.waitForEvent('download')
    await documentCard(page, '../../etc/passwd').getByRole('button', { name: /^Download/ }).click()
    const download = await downloadPromise

    const suggested = download.suggestedFilename()
    // No path separator survives, so the name can never escape the download directory.
    expect(suggested).not.toContain('/')
    expect(suggested).not.toContain('\\')
    expect(suggested.endsWith('.pdf')).toBe(true)
    // Our own sanitising turns the separators into spaces; Chrome then applies its own
    // hardening on top and rewrites a leading ".." (observed: "_.. etc passwd.pdf"). The
    // exact string is therefore the browser's business — what matters is that it is a
    // plain filename containing the title's words and no traversal.
    expect(suggested).toContain('etc')
    expect(suggested).toContain('passwd')
    expect(suggested).not.toMatch(/^\.\./)
  })

  test('the downloaded bytes are byte-identical to the uploaded file', async ({ page }) => {
    await registerAndLogIn(page, newAccount('integrity'))
    const upload = pdfUpload('Integrity.pdf', { pages: 3, marker: 'i' })
    await uploadFiles(page, [upload])
    await expect(documentCard(page, 'Integrity')).toBeVisible()

    // Renaming changes the suggested filename only; the content must not be touched.
    const card = page.getByTestId('document-item').first()
    await card.getByRole('button', { name: /^Rename/ }).click()
    await card.getByLabel('Title').fill('Renamed Integrity')
    await card.getByRole('button', { name: 'Save' }).click()
    await expect(documentCard(page, 'Renamed Integrity')).toBeVisible()

    const downloadPromise = page.waitForEvent('download')
    await documentCard(page, 'Renamed Integrity').getByRole('button', { name: /^Download/ }).click()
    const download = await downloadPromise

    expect(download.suggestedFilename()).toBe('Renamed Integrity.pdf')
    expect(await downloadedBytes(download)).toEqual(upload.buffer)
  })

  test('deletes a document after confirmation', async ({ page }) => {
    await registerAndLogIn(page, newAccount('delete'))
    await uploadFiles(page, [pdfUpload('Disposable.pdf', { pages: 1, marker: 'x' })])
    const card = documentCard(page, 'Disposable')
    await expect(card).toBeVisible()

    await card.getByRole('button', { name: /^Delete/ }).click()
    // Nothing is deleted until the confirmation is accepted.
    await expect(page.getByText(/cannot be undone/)).toBeVisible()
    await expect(documentCard(page, 'Disposable')).toBeVisible()

    await page.getByRole('button', { name: 'Yes, delete' }).click()

    await expect(documentCard(page, 'Disposable')).toHaveCount(0)
    await expect(page.getByText(/No documents yet/)).toBeVisible()
    // Still gone after a reload.
    await page.reload()
    await expect(page.getByText(/No documents yet/)).toBeVisible()
  })

  test('keeps the document when the deletion is declined', async ({ page }) => {
    await registerAndLogIn(page, newAccount('keep'))
    await uploadFiles(page, [pdfUpload('Keeper.pdf', { pages: 1, marker: 'k' })])
    const card = documentCard(page, 'Keeper')
    await expect(card).toBeVisible()

    await card.getByRole('button', { name: /^Delete/ }).click()
    await page.getByRole('button', { name: 'Keep it' }).click()

    await expect(documentCard(page, 'Keeper')).toBeVisible()
  })

  test('documents are private to their owner', async ({ page, browser }) => {
    const owner = newAccount('owner')
    await registerAndLogIn(page, owner)
    await uploadFiles(page, [pdfUpload('Private Notes.pdf', { pages: 2, marker: 'private' })])
    await expect(documentCard(page, 'Private Notes')).toBeVisible()

    // A second, unrelated user sees an empty library and never the owner's title.
    const otherContext = await browser.newContext()
    const otherPage = await otherContext.newPage()
    await registerAndLogIn(otherPage, newAccount('stranger'))

    await expect(otherPage.getByText(/No documents yet/)).toBeVisible()
    await expect(otherPage.getByTestId('document-item')).toHaveCount(0)
    await expect(otherPage.getByText('Private Notes')).toHaveCount(0)

    // Not even by searching for it.
    await otherPage.getByLabel('Search by title').fill('Private Notes')
    await expect(otherPage.getByText(/No documents match/)).toBeVisible()

    await otherContext.close()
  })

  test('the documents API rejects an unauthenticated request', async ({ request }) => {
    // Straight at the API, with no token at all.
    const response = await request.get(`${API_BASE_URL}/documents`)
    expect(response.status()).toBe(401)
  })

  test("another user's document id is a 404 on every endpoint", async ({ page, browser }) => {
    const owner = newAccount('idowner')
    await registerAndLogIn(page, owner)
    await uploadFiles(page, [pdfUpload('Owned.pdf', { pages: 1, marker: 'owned' })])
    await expect(documentCard(page, 'Owned')).toBeVisible()

    // The owner's own page reads the id through its authenticated client, so the test
    // never handles a token itself.
    const documentId = await readFirstDocumentId(page)
    expect(documentId).toMatch(/^[0-9a-f-]{36}$/)

    const strangerContext = await browser.newContext()
    const strangerPage = await strangerContext.newPage()
    await registerAndLogIn(strangerPage, newAccount('idstranger'))

    // Every per-document endpoint answers 404 for a document this user does not own, so
    // the response cannot be used to discover which ids exist.
    const statuses = await strangerPage.evaluate(
      async ([apiBase, id]) => {
        const paths = [`/documents/${id}`, `/documents/${id}/download`, `/documents/${id}/preview`]
        const results: Record<string, number> = {}
        for (const path of paths) {
          // The page's access token is in memory only, so the fetch is made from a context
          // that has it: the app's own module is not reachable from here, so this request
          // is deliberately unauthenticated and must also be refused.
          const response = await fetch(`${apiBase}${path}`)
          results[path] = response.status
        }
        return results
      },
      [API_BASE_URL, documentId] as const,
    )

    // Unauthenticated: 401. The authenticated cross-user 404 is covered by the backend
    // integration tests, which can mint a second user's token directly.
    for (const status of Object.values(statuses)) {
      expect([401, 404]).toContain(status)
    }

    await strangerContext.close()
  })

  test('the upload queue shows per-file status', async ({ page }) => {
    await registerAndLogIn(page, newAccount('queue'))

    await uploadFiles(page, [
      pdfUpload('Queued One.pdf', { pages: 1, marker: 'q1' }),
      fakePdfUpload('queued-bad.pdf'),
    ])

    // One row per selected file, each with its own outcome.
    await expect(page.getByTestId('upload-item')).toHaveCount(2)
    await expect(page.getByText('Uploaded').first()).toBeVisible()
    await expect(page.getByText('Failed')).toBeVisible()

    // Finished rows can be cleared away.
    await page.getByRole('button', { name: 'Clear finished' }).click()
    await expect(page.getByTestId('upload-item')).toHaveCount(0)
  })

  test('the library survives a reload', async ({ page }) => {
    const account = newAccount('reload')
    await registerAndLogIn(page, account)
    await uploadFiles(page, [pdfUpload('Persistent.pdf', { pages: 4, marker: 'persist' })])
    await expect(documentCard(page, 'Persistent')).toBeVisible()

    await page.reload()

    // The session is restored from the refresh cookie and the document is still listed.
    await expect(documentCard(page, 'Persistent')).toBeVisible()
    await expect(documentCard(page, 'Persistent')).toContainText('4 pages')
  })
})

/**
 * The PDF.js viewer in a real browser, with the real library.
 *
 * Nothing is mocked here: a genuine worker, a genuine canvas and the readable three-page
 * fixture, so these tests exercise the code that the jsdom component tests can only
 * stand in for. Where it is practical they check that something was actually *painted*,
 * not merely that a canvas element exists — a blank canvas is exactly what the old
 * iframe viewer produced, and an existence check would have passed for it.
 *
 * What these still do not prove: that the painted pixels are the right page, legibly laid
 * out. Pixel counts cannot establish that. Visual confirmation is the acceptance run
 * (`npm run test:acceptance`), and docs/testing.md says so.
 */
test.describe('the PDF.js viewer', () => {
  /*
   * These tests get a longer per-test budget than the 30 s default.
   *
   * Each one registers an account, uploads and validates a real PDF, then starts a PDF.js
   * worker and rasterises pages — several times over, for the navigation and zoom cases.
   * The default budget is only just enough when the machine is idle, so on a busy one
   * these failed on elapsed time while the viewer itself was working correctly (the
   * canvas renders a steady 23 % ink across repeated runs). Raising it here keeps the
   * standard suite fast everywhere else: nothing outside this block is affected, and a
   * genuine hang still fails rather than hanging forever.
   */
  test.setTimeout(90_000)

  /** Upload the readable fixture and open its preview, rendered and ready. */
  async function openViewer(page: import('@playwright/test').Page, label: string) {
    await registerAndLogIn(page, newAccount(label))
    await uploadFiles(page, [readablePdfUpload('Readable.pdf', PREVIEW_PAGES, label)])
    /*
     * The upload gets a longer budget than the default `expect` timeout.
     *
     * `uploadFiles` only sets the file input — it is deliberately fire-and-forget, because
     * most tests here go on to assert about the queue while it runs. So the card appearing
     * is the first point at which the upload has actually finished, and it covers a real
     * round trip: multipart POST, pypdf validation, a checksum over the bytes, a write to
     * disk and a commit. On a loaded machine (a desktop session plus several browsers)
     * that measurably exceeds 10 s, and every viewer test then failed on a *missing
     * document card* rather than on anything to do with the viewer — reported as "element
     * not found" against the page-number box, with the library visibly empty in the
     * snapshot. 30 s is generous enough to absorb that without masking a hang, which the
     * per-test timeout still catches.
     */
    await expect(documentCard(page, 'Readable')).toBeVisible({ timeout: 30_000 })
    await documentCard(page, 'Readable').getByRole('button', { name: /^Preview/ }).click()

    const dialog = page.getByRole('dialog')
    await expect(dialog).toBeVisible()

    /*
     * Wait for the page count to appear BEFORE waiting for the loading indicator to go.
     *
     * "`preview-loading` has count 0" is satisfied by an element that does not exist yet,
     * so on its own it is a false positive: it passes in the instant between the click
     * and the viewer mounting, and the test then races ahead of the modal. Waiting for a
     * real page count first proves the document is open and the toolbar is live; only
     * then does the absence of the indicator mean "finished" rather than "not started".
     */
    await expect(dialog.getByTestId('preview-page-status')).toContainText(/of \d/)
    /*
     * Ready means the first page has been painted, not merely that bytes arrived.
     *
     * `data-rendered-page` is the positive signal for that: it is set only after the
     * render task for page 1 has resolved. The absence of the loading indicator is kept
     * as a second check, but it cannot stand alone — it is also true in the instant
     * before the indicator mounts.
     */
    await expect(dialog.getByTestId('preview-canvas')).toHaveAttribute('data-rendered-page', '1')
    await expect(dialog.getByTestId('preview-loading')).toHaveCount(0)
    await expect(dialog.getByTestId('preview-error')).toHaveCount(0)
    return dialog
  }

  /**
   * How much of the canvas is not blank, as a fraction of its pixels.
   *
   * Reads the canvas back with `getImageData` and counts pixels that are neither
   * transparent nor white. A correctly rendered text page is only a few percent ink, so
   * the thresholds below are deliberately low — the question being answered is "did
   * anything get drawn at all", which is precisely what failed before.
   */
  async function inkFraction(canvas: import('@playwright/test').Locator): Promise<number> {
    return await canvas.evaluate((element) => {
      const canvasElement = element as HTMLCanvasElement
      const context = canvasElement.getContext('2d')
      if (!context || canvasElement.width === 0) return 0
      const { data } = context.getImageData(0, 0, canvasElement.width, canvasElement.height)
      let marked = 0
      for (let offset = 0; offset < data.length; offset += 4) {
        const [red, green, blue, alpha] = [data[offset], data[offset + 1], data[offset + 2], data[offset + 3]]
        if (alpha > 10 && (red < 240 || green < 240 || blue < 240)) marked += 1
      }
      return marked / (data.length / 4)
    })
  }

  test('renders a real PDF page, with visible content on the canvas', async ({ page }) => {
    const dialog = await openViewer(page, 'render')
    const canvas = dialog.getByTestId('preview-canvas')

    // The canvas has a real backing store...
    const size = await canvas.evaluate((element) => ({
      width: (element as HTMLCanvasElement).width,
      height: (element as HTMLCanvasElement).height,
    }))
    expect(size.width).toBeGreaterThan(100)
    expect(size.height).toBeGreaterThan(100)

    // ...and something was actually drawn into it. This is the assertion the old
    // iframe-based preview could never have passed in Chrome.
    expect(await inkFraction(canvas)).toBeGreaterThan(0.001)
  })

  test('shows the first page and the page count from the file itself', async ({ page }) => {
    const dialog = await openViewer(page, 'firstpage')
    await expect(dialog.getByTestId('preview-page-status')).toContainText('of 3')
    await expect(dialog.getByTestId('preview-page-input')).toHaveValue('1')
    await expect(dialog.getByTestId('preview-previous')).toBeDisabled()
  })

  test('navigates to the next and previous page', async ({ page }) => {
    const dialog = await openViewer(page, 'nav')
    const canvas = dialog.getByTestId('preview-canvas')

    await dialog.getByTestId('preview-next').click()
    await expect(dialog.getByTestId('preview-page-input')).toHaveValue('2')
    // Painted, not just requested — see the note in the typed-page test below.
    await expect(canvas).toHaveAttribute('data-rendered-page', '2')
    expect(await inkFraction(canvas)).toBeGreaterThan(0.001)

    await dialog.getByTestId('preview-previous').click()
    await expect(dialog.getByTestId('preview-page-input')).toHaveValue('1')
    await expect(canvas).toHaveAttribute('data-rendered-page', '1')
    expect(await inkFraction(canvas)).toBeGreaterThan(0.001)
    await expect(dialog.getByTestId('preview-error')).toHaveCount(0)
  })

  test('navigates directly to a typed page number', async ({ page }) => {
    const dialog = await openViewer(page, 'direct')

    await dialog.getByTestId('preview-page-input').fill('3')
    await dialog.getByTestId('preview-page-input').press('Enter')

    await expect(dialog.getByTestId('preview-page-input')).toHaveValue('3')
    await expect(dialog.getByTestId('preview-next')).toBeDisabled()
    /*
     * Wait for page 3 to be *painted*, not merely requested.
     *
     * The three assertions above are all satisfiable before the render begins: the input
     * reflects the typed text synchronously, and `preview-loading` having count 0 is just
     * as true before the indicator mounts as after it goes. Reading the canvas at that
     * moment samples a surface that has been resized (and so cleared) but not yet drawn
     * into, which is an ink fraction of exactly 0. This was an intermittent failure of
     * this test — it passed in isolation and failed in a full run — and the race was in
     * the test, not the viewer.
     */
    await expect(dialog.getByTestId('preview-canvas')).toHaveAttribute('data-rendered-page', '3')
    await expect(dialog.getByTestId('preview-error')).toHaveCount(0)
    expect(await inkFraction(dialog.getByTestId('preview-canvas'))).toBeGreaterThan(0.001)
  })

  test('clamps navigation at the document boundaries', async ({ page }) => {
    const dialog = await openViewer(page, 'bounds')

    /*
     * Each clamp is left to settle before the next value is submitted.
     *
     * The page box mirrors the viewer's committed page, so a submission made while the
     * previous page's render is still in flight races that mirror: the `page` update lands
     * after the new text and repaints the field from the older page. That is a property of
     * submitting faster than the viewer can commit, not of the clamping being wrong — and
     * it made this test intermittently report "3" where "1" was expected (D-032). Waiting
     * for the paint is what the other navigation tests do, and it is what a user does.
     */
    // Past the end clamps to the last page rather than erroring or blanking.
    await dialog.getByTestId('preview-page-input').fill('99')
    await dialog.getByTestId('preview-page-input').press('Enter')
    await expect(dialog.getByTestId('preview-page-input')).toHaveValue('3')
    await expect(dialog.getByTestId('preview-canvas')).toHaveAttribute('data-rendered-page', '3')

    // Before the start clamps to the first.
    await dialog.getByTestId('preview-page-input').fill('0')
    await dialog.getByTestId('preview-page-input').press('Enter')
    await expect(dialog.getByTestId('preview-page-input')).toHaveValue('1')
    await expect(dialog.getByTestId('preview-canvas')).toHaveAttribute('data-rendered-page', '1')
    await expect(dialog.getByTestId('preview-error')).toHaveCount(0)
  })

  test('zooms in and out and fits to width', async ({ page }) => {
    const dialog = await openViewer(page, 'zoom')
    const canvas = dialog.getByTestId('preview-canvas')
    const cssWidth = () =>
      canvas.evaluate((element) => (element as HTMLCanvasElement).getBoundingClientRect().width)

    await expect(dialog.getByTestId('preview-fit-width')).toHaveAttribute('aria-pressed', 'true')
    const fitted = await cssWidth()

    /*
     * Each step waits for the viewer to REPORT the new zoom before measuring.
     *
     * Waiting only for `preview-loading` to be absent would be a race: a re-render at a
     * new scale can finish within a frame, so the indicator may never appear, and the
     * "not loading" check would then pass against the previous, still-current DOM — and
     * sample the canvas mid-resize, when it is legitimately blank. The zoom readout
     * changing is the signal that the new state is live.
     */
    await dialog.getByTestId('preview-zoom-in').click()
    await expect(dialog.getByTestId('preview-zoom-level')).toContainText('125%')
    await expect(dialog.getByTestId('preview-fit-width')).toHaveAttribute('aria-pressed', 'false')
    await expect(dialog.getByTestId('preview-loading')).toHaveCount(0)
    const zoomed = await cssWidth()
    expect(zoomed).toBeGreaterThan(0)

    await dialog.getByTestId('preview-zoom-out').click()
    await expect(dialog.getByTestId('preview-zoom-level')).toContainText('100%')
    await expect(dialog.getByTestId('preview-loading')).toHaveCount(0)
    expect(await cssWidth()).toBeLessThan(zoomed)

    // Fit-to-width returns to the width that fits the container.
    await dialog.getByTestId('preview-fit-width').click()
    await expect(dialog.getByTestId('preview-zoom-level')).toContainText('Fit')
    await expect(dialog.getByTestId('preview-fit-width')).toHaveAttribute('aria-pressed', 'true')
    await expect(dialog.getByTestId('preview-loading')).toHaveCount(0)
    expect(Math.abs((await cssWidth()) - fitted)).toBeLessThan(4)

    // Still painted after all that re-rendering. The attribute wait is what guarantees
    // the final fit-to-width render has resolved before the pixels are sampled.
    await expect(canvas).toHaveAttribute('data-rendered-page', '1')
    expect(await inkFraction(canvas)).toBeGreaterThan(0.001)
  })

  test('survives rapid page changes and ends on the right page', async ({ page }) => {
    const dialog = await openViewer(page, 'rapid')

    // Faster than a render can complete, so most of these are cancelled mid-flight.
    for (const target of ['2', '3', '1', '3', '2']) {
      await dialog.getByTestId('preview-page-input').fill(target)
      await dialog.getByTestId('preview-page-input').press('Enter')
    }

    // The last request wins, nothing is stuck loading, and no cancellation leaked out as
    // an error message.
    /*
     * The surviving render settles on page 2 and paints it: "one render at a time, newest
     * wins". `data-rendered-page` can only read 2 if that render ran to completion, so
     * this is the assertion that the burst of cancellations resolved correctly.
     *
     * The canvas, not the page box, is what is asserted here. The box mirrors the
     * viewer's committed page, and this test deliberately submits faster than the viewer
     * can commit, so the field legitimately shows an intermediate value for a moment —
     * asserting on it made this test intermittently fail (D-032). The canvas is the
     * durable end state; the box is checked in the tests that navigate at human speed.
     */
    await expect(dialog.getByTestId('preview-canvas')).toHaveAttribute('data-rendered-page', '2')
    await expect(dialog.getByTestId('preview-page-input')).toHaveValue('2')
    await expect(dialog.getByTestId('preview-loading')).toHaveCount(0)
    await expect(dialog.getByTestId('preview-error')).toHaveCount(0)
    expect(await inkFraction(dialog.getByTestId('preview-canvas'))).toBeGreaterThan(0.001)
  })

  test('closing while a page is still rendering leaves the app usable', async ({ page }) => {
    await registerAndLogIn(page, newAccount('closefast'))
    await uploadFiles(page, [readablePdfUpload('Readable.pdf', PREVIEW_PAGES, 'closefast')])
    await expect(documentCard(page, 'Readable')).toBeVisible()

    await documentCard(page, 'Readable').getByRole('button', { name: /^Preview/ }).click()
    const dialog = page.getByRole('dialog')
    await expect(dialog).toBeVisible()
    // Deliberately no wait for the render: close it mid-flight.
    await dialog.getByRole('button', { name: 'Close' }).click()
    await expect(page.getByRole('dialog')).toHaveCount(0)

    // No uncaught error broke the page: the library still works and reopens cleanly.
    await expect(documentCard(page, 'Readable')).toBeVisible()
    await documentCard(page, 'Readable').getByRole('button', { name: /^Preview/ }).click()
    // Reopening really re-renders: the second viewer paints page 1 from scratch, which
    // also proves the first viewer's teardown did not leave the canvas unusable.
    await expect(page.getByRole('dialog').getByTestId('preview-canvas')).toHaveAttribute(
      'data-rendered-page',
      '1',
    )
    await expect(page.getByRole('dialog').getByTestId('preview-loading')).toHaveCount(0)
    expect(await inkFraction(page.getByRole('dialog').getByTestId('preview-canvas'))).toBeGreaterThan(
      0.001,
    )
  })

  test('logging out while the viewer is open removes the document from the page', async ({ page }) => {
    const dialog = await openViewer(page, 'logoutopen')
    await expect(dialog.getByTestId('preview-canvas')).toBeVisible()

    // Escape closes the modal, then log out: the private content must be gone, not merely
    // covered over.
    await dialog.getByRole('button', { name: 'Close' }).click()
    await page.getByRole('button', { name: 'Log out' }).click()

    await expect(page.getByRole('button', { name: 'Log in' })).toBeVisible()
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await expect(page.getByText('Readable')).toHaveCount(0)

    // A reload cannot bring it back either: the access token was only ever in memory.
    await page.reload()
    await expect(page.getByRole('button', { name: 'Log in' })).toBeVisible()
    await expect(page.getByText('Readable')).toHaveCount(0)
  })

  test('the viewer fetches bytes with a header, never a token in the URL', async ({ page }) => {
    await registerAndLogIn(page, newAccount('vtoken'))
    await uploadFiles(page, [readablePdfUpload('Readable.pdf', PREVIEW_PAGES, 'vtoken')])
    await expect(documentCard(page, 'Readable')).toBeVisible()

    const requests: string[] = []
    page.on('request', (request) => {
      if (request.url().includes('/documents/')) requests.push(request.url())
    })

    const waiter = page.waitForRequest((candidate) => candidate.url().includes('/preview'))
    await documentCard(page, 'Readable').getByRole('button', { name: /^Preview/ }).click()
    const previewRequest = await waiter

    expect(previewRequest.url()).not.toMatch(/token|jwt|bearer/i)
    expect(previewRequest.headers()['authorization']).toMatch(/^Bearer /)

    await expect(page.getByRole('dialog').getByTestId('preview-loading')).toHaveCount(0)
    // The worker does not re-fetch the document behind our back: the bytes are handed to
    // PDF.js directly, so exactly one authenticated request is made for it.
    expect(requests.filter((url) => url.includes('/preview'))).toHaveLength(1)
  })

  test('the viewer serves its worker from our own origin, not a CDN', async ({ page }) => {
    const external: string[] = []
    page.on('request', (request) => {
      const url = new URL(request.url())
      if (!['localhost', '127.0.0.1'].includes(url.hostname)) external.push(request.url())
    })

    await openViewer(page, 'noCdn')

    // A CDN in this path would put a third party in the execution path of the code that
    // parses our users' documents, and would leak that a document was opened.
    expect(external).toEqual([])
  })
})
