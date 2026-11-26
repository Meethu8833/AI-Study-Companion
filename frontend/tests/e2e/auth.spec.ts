/**
 * Authentication in a real browser: registration, login, reload, logout and the
 * token-storage guarantee.
 */
import { expect, test } from '@playwright/test'
import { API_BASE_URL } from './env'
import {
  expectSignedIn,
  expectSignedOut,
  newAccount,
  readWebStorage,
  registerAndLogIn,
  registerThrough,
  submitLogin,
} from './fixtures'

test('a new user can register', async ({ page }) => {
  const account = newAccount('register')
  await page.goto('/')
  await registerThrough(page, account)

  // Registration does not log the user in; it hands over to the login form with the
  // address already filled in.
  await expect(page.getByLabel('Email')).toHaveValue(account.email)
  await expect(page.getByRole('button', { name: 'Log in' })).toBeVisible()
})

test('registering an address twice is refused', async ({ page }) => {
  const account = newAccount('duplicate')
  await page.goto('/')
  await registerThrough(page, account)

  await page.getByRole('button', { name: 'Create one' }).click()
  await page.getByLabel('Name').fill(account.name)
  await page.getByLabel('Email').fill(account.email)
  await page.getByLabel('Password').fill(account.password)
  await page.getByRole('button', { name: 'Create account' }).click()

  await expect(page.getByRole('alert')).toHaveText('An account with this email already exists.')
})

test('a registered user can log in', async ({ page }) => {
  const account = newAccount('login')
  await registerAndLogIn(page, account)
  await expect(page.getByText(account.name)).toBeVisible()
})

test('invalid credentials are refused without revealing which part was wrong', async ({ page }) => {
  const account = newAccount('invalid')
  await page.goto('/')
  await registerThrough(page, account)

  await submitLogin(page, account.email, 'definitely-not-the-password')
  await expect(page.getByRole('alert')).toHaveText('Incorrect email or password.')

  // An unknown address gets exactly the same answer, so the form does not disclose
  // whether an account exists.
  await submitLogin(page, newAccount('nobody').email, 'definitely-not-the-password')
  await expect(page.getByRole('alert')).toHaveText('Incorrect email or password.')

  await expectSignedOut(page)
  // The password field is cleared after a rejected attempt.
  await expect(page.getByLabel('Password')).toHaveValue('')
})

test('the session survives a page reload', async ({ page }) => {
  const account = newAccount('reload')
  await registerAndLogIn(page, account)

  await page.reload()

  // The access token is in memory only, so this proves the refresh cookie was stored and
  // replayed: the app silently exchanges it for a new access token on load.
  await expectSignedIn(page, account)
})

test('the session survives opening the app in a new tab', async ({ context, page }) => {
  const account = newAccount('newtab')
  await registerAndLogIn(page, account)

  const secondTab = await context.newPage()
  await secondTab.goto('/')
  await expectSignedIn(secondTab, account)

  await secondTab.close()
})

test('logging out returns to the login screen and does not survive a reload', async ({ page }) => {
  const account = newAccount('logout')
  await registerAndLogIn(page, account)

  await page.getByRole('button', { name: 'Log out' }).click()
  await expectSignedOut(page)

  // The refresh cookie was revoked and cleared, so a reload must not restore the session.
  await page.reload()
  await expectSignedOut(page)
})

test('a protected view is not reachable while logged out', async ({ page }) => {
  await page.goto('/')
  await expectSignedOut(page)

  // While logged out the app shows the auth screen and no account data at all. The
  // backend agrees: /auth/me without a token is a 401.
  await expect(page.getByText('Signed in as')).toHaveCount(0)

  // Absolute URL: a relative one would resolve against baseURL, which is the static
  // frontend server and answers every path with index.html.
  const response = await page.request.get(`${API_BASE_URL}/auth/me`, { failOnStatusCode: false })
  expect(response.status()).toBe(401)
})

test('tokens are never written to localStorage or sessionStorage', async ({ page }) => {
  const account = newAccount('storage')
  await registerAndLogIn(page, account)

  const afterLogin = await readWebStorage(page)
  expect(afterLogin.local).toBe('')
  expect(afterLogin.session).toBe('')
  expect(afterLogin.local).not.toContain(account.password)

  await page.reload()
  await expectSignedIn(page, account)

  const afterReload = await readWebStorage(page)
  expect(afterReload.local).toBe('')
  expect(afterReload.session).toBe('')

  // The refresh cookie must be HttpOnly (so script cannot read it) and scoped to the
  // auth path, which is why document.cookie is empty here.
  const scriptVisibleCookies = await page.evaluate(() => document.cookie)
  expect(scriptVisibleCookies).toBe('')

  const cookies = await page.context().cookies()
  const refreshCookie = cookies.find((cookie) => cookie.name === 'refresh_token')
  expect(refreshCookie).toBeDefined()
  expect(refreshCookie?.httpOnly).toBe(true)
  expect(refreshCookie?.path).toBe('/api/v1/auth')
  expect(refreshCookie?.sameSite).toBe('Lax')
})

test('client-side validation blocks an empty login form', async ({ page }) => {
  await page.goto('/')
  await page.getByRole('button', { name: 'Log in' }).click()

  await expect(page.getByText('Email is required.')).toBeVisible()
  await expect(page.getByText('Password is required.')).toBeVisible()
})

test('a logout the server never received is reported, not silently swallowed', async ({ page }) => {
  const account = newAccount('logoutfail')
  await registerAndLogIn(page, account)

  // Make the revocation request fail at the network level, as an offline client would.
  await page.route(/\/auth\/logout$/, (route) => route.abort('failed'))

  await page.getByRole('button', { name: 'Log out' }).click()

  // The device is signed out regardless: no usable token may be left behind.
  await expectSignedOut(page)
  // And the user is told the server session may still be live, instead of being shown a
  // clean login screen that implies a successful revocation.
  await expect(page.getByRole('alert').filter({ hasText: /server/i })).toBeVisible()

  // The server session really is still active, which is what the warning claims: with the
  // route restored, a reload exchanges the surviving cookie and signs the user back in.
  await page.unroute(/\/auth\/logout$/)
  await page.reload()
  await expectSignedIn(page, account)
})
