/**
 * The upload queue: one request per file, at most two at a time.
 *
 * Design points that the tests pin down:
 *
 * - **One file per request.** A rejected file (invalid PDF, duplicate) fails on its own and
 *   the rest of the batch still completes.
 * - **Concurrency 2.** Enough to use the connection, low enough not to saturate a slow
 *   uplink or to make per-file progress meaningless.
 * - **No invented progress.** The fraction comes from the browser's real upload events;
 *   when it reports no total, the item is marked indeterminate and the UI shows a spinner.
 * - **Unmount safety.** Every in-flight request is aborted on unmount and no state is set
 *   afterwards, so a navigating-away user never triggers a React warning or a stray write.
 * - **No duplicate requests from repeated clicks.** An item leaves `queued` before its
 *   request starts, so it cannot be picked up twice.
 * - **Exactly one request per item, StrictMode included.** The `setItems` updater is pure:
 *   it only chooses which items move to `uploading`. Requests are started afterwards, from
 *   an effect, and a ref records which item ids have been sent. React invokes updaters
 *   twice in development StrictMode to surface impure ones, so starting a request from
 *   inside an updater would send every upload twice (D-033).
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { describeError, uploadDocument } from './api'
import { validateFileForUpload } from './format'
import type { Document, UploadItem } from './types'

export const MAX_CONCURRENT_UPLOADS = 2

type QueueState = {
  items: UploadItem[]
  /** Queue or start files. Invalid ones are added already failed, with no request sent. */
  enqueue: (files: File[]) => void
  retry: (id: string) => void
  cancel: (id: string) => void
  remove: (id: string) => void
  /** Forget everything that is no longer in flight. */
  clearFinished: () => void
  activeCount: number
}

let sequence = 0
function nextId(): string {
  sequence += 1
  return `upload-${sequence}-${Date.now()}`
}

