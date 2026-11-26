/**
 * Global setup for Vitest (jsdom) runs.
 *
 * Nothing here contacts a real server: every test installs its own fetch double. jsdom
 * provides no fetch, so an un-stubbed call fails loudly instead of reaching the network.
 */
import { afterEach } from 'vitest'
import { cleanup } from '@testing-library/react'

afterEach(() => {
  cleanup()
})
