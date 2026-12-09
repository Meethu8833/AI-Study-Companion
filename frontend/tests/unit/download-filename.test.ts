/**
 * The suggested download filename, and the shared helper that hands a Blob to the browser.
 *
 * Kept in step with `backend/tests/core/test_download_filename.py`: the two
 * implementations must agree, so a file does not change name depending on whether it was
 * fetched by the frontend or by curl.
 */
import { describe, expect, it, vi, afterEach } from 'vitest'
import { downloadFilenameFor, triggerBlobDownload } from '../../src/documents/download'

const PDF = 'application/pdf'

describe('downloadFilenameFor', () => {
  describe('extension', () => {
    it('adds .pdf to a plain title', () => {
      expect(downloadFilenameFor({ title: 'AI Study Companion Preview Test' })).toBe(
        'AI Study Companion Preview Test.pdf',
      )
    })

    it.each(['Notes.pdf', 'Notes.PDF', 'Notes.Pdf'])(
      'does not double the extension of %s',
      (title) => {
        expect(downloadFilenameFor({ title })).toBe('Notes.pdf')
      },
    )

    it('strips only one extension, so "Report.v2.pdf" keeps its ".v2"', () => {
      expect(downloadFilenameFor({ title: 'Report.v2.pdf' })).toBe('Report.v2.pdf')
    })

    it('appends .pdf after a non-PDF extension, because the file really is a PDF', () => {
      expect(downloadFilenameFor({ title: 'Minutes.docx' })).toBe('Minutes.docx.pdf')
    })

    it('always ends in exactly one .pdf', () => {
      for (const title of ['x', 'x.pdf', '///', 'CON', 'a'.repeat(400), 'Ωμέγα', '🙂']) {
        const result = downloadFilenameFor({ title })
        expect(result.endsWith('.pdf')).toBe(true)
        expect(result.toLowerCase().endsWith('.pdf.pdf')).toBe(false)
      }
    })

    it('is never empty, because an empty download attribute makes Chrome use the blob UUID', () => {
      for (const title of ['', '   ', '///', '...', '***']) {
        expect(downloadFilenameFor({ title }).length).toBeGreaterThan('.pdf'.length)
      }
    })
  })

  describe('unicode', () => {
    it.each([
      ['പഠന കുറിപ്പുകൾ', 'പഠന കുറിപ്പുകൾ.pdf'],
      ['Ωμέγα Σημειώσεις', 'Ωμέγα Σημειώσεις.pdf'],
      ['Résumé', 'Résumé.pdf'],
      ['日本語のノート', '日本語のノート.pdf'],
      ['Notes 🙂', 'Notes 🙂.pdf'],
    ])('preserves %s rather than transliterating it', (title, expected) => {
      expect(downloadFilenameFor({ title })).toBe(expected)
    })
  })

  describe('unsafe characters', () => {
    it.each([
      ['../../etc/passwd', '.. .. etc passwd.pdf'],
      ['C:\\Windows\\System32', 'C Windows System32.pdf'],
      ['a/b', 'a b.pdf'],
      ['quote"inside', 'quote inside.pdf'],
      ['pipe|star*question?', 'pipe star question.pdf'],
      ['less<greater>', 'less greater.pdf'],
    ])('replaces the unsafe characters in %s', (title, expected) => {
      expect(downloadFilenameFor({ title })).toBe(expected)
    })

    it('never produces a path separator', () => {
      for (const title of ['/', '\\', 'a/b/c', '..\\..\\x', '/etc/passwd']) {
        const result = downloadFilenameFor({ title })
        expect(result).not.toContain('/')
        expect(result).not.toContain('\\')
      }
    })

    it.each(['line\nbreak', 'carriage\rreturn', 'tab\there', 'null\u0000byte'])(
      'removes the control characters in %j',
      (title) => {
        const result = downloadFilenameFor({ title })
        // oxlint-disable-next-line no-control-regex -- asserting none survived.
        expect(/[\u0000-\u001f\u007f]/.test(result)).toBe(false)
      },
    )

    it('collapses whitespace runs', () => {
      expect(downloadFilenameFor({ title: 'too    many     spaces' })).toBe('too many spaces.pdf')
    })

    it('strips a trailing dot, which Windows would drop on write anyway', () => {
      expect(downloadFilenameFor({ title: 'Chapter 1.' })).toBe('Chapter 1.pdf')
    })
  })

  describe('fallback', () => {
    it.each(['', '   ', '///', '\\\\', '\n\t', '...', '***'])(
      'falls back to a safe name for an unusable title %j',
      (title) => {
        expect(downloadFilenameFor({ title })).toBe('document.pdf')
      },
    )

    it.each(['CON', 'nul', 'LPT1', 'com9', 'AUX'])(
      'escapes the Windows reserved name %s',
      (title) => {
        expect(downloadFilenameFor({ title })).toBe(`${title}-document.pdf`)
      },
    )

    it('leaves a reserved name that is only part of a longer title alone', () => {
      expect(downloadFilenameFor({ title: 'CONTENTS' })).toBe('CONTENTS.pdf')
    })
  })

  describe('length', () => {
    const bytes = (value: string) => new TextEncoder().encode(value).length

    it('truncates a long title to the 255-byte filesystem limit', () => {
      const result = downloadFilenameFor({ title: 'a'.repeat(400) })
      expect(bytes(result)).toBeLessThanOrEqual(255)
      expect(result.endsWith('.pdf')).toBe(true)
    })

    it('counts bytes, not characters, so a CJK title cannot overflow', () => {
      expect(bytes(downloadFilenameFor({ title: '語'.repeat(200) }))).toBeLessThanOrEqual(255)
    })

    it('never splits a character, so an emoji is not cut into a lone surrogate', () => {
      for (const title of ['語'.repeat(200), '🙂'.repeat(200), 'é'.repeat(300)]) {
        const result = downloadFilenameFor({ title })
        // A lone surrogate would not survive an encode/decode round trip.
        expect(new TextDecoder().decode(new TextEncoder().encode(result))).toBe(result)
      }
    })
  })

  it('uses the title, not the original filename, so a renamed document downloads renamed', () => {
    // The shape the API returns: the filename is fixed at upload, the title is renameable.
    const renamed = { title: 'Renamed Preview Document', original_filename: 'old-upload-name.pdf' }
    expect(downloadFilenameFor(renamed)).toBe('Renamed Preview Document.pdf')
    expect(downloadFilenameFor(renamed)).not.toContain('old-upload-name')
  })
})