export function useUploadQueue(options: { onUploaded?: (document: Document) => void } = {}): QueueState {
  const [items, setItems] = useState<UploadItem[]>([])

  // Refs rather than state: the pump reads these synchronously, and reading them from
  // state would mean acting on a value from a previous render.
  const controllers = useRef(new Map<string, AbortController>())
  const mounted = useRef(true)
  // Ids that already have a request in flight or finished. Guards against a second
  // request for the same item when React re-runs the launch effect or re-renders.
  const started = useRef(new Set<string>())
  const onUploaded = useRef(options.onUploaded)

  // Kept current in an effect rather than assigned during render, so a render that React
  // discards cannot leave a stale callback behind.
  useEffect(() => {
    onUploaded.current = options.onUploaded
  }, [options.onUploaded])

  useEffect(() => {
    mounted.current = true
    // Captured here so the cleanup uses the map this effect saw, which is what the
    // exhaustive-deps rule asks for even though the ref itself never changes identity.
    const inFlight = controllers.current
    const sent = started.current
    return () => {
      // Unmounting cancels everything in flight; without this, XHR callbacks would keep
      // firing into an unmounted component.
      mounted.current = false
      for (const controller of inFlight.values()) controller.abort()
      inFlight.clear()
      // A StrictMode remount runs this cleanup and then re-mounts with the same state;
      // clearing lets the surviving `uploading` items be sent exactly once afterwards.
      sent.clear()
    }
  }, [])

  /** Update one item, ignoring the write if the component has gone away. */
  const patch = useCallback((id: string, changes: Partial<UploadItem>) => {
    if (!mounted.current) return
    setItems((current) => current.map((item) => (item.id === id ? { ...item, ...changes } : item)))
  }, [])

  const runOne = useCallback(
    async (item: UploadItem) => {
      const controller = new AbortController()
      controllers.current.set(item.id, controller)
      patch(item.id, { status: 'uploading', progress: 0, indeterminate: false, error: null })

      try {
        const outcome = await uploadDocument({
          file: item.file,
          signal: controller.signal,
          onProgress: (progress) => {
            patch(item.id, {
              progress: progress.fraction,
              indeterminate: !progress.determinate,
            })
          },
        })

        if (outcome.ok) {
          patch(item.id, {
            status: 'done',
            progress: 1,
            indeterminate: false,
            error: null,
            document: outcome.document,
          })
          if (mounted.current) onUploaded.current?.(outcome.document)
        } else {
          patch(item.id, {
            status: 'error',
            error: outcome.message,
            retryable: outcome.retryable,
            progress: null,
            indeterminate: false,
          })
        }
      } catch (error) {
        if (controller.signal.aborted) {
          // A cancel or an unmount. Only record it if the component still exists.
          patch(item.id, { status: 'cancelled', progress: null, indeterminate: false, error: null })
        } else {
          patch(item.id, {
            status: 'error',
            error: describeError(error),
            retryable: true,
            progress: null,
            indeterminate: false,
          })
        }
      } finally {
        controllers.current.delete(item.id)
      }
    },
    [patch],
  )

  /**
   * Start queued uploads up to the concurrency limit.
   *
   * The updater is pure: it only decides which items move from `queued` to `uploading`,
   * which is what makes two rapid clicks unable to claim the same slot. It starts nothing,
   * because React may call it more than once for a single update (StrictMode does so in
   * development on purpose); the requests are started by the effect below instead.
   */
  const pump = useCallback(() => {
    if (!mounted.current) return
    setItems((current) => {
      const active = current.filter((item) => item.status === 'uploading').length
      const slots = MAX_CONCURRENT_UPLOADS - active
      if (slots <= 0) return current

      const starting = current.filter((item) => item.status === 'queued').slice(0, slots)
      if (starting.length === 0) return current

      const startingIds = new Set(starting.map((item) => item.id))
      return current.map((item) =>
        startingIds.has(item.id) ? { ...item, status: 'uploading' as const } : item,
      )
    })
  }, [])

  /**
   * Send a request for every item that has just become `uploading`.
   *
   * `started` is the single source of truth for "a request exists for this item", so a
   * re-run of this effect — a second render pass, a StrictMode remount, an unrelated state
   * change — cannot send a second one. An id is cleared again only by `retry`, which is
   * what keeps a deliberate retry working.
   */
  useEffect(() => {
    for (const item of items) {
      if (item.status !== 'uploading') continue
      if (started.current.has(item.id)) continue
      started.current.add(item.id)
      void runOne(item)
    }
  }, [items, runOne])

  // Whenever the queue changes, fill any free slot.
  useEffect(() => {
    if (items.some((item) => item.status === 'queued')) pump()
  }, [items, pump])

  const enqueue = useCallback((files: File[]) => {
    if (files.length === 0) return
    const additions: UploadItem[] = files.map((file) => {
      const problem = validateFileForUpload(file)
      return {
        id: nextId(),
        file,
        // A file that fails the client check is added as a visible failure rather than
        // silently dropped, and no request is sent for it.
        status: problem ? 'error' : 'queued',
        progress: null,
        indeterminate: false,
        error: problem,
        // Choosing a different file is the fix, not retrying this one.
        retryable: false,
        document: null,
      }
    })
    setItems((current) => [...current, ...additions])
  }, [])

  const retry = useCallback((id: string) => {
    // Allow a new request for this item; without this the launch effect would skip it.
    started.current.delete(id)
    setItems((current) =>
      current.map((item) =>
        // Only a failed or cancelled item can be retried, and only if retrying could help.
        item.id === id && (item.status === 'error' || item.status === 'cancelled') && item.retryable
          ? { ...item, status: 'queued', error: null, progress: null, indeterminate: false }
          : item,
      ),
    )
  }, [])

  const cancel = useCallback((id: string) => {
    controllers.current.get(id)?.abort()
    setItems((current) =>
      current.map((item) =>
        item.id === id && (item.status === 'queued' || item.status === 'uploading')
          ? { ...item, status: 'cancelled', progress: null, indeterminate: false }
          : item,
      ),
    )
  }, [])

  const remove = useCallback((id: string) => {
    controllers.current.get(id)?.abort()
    setItems((current) => current.filter((item) => item.id !== id))
  }, [])

  const clearFinished = useCallback(() => {
    setItems((current) =>
      current.filter((item) => item.status === 'queued' || item.status === 'uploading'),
    )
  }, [])

  return {
    items,
    enqueue,
    retry,
    cancel,
    remove,
    clearFinished,
    activeCount: items.filter((item) => item.status === 'uploading').length,
  }
}
