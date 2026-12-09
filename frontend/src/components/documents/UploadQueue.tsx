import { formatFileSize } from '../../documents/format'
import type { UploadItem } from '../../documents/types'

/**
 * The upload queue: one row per selected file, with its own status and its own error.
 *
 * Progress is shown only when the browser reported a real total. An upload with no total
 * gets an indeterminate indicator rather than a fabricated percentage.
 */
export function UploadQueue({
  items,
  onRetry,
  onCancel,
  onRemove,
  onClearFinished,
}: {
  items: UploadItem[]
  onRetry: (id: string) => void
  onCancel: (id: string) => void
  onRemove: (id: string) => void
  onClearFinished: () => void
}) {
  if (items.length === 0) return null

  const finished = items.filter(
    (item) => item.status === 'done' || item.status === 'error' || item.status === 'cancelled',
  ).length

  return (
    <section aria-labelledby="upload-queue-heading" className="mt-4">
      <div className="flex items-center justify-between gap-2">
        <h3 id="upload-queue-heading" className="text-sm font-semibold text-slate-700">
          Uploads ({items.length})
        </h3>
        {finished > 0 ? (
          <button
            type="button"
            onClick={onClearFinished}
            className="text-sm font-medium text-slate-500 hover:text-slate-700 focus:outline-none focus-visible:underline"
          >
            Clear finished
          </button>
        ) : null}
      </div>

      <ul className="mt-2 space-y-2">
        {items.map((item) => (
          <li
            key={item.id}
            data-testid="upload-item"
            className="rounded-lg border border-slate-200 bg-white p-3"
          >
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-medium text-slate-800" title={item.file.name}>
                  {item.file.name}
                </p>
                <p className="text-xs text-slate-500">
                  {formatFileSize(item.file.size)} · <StatusText item={item} />
                </p>
              </div>
              <ItemActions item={item} onRetry={onRetry} onCancel={onCancel} onRemove={onRemove} />
            </div>

            {item.status === 'uploading' ? <ProgressBar item={item} /> : null}

            {item.error ? (
              // role=alert so each failure is announced on its own, which is why errors are
              // per item rather than one shared banner.
              <p role="alert" className="mt-2 text-xs text-red-600">
                {item.error}
              </p>
            ) : null}
          </li>
        ))}
      </ul>
    </section>
  )
}

function StatusText({ item }: { item: UploadItem }) {
  switch (item.status) {
    case 'queued':
      return <span>Waiting…</span>
    case 'uploading':
      return (
        <span>
          {item.indeterminate || item.progress === null
            ? 'Uploading…'
            : `Uploading ${Math.round(item.progress * 100)}%`}
        </span>
      )
    case 'done':
      return <span className="text-green-700">Uploaded</span>
    case 'cancelled':
      return <span>Cancelled</span>
    case 'error':
      return <span className="text-red-600">Failed</span>
  }
}

function ProgressBar({ item }: { item: UploadItem }) {
  const determinate = !item.indeterminate && item.progress !== null
  const percentage = determinate ? Math.round((item.progress ?? 0) * 100) : undefined

  return (
    <div
      role="progressbar"
      aria-label={`Uploading ${item.file.name}`}
      // No aria-valuenow when the total is unknown: that is what tells assistive
      // technology the progress is indeterminate, instead of implying a false value.
      aria-valuenow={percentage}
      aria-valuemin={determinate ? 0 : undefined}
      aria-valuemax={determinate ? 100 : undefined}
      className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-slate-200"
    >
      <div
        className={`h-full rounded-full bg-indigo-500 ${determinate ? 'transition-all' : 'w-1/3 animate-pulse'}`}
        style={determinate ? { width: `${percentage}%` } : undefined}
      />
    </div>
  )
}

function ItemActions({
  item,
  onRetry,
  onCancel,
  onRemove,
}: {
  item: UploadItem
  onRetry: (id: string) => void
  onCancel: (id: string) => void
  onRemove: (id: string) => void
}) {
  const buttonClass =
    'rounded px-2 py-1 text-xs font-semibold text-slate-600 transition hover:bg-slate-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-300'

  if (item.status === 'uploading' || item.status === 'queued') {
    return (
      <button type="button" onClick={() => onCancel(item.id)} className={buttonClass}>
        Cancel
        <span className="sr-only"> uploading {item.file.name}</span>
      </button>
    )
  }

  return (
    <div className="flex shrink-0 gap-1">
      {/* A retry is offered only when re-sending could actually succeed: an invalid PDF or
          a duplicate would fail identically, so no button is shown for those. */}
      {item.retryable && (item.status === 'error' || item.status === 'cancelled') ? (
        <button type="button" onClick={() => onRetry(item.id)} className={buttonClass}>
          Retry
          <span className="sr-only"> uploading {item.file.name}</span>
        </button>
      ) : null}
      <button type="button" onClick={() => onRemove(item.id)} className={buttonClass}>
        Dismiss
        <span className="sr-only"> {item.file.name} from the upload list</span>
      </button>
    </div>
  )
}
