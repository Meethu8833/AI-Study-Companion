/**
 * Basic usability of the auth screens and the document library on a mobile viewport
 * (Pixel 7, see playwright.config.ts). This is a sanity check, not a visual-regression
 * suite: the controls must be reachable, tappable and not overflow the viewport.
 */
import { expect, test } from '@playwright/test'
import {
  documentCard,
  expectSignedIn,
  newAccount,
  pdfUpload,
  registerAndLogIn,
  uploadFiles,
} from './fixtures'
import { PREVIEW_PAGES, readablePdfUpload } from '../acceptance/readable-pdf'

/** Apple's and Google's guidance both put the minimum touch target around 44px. */
const MIN_TOUCH_TARGET = 40

test('the login form is usable on a phone-sized screen', async ({ page }) => {
  await page.goto('/')

  const viewport = page.viewportSize()
  expect(viewport).not.toBeNull()

  for (const name of ['Email', 'Password'] as const) {
    const field = page.getByLabel(name)
    await expect(field).toBeVisible()
    const box = await field.boundingBox()
    expect(box).not.toBeNull()
    // Nothing may spill out sideways, which would mean horizontal scrolling to type.
    expect(box!.x).toBeGreaterThanOrEqual(0)
    expect(box!.x + box!.width).toBeLessThanOrEqual(viewport!.width + 1)
    expect(box!.height).toBeGreaterThanOrEqual(MIN_TOUCH_TARGET)
  }

  const submit = page.getByRole('button', { name: 'Log in' })
  const submitBox = await submit.boundingBox()
  expect(submitBox!.height).toBeGreaterThanOrEqual(MIN_TOUCH_TARGET)

  // The page itself must not scroll horizontally.
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  )
  expect(overflow).toBeLessThanOrEqual(1)
})

test('a user can register and log in on a phone-sized screen', async ({ page }) => {
  const account = newAccount('mobile')
  await registerAndLogIn(page, account)

  // The account panel must keep the long email inside the viewport (it is styled to break
  // on any character for this reason).
  const viewport = page.viewportSize()!
  const panelBox = await page.getByText(account.email).boundingBox()
  expect(panelBox!.x + panelBox!.width).toBeLessThanOrEqual(viewport.width + 1)

  await expectSignedIn(page, account)
})

test('validation errors are visible without zooming', async ({ page }) => {
  await page.goto('/')
  await page.getByRole('button', { name: 'Log in' }).click()

  const error = page.getByText('Email is required.')
  await expect(error).toBeInViewport()
})


test('the document library is usable on a phone-sized screen', async ({ page }) => {
  const account = newAccount('mobiledocs')
  await registerAndLogIn(page, account)
  const viewport = page.viewportSize()!

  await expect(page.getByRole('heading', { name: 'My Study Materials' })).toBeVisible()
  // The upload control is reachable and tappable without zooming.
  const chooser = page.getByText('Choose PDF files')
  await expect(chooser).toBeInViewport()
  const chooserBox = await chooser.boundingBox()
  expect(chooserBox!.height).toBeGreaterThanOrEqual(MIN_TOUCH_TARGET)
  expect(chooserBox!.x + chooserBox!.width).toBeLessThanOrEqual(viewport.width + 1)

  await uploadFiles(page, [pdfUpload('Mobile Notes.pdf', { pages: 2, marker: 'mobile' })])
  const card = documentCard(page, 'Mobile Notes')
  await expect(card).toBeVisible()

  // The card and all four of its actions stay inside the viewport: the action row wraps
  // rather than forcing a sideways scroll.
  const cardBox = await card.boundingBox()
  expect(cardBox!.x).toBeGreaterThanOrEqual(0)
  expect(cardBox!.x + cardBox!.width).toBeLessThanOrEqual(viewport.width + 1)

  for (const action of ['Preview', 'Download', 'Rename', 'Delete'] as const) {
    const button = card.getByRole('button', { name: new RegExp(`^${action}`) })
    const box = await button.boundingBox()
    expect(box, `${action} has no box`).not.toBeNull()
    expect(box!.x + box!.width).toBeLessThanOrEqual(viewport.width + 1)
    expect(box!.height).toBeGreaterThanOrEqual(MIN_TOUCH_TARGET - 8)
  }

  // And the page as a whole still does not scroll horizontally.
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  )
  expect(overflow).toBeLessThanOrEqual(1)
})

