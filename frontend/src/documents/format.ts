/** Display helpers and the client-side pre-checks. The server stays authoritative. */
import { ACCEPTED_EXTENSION, ACCEPTED_MIME_TYPE, MAX_UPLOAD_SIZE_BYTES, MAX_UPLOAD_SIZE_LABEL } from './api'

/** A human-readable file size. Uses binary units, matching the 50 MiB limit. */
export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—'
  if (bytes < 1024) return `${bytes} B`
  const units = ['KB', 'MB', 'GB']
  let value = bytes / 1024
  let unitIndex = 0
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024
    unitIndex += 1
  }
  // One decimal below 10, none above: "1.4 MB", "983 KB".
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unitIndex]}`
}

/** An absolute date, so a document's age is never ambiguous. */
export function formatUploadDate(isoDate: string): string {
  const date = new Date(isoDate)
  if (Number.isNaN(date.getTime())) return '—'
  return date.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })
}

export function formatPageCount(pages: number): string {
  return `${pages} ${pages === 1 ? 'page' : 'pages'}`
}

export const STATUS_LABELS: Record<string, string> = {
  uploaded: 'Uploaded',
}

export function formatStatus(status: string): string {
  return STATUS_LABELS[status] ?? status
}

/**
 * Pre-flight check on a chosen file, for immediate feedback only.
 *
 * Returns a message, or null when the file looks acceptable. A file that passes here can
 * still be rejected by the server (a .pdf that is not really a PDF, a duplicate), which is
 * the authoritative answer; this only avoids spending an upload on an obvious mistake.
 */
export function validateFileForUpload(file: File): string | null {
  const hasPdfExtension = file.name.toLowerCase().endsWith(ACCEPTED_EXTENSION)
  // The browser's type is a guess from the extension and is often empty or generic, so a
  // wrong-looking type is only rejected when the extension disagrees too.
  if (!hasPdfExtension) return 'Only PDF files can be uploaded.'
  if (file.type && file.type !== ACCEPTED_MIME_TYPE && !file.type.includes('pdf')) {
    if (!file.type.startsWith('application/octet-stream')) {
      return 'Only PDF files can be uploaded.'
    }
  }
  if (file.size === 0) return 'This file is empty.'
  if (file.size > MAX_UPLOAD_SIZE_BYTES) {
    return `This file is ${formatFileSize(file.size)}, over the ${MAX_UPLOAD_SIZE_LABEL} limit.`
  }
  return null
}

/** The default title the backend would derive, used for the rename dialog's initial value. */
export function titleFromFilename(filename: string): string {
  const withoutExtension = filename.replace(/\.[^./\\]+$/, '')
  return withoutExtension.trim() || filename
}
