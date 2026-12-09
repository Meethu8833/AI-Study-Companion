/** Display formatting and the client-side pre-checks. Pure functions, no DOM. */
import { describe, expect, it } from 'vitest'
import { isRetryable, MAX_UPLOAD_SIZE_BYTES } from '../../src/documents/api'
import {
  formatFileSize,
  formatPageCount,
  formatStatus,
  formatUploadDate,
  titleFromFilename,
  validateFileForUpload,
} from '../../src/documents/format'
import { makeNonPdfFile, makeOversizedFile, makePdfFile } from '../support/documents'

describe('formatFileSize', () => {
  it.each([
    [0, '0 B'],
    [1, '1 B'],
    [1023, '1023 B'],
    [1024, '1.0 KB'],
    [1536, '1.5 KB'],
    [1024 * 1024, '1.0 MB'],
    [52_428_800, '50 MB'],
    [1024 * 1024 * 1024, '1.0 GB'],
  ])('formats %i bytes as %s', (bytes, expected) => {
    expect(formatFileSize(bytes)).toBe(expected)
  })

  it('does not fail on a nonsensical size', () => {
    expect(formatFileSize(-1)).toBe('—')
    expect(formatFileSize(Number.NaN)).toBe('—')
  })
})

describe('formatPageCount', () => {
  it('uses the singular for one page', () => {
    expect(formatPageCount(1)).toBe('1 page')
    expect(formatPageCount(2)).toBe('2 pages')
    expect(formatPageCount(0)).toBe('0 pages')
  })
})

describe('formatUploadDate', () => {
  it('renders a readable date', () => {
    expect(formatUploadDate('2026-11-01T10:00:00Z')).toMatch(/2026/)
  })

  it('does not fail on an unparseable value', () => {
    expect(formatUploadDate('not-a-date')).toBe('—')
  })
})

describe('formatStatus', () => {
  it('labels the uploaded state', () => {
    expect(formatStatus('uploaded')).toBe('Uploaded')
  })

  it('falls back to the raw value for an unknown state', () => {
    // Phase 4 adds states; an unlabelled one must still render something.
    expect(formatStatus('extracting')).toBe('extracting')
  })
})

describe('validateFileForUpload', () => {
  it('accepts a normal PDF', () => {
    expect(validateFileForUpload(makePdfFile('notes.pdf'))).toBeNull()
  })

  it('accepts an uppercase extension', () => {
    expect(validateFileForUpload(makePdfFile('NOTES.PDF'))).toBeNull()
  })

  it('rejects a non-PDF extension', () => {
    expect(validateFileForUpload(makeNonPdfFile('notes.txt'))).toMatch(/PDF/)
  })

  it('rejects an empty file', () => {
    expect(validateFileForUpload(makePdfFile('empty.pdf', 0))).toMatch(/empty/)
  })

  it('rejects a file over the limit, naming the limit', () => {
    const message = validateFileForUpload(makeOversizedFile())
    expect(message).toContain('50 MB')
  })

  it('accepts a file exactly at the limit', () => {
    // The server decides the boundary; the client must not reject what the server allows.
    expect(validateFileForUpload(makePdfFile('exact.pdf', MAX_UPLOAD_SIZE_BYTES))).toBeNull()
  })

  it('accepts a .pdf the browser typed as octet-stream', () => {
    // Several real clients report this for a PDF; the server validates the bytes.
    const file = makePdfFile('notes.pdf')
    Object.defineProperty(file, 'type', { value: 'application/octet-stream' })
    expect(validateFileForUpload(file)).toBeNull()
  })

  it('accepts a .pdf with no type at all', () => {
    const file = makePdfFile('notes.pdf')
    Object.defineProperty(file, 'type', { value: '' })
    expect(validateFileForUpload(file)).toBeNull()
  })
})

describe('isRetryable', () => {
  it.each([400, 401, 403, 404, 409, 413, 422])('does not retry %i', (status) => {
    // These describe the file or the request: an identical retry fails identically.
    expect(isRetryable(status)).toBe(false)
  })

  it.each([0, 408, 429, 500, 502, 503, 504])('retries %i', (status) => {
    expect(isRetryable(status)).toBe(true)
  })
})

describe('titleFromFilename', () => {
  it.each([
    ['Biology Notes.pdf', 'Biology Notes'],
    ['notes.PDF', 'notes'],
    ['report.final.pdf', 'report.final'],
    ['no-extension', 'no-extension'],
  ])('derives %s to %s', (filename, expected) => {
    expect(titleFromFilename(filename)).toBe(expected)
  })
})