describe('triggerBlobDownload', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  function stubObjectUrl(url = 'blob:http://localhost/abc-123') {
    const create = vi.fn(() => url)
    const revoke = vi.fn()
    // jsdom implements neither.
    Object.assign(URL, { createObjectURL: create, revokeObjectURL: revoke })
    return { create, revoke }
  }

  it('clicks an anchor carrying the filename, then removes it from the document', () => {
    stubObjectUrl()
    const clicked: HTMLAnchorElement[] = []
    const click = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(function (this: HTMLAnchorElement) {
        clicked.push(this)
        // Asserted at click time: the anchor must be connected, which Firefox requires.
        expect(this.isConnected).toBe(true)
      })

    triggerBlobDownload(new Blob(['%PDF-'], { type: PDF }), 'My Title.pdf')

    expect(click).toHaveBeenCalledOnce()
    expect(clicked[0].download).toBe('My Title.pdf')
    expect(clicked[0].href).toBe('blob:http://localhost/abc-123')
    // Nothing is left behind in the DOM.
    expect(document.querySelectorAll('a[download]')).toHaveLength(0)
  })

  it('revokes the object URL only when the returned cleanup is called', () => {
    const { revoke } = stubObjectUrl()
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})

    const cleanup = triggerBlobDownload(new Blob(['%PDF-'], { type: PDF }), 'x.pdf')
    // Revoking before the browser has read the blob would cancel the download.
    expect(revoke).not.toHaveBeenCalled()

    cleanup()
    expect(revoke).toHaveBeenCalledWith('blob:http://localhost/abc-123')
  })

  it('is safe to clean up twice, so a timer and an unmount cannot double-revoke', () => {
    const { revoke } = stubObjectUrl()
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})

    const cleanup = triggerBlobDownload(new Blob(['%PDF-'], { type: PDF }), 'x.pdf')
    cleanup()
    cleanup()
    expect(revoke).toHaveBeenCalledOnce()
  })
})
