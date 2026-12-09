/**
 * Helpers shared by the end-to-end specs.
 *
 * Every account is created by the test that needs it, with a unique address and a
 * generated password, so no test depends on data a developer happens to have and no real
 * credential can appear in a trace or screenshot.
 */
import { randomUUID } from 'node:crypto'
import { expect, type Page } from '@playwright/test'

export type TestAccount = { name: string; email: string; password: string }

/** A fresh account. The password is random per call, so it is a secret of this run only. */
export function newAccount(label = 'user'): TestAccount {
  const id = randomUUID()
  return {
    name: `Test ${label}`,
    // example.com is the IANA-reserved documentation domain. `.test` is rejected by the
    // backend's email-validator as a special-use name, which is correct behaviour (D-015).
    email: `e2e-${label}-${id}@example.com`,
    // Well above the 8-character minimum and never reused.
    password: `pw-${randomUUID()}`,
  }
}

/** Fill in and submit the registration form, ending on the login form. */
export async function registerThrough(page: Page, account: TestAccount): Promise<void> {
  await page.getByRole('button', { name: 'Create one' }).click()
  await page.getByLabel('Name').fill(account.name)
  await page.getByLabel('Email').fill(account.email)
  await page.getByLabel('Password').fill(account.password)
  await page.getByRole('button', { name: 'Create account' }).click()
  await expect(page.getByRole('status')).toHaveText('Account created. Please log in.')
}

/** Fill in and submit the login form. Does not assert the outcome. */
export async function submitLogin(page: Page, email: string, password: string): Promise<void> {
  await page.getByLabel('Email').fill(email)
  await page.getByLabel('Password').fill(password)
  await page.getByRole('button', { name: 'Log in' }).click()
}

/** The signed-in panel, identified by the email it shows. */
export async function expectSignedIn(page: Page, account: TestAccount): Promise<void> {
  await expect(page.getByText(account.email)).toBeVisible()
  await expect(page.getByRole('button', { name: 'Log out' })).toBeVisible()
}

export async function expectSignedOut(page: Page): Promise<void> {
  await expect(page.getByRole('button', { name: 'Log in' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Log out' })).toHaveCount(0)
}

/** Register, then log in, then confirm the signed-in state. */
export async function registerAndLogIn(page: Page, account: TestAccount): Promise<void> {
  await page.goto('/')
  await expectSignedOut(page)
  await registerThrough(page, account)
  await submitLogin(page, account.email, account.password)
  await expectSignedIn(page, account)
}

/** Everything the page has in Web Storage, for the no-token-in-storage assertions. */
export async function readWebStorage(page: Page): Promise<{ local: string; session: string }> {
  return page.evaluate(() => {
    const dump = (storage: Storage) => {
      const entries: string[] = []
      for (let index = 0; index < storage.length; index += 1) {
        const key = storage.key(index)
        if (key === null) continue
        entries.push(`${key}=${storage.getItem(key) ?? ''}`)
      }
      return entries.join('\n')
    }
    return { local: dump(window.localStorage), session: dump(window.sessionStorage) }
  })
}

// --------------------------------------------------------------------------------------
// Document fixtures (Phase 3)
// --------------------------------------------------------------------------------------

/**
 * A minimal, genuinely valid PDF, built by hand.
 *
 * Written out rather than generated with a library so the end-to-end tests add no
 * dependency, and so the bytes are visible here: this is the real thing the backend's
 * signature and structure checks run against, not a stub.
 */
export function makePdfBytes(options: { pages?: number; marker?: string } = {}): Buffer {
  const pageCount = options.pages ?? 1
  const marker = options.marker ?? ''

  const objects: string[] = []
  // 1: catalog, 2: pages tree, 3..: one page object each, then a shared empty content stream.
  const pageIds = Array.from({ length: pageCount }, (_unused, index) => 3 + index)
  const contentId = 3 + pageCount

  objects.push('<< /Type /Catalog /Pages 2 0 R >>')
  objects.push(`<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageCount} >>`)
  for (const _pageId of pageIds) {
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents ${contentId} 0 R /Resources << >> >>`,
    )
  }
  // The marker changes the bytes (and so the SHA-256) without changing the structure,
  // which is how two *different* documents are produced for the listing tests.
  const streamBody = marker ? `% ${marker}` : ''
  objects.push(`<< /Length ${streamBody.length} >>\nstream\n${streamBody}\nendstream`)

  let pdf = '%PDF-1.4\n'
  const offsets: number[] = []
  objects.forEach((body, index) => {
    offsets.push(pdf.length)
    pdf += `${index + 1} 0 obj\n${body}\nendobj\n`
  })

  const xrefOffset = pdf.length
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (const offset of offsets) {
    pdf += `${String(offset).padStart(10, '0')} 00000 n \n`
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`

  return Buffer.from(pdf, 'latin1')
}

/** A file payload for Playwright's `setInputFiles`. */
export function pdfUpload(name: string, options: { pages?: number; marker?: string } = {}) {
  return { name, mimeType: 'application/pdf', buffer: makePdfBytes(options) }
}

/** A file that is not a PDF at all, however it is named. */
export function fakePdfUpload(name = 'not-really.pdf') {
  return { name, mimeType: 'application/pdf', buffer: Buffer.from('This is plain text, not a PDF.') }
}

/** Upload one or more files through the library's file input and wait for them to finish. */
export async function uploadFiles(
  page: Page,
  files: Array<{ name: string; mimeType: string; buffer: Buffer }>,
): Promise<void> {
  await page.getByLabel('Choose PDF files').setInputFiles(files)
}

/** The library's document cards, located by their heading. */
export function documentCard(page: Page, title: string) {
  return page.getByTestId('document-item').filter({ has: page.getByRole('heading', { name: title }) })
}