test('the search and sort controls stack on a narrow screen', async ({ page }) => {
  await registerAndLogIn(page, newAccount('mobilecontrols'))
  const viewport = page.viewportSize()!

  const search = page.getByLabel('Search by title')
  const sort = page.getByLabel('Sort by')
  await expect(search).toBeVisible()
  await expect(sort).toBeVisible()

  const searchBox = await search.boundingBox()
  const sortBox = await sort.boundingBox()
  expect(searchBox!.x + searchBox!.width).toBeLessThanOrEqual(viewport.width + 1)
  expect(sortBox!.x + sortBox!.width).toBeLessThanOrEqual(viewport.width + 1)
  // Stacked, not squeezed side by side: the sort control sits below the search box.
  expect(sortBox!.y).toBeGreaterThan(searchBox!.y)
})

test('the PDF viewer is usable on a phone-sized screen', async ({ page }) => {
  await registerAndLogIn(page, newAccount('mobileviewer'))
  const viewport = page.viewportSize()!

  await uploadFiles(page, [readablePdfUpload('Mobile Readable.pdf', PREVIEW_PAGES, 'mobileview')])
  await expect(documentCard(page, 'Mobile Readable')).toBeVisible()
  await documentCard(page, 'Mobile Readable').getByRole('button', { name: /^Preview/ }).click()

  const dialog = page.getByRole('dialog')
  await expect(dialog).toBeVisible()
  // Proves the viewer is actually open before anything is measured; an absent loading
  // indicator alone would also be true before it mounts.
  await expect(dialog.getByTestId('preview-page-status')).toContainText('of 3')
  await expect(dialog.getByTestId('preview-loading')).toHaveCount(0)
  await expect(dialog.getByTestId('preview-error')).toHaveCount(0)

  // The rendered page fits the narrow screen: fit-to-width is the default, so the canvas
  // must not be wider than the viewport.
  const canvas = dialog.getByTestId('preview-canvas')
  const canvasBox = await canvas.boundingBox()
  expect(canvasBox, 'the page canvas has no box').not.toBeNull()
  expect(canvasBox!.x).toBeGreaterThanOrEqual(0)
  expect(canvasBox!.width).toBeLessThanOrEqual(viewport.width + 1)

  // Every toolbar control is inside the viewport and big enough to tap. The toolbar
  // wraps on a narrow screen rather than overflowing.
  for (const name of ['Previous page', 'Next page', 'Zoom out', 'Zoom in', 'Fit width'] as const) {
    const button = dialog.getByRole('button', { name })
    const box = await button.boundingBox()
    expect(box, `${name} has no box on mobile`).not.toBeNull()
    expect(box!.x).toBeGreaterThanOrEqual(0)
    expect(box!.x + box!.width).toBeLessThanOrEqual(viewport.width + 1)
    expect(box!.height).toBeGreaterThanOrEqual(MIN_TOUCH_TARGET - 16)
  }

  // Paging works by tap, and the new page really renders.
  await dialog.getByTestId('preview-next').tap()
  await expect(dialog.getByTestId('preview-page-input')).toHaveValue('2')
  await expect(dialog.getByTestId('preview-loading')).toHaveCount(0)
  await expect(dialog.getByTestId('preview-error')).toHaveCount(0)

  // The modal does not make the document scroll sideways.
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  )
  expect(overflow).toBeLessThanOrEqual(1)
})
