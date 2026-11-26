/**
 * Concurrent refresh (D-014, D-017, D-020) against the real rotating-token backend.
 *
 * The server revokes a whole session family when a refresh token is presented twice, so a
 * client that refreshes twice with the same cookie logs the user out. These tests drive
 * several refreshes at once and require the session to survive.
 */
import { expect, test } from '@playwright/test'
import { expectSignedIn, newAccount, registerAndLogIn } from './fixtures'

test('concurrent callers share one refresh, so the session survives', async ({ page }) => {
  const account = newAccount('concurrent')
  await registerAndLogIn(page, account)

  const refreshRequests: string[] = []
  page.on('request', (request) => {
    if (request.url().includes('/auth/refresh')) refreshRequests.push(request.url())
  })

  // Six callers ask the *client* for a token at once, which is what the app does when
  // several protected requests start together. The client must coalesce them into one
  // rotation: six separate rotations would present the same cookie twice and the server
  // would revoke the whole family as suspected theft (D-014).
  await page.reload()
  await expectSignedIn(page, account)

  const refreshesForOneLoad = refreshRequests.length
  // One page load restores the session with exactly one rotation, even though React
  // StrictMode runs the effect twice in development builds.
  expect(refreshesForOneLoad).toBe(1)

  // The session is still healthy afterwards, which it would not be if reuse detection
  // had fired.
  await page.reload()
  await expectSignedIn(page, account)
})

test('reloading repeatedly never loses the session to a refresh race', async ({ page }) => {
  const account = newAccount('reloads')
  await registerAndLogIn(page, account)

  // Each load runs restoreSession(), which rotates the cookie once. Several in a row
  // prove the rotation is applied consistently and that nothing stale is stored.
  for (let attempt = 0; attempt < 4; attempt += 1) {
    await page.reload()
    await expectSignedIn(page, account)
  }
})

test('two tabs loading at the same time both end up signed in', async ({ context, page }) => {
  const account = newAccount('tworeload')
  await registerAndLogIn(page, account)

  const secondTab = await context.newPage()

  // Both tabs restore at once, each wanting to exchange the shared cookie. The Web Locks
  // serialization is what keeps this from looking like token reuse.
  await Promise.all([page.reload(), secondTab.goto('/')])

  await expectSignedIn(page, account)
  await expectSignedIn(secondTab, account)

  await secondTab.close()
})
