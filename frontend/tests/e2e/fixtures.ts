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
