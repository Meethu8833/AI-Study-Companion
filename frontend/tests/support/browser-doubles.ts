/**
 * Deterministic stand-ins for the browser APIs `src/auth/session.ts` depends on.
 *
 * jsdom supplies neither `BroadcastChannel` with cross-instance delivery nor
 * `navigator.locks`, and the real ones would make tests depend on timing. These doubles
 * are synchronous and observable, so every assertion is about behaviour, not about how
 * long something took.
 */

type Listener = (event: { data: unknown }) => void

/**
 * A BroadcastChannel that delivers to every other instance of the same name in this
 * process, and never back to the sender (matching the real API, which is what keeps
 * cross-tab logout from looping).
 */
export class FakeBroadcastChannel {
  private static peers = new Map<string, Set<FakeBroadcastChannel>>()

  readonly name: string
  private readonly listeners = new Set<Listener>()
  private closed = false

  constructor(name: string) {
    this.name = name
    const group = FakeBroadcastChannel.peers.get(name) ?? new Set<FakeBroadcastChannel>()
    group.add(this)
    FakeBroadcastChannel.peers.set(name, group)
  }

  /** Drop all channels, so one test's "tabs" never talk to the next test's. */
  static reset(): void {
    FakeBroadcastChannel.peers = new Map()
  }

  addEventListener(_type: 'message', listener: Listener): void {
    this.listeners.add(listener)
  }

  removeEventListener(_type: 'message', listener: Listener): void {
    this.listeners.delete(listener)
  }

  postMessage(data: unknown): void {
    if (this.closed) throw new Error('InvalidStateError: channel is closed')
    for (const peer of FakeBroadcastChannel.peers.get(this.name) ?? []) {
      if (peer === this || peer.closed) continue
      for (const listener of peer.listeners) listener({ data })
    }
  }

  close(): void {
    this.closed = true
    this.listeners.clear()
  }
}

/** A Web Locks double that runs tasks immediately; exclusivity is not what these tests probe. */
function immediateLocks() {
  return {
    request: <T>(_name: string, task: () => Promise<T>): Promise<T> => task(),
  }
}

/**
 * Install the doubles on globalThis for one test. Returns a teardown function.
 *
 * `broadcastChannel: false` simulates a browser without the API (older Safari), which the
 * session client must tolerate.
 */
export function installBrowserDoubles(options: { broadcastChannel?: boolean; webLocks?: boolean } = {}): () => void {
  const { broadcastChannel = true, webLocks = true } = options
  FakeBroadcastChannel.reset()

  const originalBroadcastChannel = Reflect.get(globalThis, 'BroadcastChannel')
  if (broadcastChannel) {
    Reflect.set(globalThis, 'BroadcastChannel', FakeBroadcastChannel)
  } else {
    Reflect.deleteProperty(globalThis, 'BroadcastChannel')
  }

  // jsdom's navigator is read-only, so patch the `locks` property on the existing object.
  const navigatorObject = globalThis.navigator as unknown as Record<string, unknown>
  const hadLocks = 'locks' in navigatorObject
  const originalLocks = navigatorObject.locks
  if (webLocks) {
    Object.defineProperty(navigatorObject, 'locks', { value: immediateLocks(), configurable: true, writable: true })
  } else if (hadLocks) {
    Reflect.deleteProperty(navigatorObject, 'locks')
  }

  return () => {
    if (originalBroadcastChannel === undefined) {
      Reflect.deleteProperty(globalThis, 'BroadcastChannel')
    } else {
      Reflect.set(globalThis, 'BroadcastChannel', originalBroadcastChannel)
    }
    if (hadLocks) {
      Object.defineProperty(navigatorObject, 'locks', { value: originalLocks, configurable: true, writable: true })
    } else {
      Reflect.deleteProperty(navigatorObject, 'locks')
    }
    FakeBroadcastChannel.reset()
  }
}
