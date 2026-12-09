/** Mirrors `app/schemas/document.py`. Deliberately has no storage key or path. */
export type Document = {
  id: string
  title: string
  original_filename: string
  mime_type: string
  file_size: number
  page_count: number
  checksum: string
  status: DocumentStatus
  created_at: string
  updated_at: string
}

/** Phase 3 only ever returns `uploaded`; Phase 4 adds processing states. */
export type DocumentStatus = 'uploaded'

export type DocumentListResponse = {
  items: Document[]
  total: number
  page: number
  page_size: number
  pages: number
  sort: DocumentSort
  search: string | null
}

/** The backend's allow-list (`DocumentSort`). Any other value is a 422. */
export type DocumentSort = '-created_at' | 'created_at' | 'title' | '-title' | '-file_size' | 'file_size'

export const SORT_OPTIONS: ReadonlyArray<{ value: DocumentSort; label: string }> = [
  { value: '-created_at', label: 'Newest first' },
  { value: 'created_at', label: 'Oldest first' },
  { value: 'title', label: 'Title (A–Z)' },
  { value: '-title', label: 'Title (Z–A)' },
  { value: '-file_size', label: 'Largest first' },
  { value: 'file_size', label: 'Smallest first' },
]

export type DocumentDeletedResponse = {
  id: string
  deleted: true
  storage_deleted: boolean
}

/** One file in the upload queue. */
export type UploadItem = {
  /** Stable client-side id; the file name is not unique enough for a React key. */
  id: string
  file: File
  status: UploadStatus
  /** 0..1 while uploading, null when the browser reports no total. */
  progress: number | null
  /** True when progress is unknown, so the UI shows a spinner instead of a bar. */
  indeterminate: boolean
  error: string | null
  /**
   * False for errors that re-uploading cannot fix (an invalid PDF, a duplicate), so the
   * UI offers no pointless retry.
   */
  retryable: boolean
  /** Set once the upload succeeds. */
  document: Document | null
}

export type UploadStatus = 'queued' | 'uploading' | 'done' | 'error' | 'cancelled'
