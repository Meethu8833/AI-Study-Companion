/**
 * Cross-tab logout (D-019) with two real tabs in one browser context.
 *
 * Two pages in the same Playwright context are two tabs of one browser profile: they
 * share cookies and a real `BroadcastChannel`, which is exactly what this feature needs.
 */
import { expect, test } from '@playwright/test'
import { expectSignedIn, expectSignedOut, newAccount, registerAndLogIn } from './fixtures'

test('logging out in one tab logs the other tab out', async ({ context, page }) => {
  const account = newAccount('crosstab')
  await registerAndLogIn(page, account)

  const secondTab = await context.newPage()
  await secondTab.goto('/')
  await expectSignedIn(secondTab, account)

  // Count the revocation requests the second tab makes: it must make none. The server
  // session is shared and the first tab has already revoked it.
  const secondTabLogoutCalls: string[] = []
  secondTab.on('request', (request) => {
    if (request.url().includes('/auth/logout')) secondTabLogoutCalls.push(request.url())
  })

  await page.getByRole('button', { name: 'Log out' }).click()
  await expectSignedOut(page)

  // The second tab reacts to the broadcast, with no polling and no reload.
  await expectSignedOut(secondTab)
  expect(secondTabLogoutCalls).toEqual([])

  // Neither tab can get back in: the refresh cookie was revoked server-side.
  await secondTab.reload()
  await expectSignedOut(secondTab)

  await secondTab.close()
})

test('logging in again in one tab does not disturb the other', async ({ context, page }) => {
  const account = newAccount('relogin')
  await registerAndLogIn(page, account)

  const secondTab = await context.newPage()
  await secondTab.goto('/')
  await expectSignedIn(secondTab, account)

  // A login is not a session end, so the other tab must stay signed in.
  await page.reload()
  await expectSignedIn(page, account)
  await expectSignedIn(secondTab, account)

  await secondTab.close()
})
