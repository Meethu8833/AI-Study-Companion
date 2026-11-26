/**
 * Basic usability of the auth screens on a mobile viewport (Pixel 7, see
 * playwright.config.ts). This is a sanity check, not a visual-regression suite: the
 * controls must be reachable, tappable and not overflow the viewport.
 */
import { expect, test } from '@playwright/test'
import { expectSignedIn, newAccount, registerAndLogIn } from './fixtures'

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
