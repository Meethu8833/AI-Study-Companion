/**
 * The suggested filename for a downloaded document, and the one place that hands a Blob
 * to the browser as a download.
 *
 * ## Why the filename is derived from the title, not from `original_filename`
 *
 * A document's `title` is what the user sees in the library and what they can rename;
 * `original_filename` is the name of the file they happened to upload and is immutable
 * (renaming is a single-column update by design — see `DocumentUpdateRequest`). Naming the
 * download after the filename therefore meant a renamed document still downloaded under
 * its old name, which is not what "Download" appears to promise.
 *
 * ## Why the name is sanitised here even though a `download` attribute is not a path
 *
 * The browser does its own sanitising of `a.download`, but it is not specified and differs
 * between engines, so relying on it would make the saved name a browser detail. The title
 * is user-controlled text that can hold path separators, control characters, or a trailing
 * dot that Windows silently strips; normalising it here means every browser is handed a
 * name that is already safe to write to a filesystem, and the tests can assert one exact
 * string rather than a per-browser family of them.
 */

/** A download always gets this extension: every document in the library is a PDF. */
const PDF_EXTENSION = '.pdf'

/**
 * Used when the title yields nothing usable — a title made only of separators or control
 * characters, say. Never empty, because `a.download=""` makes Chrome fall back to the
 * blob URL's UUID.
 */
const FALLBACK_STEM = 'document'

/**
 * Conservative on purpose, to stay portable across filesystems:
 *
 * - `/` and `\` are path separators everywhere;
 * - `<>:"|?*` are illegal in Windows filenames;
 * - U+0000–U+001F and U+007F are control characters, and a newline in particular would
 *   let a title break a `Content-Disposition` header if this name were ever sent as one.
 */
// Matching control characters is the point here: they are exactly what must not reach a
// filename, so the rule is disabled rather than the pattern weakened.
// oxlint-disable-next-line no-control-regex
const UNSAFE_CHARACTERS = /[/\\<>:"|?*\u0000-\u001f\u007f]/g

/**
 * Reserved device names on Windows: a file called `CON` or `NUL.pdf` cannot be created.
 * Matched against the stem, case-insensitively, with any extension already removed.
 */
const WINDOWS_RESERVED_NAMES =
  /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i

/**
 * Filesystems cap a *filename* (not a path) at 255 bytes; most are byte-based, and a
 * multi-byte character therefore costs more than one. The stem is trimmed to leave room
 * for `.pdf`, measured in UTF-8 bytes rather than code units so a title of CJK or emoji
 * cannot overflow the limit while looking short.
 */
const MAX_FILENAME_BYTES = 255

/**
 * The filename to suggest for a document's download.
 *
 * Unicode is preserved: a title in Malayalam, Greek or emoji keeps its characters, because
 * `a.download` carries a string and not a header, so there is nothing to percent-encode
 * and no ASCII-only requirement. Only genuinely unsafe characters are replaced.
 *
 * Always ends in exactly one `.pdf`: a title the user typed as "Notes.pdf" downloads as
 * `Notes.pdf`, not `Notes.pdf.pdf`.
 */
export function downloadFilenameFor(document: { title: string }): string {
  return `${safeStem(document.title)}${PDF_EXTENSION}`
}

/** The filename without its extension: sanitised, length-bounded and never empty. */
function safeStem(title: string): string {
  // A title that is already "Notes.pdf" must not become "Notes.pdf.pdf". Only one
  // extension is stripped, so "Report.v2.pdf" keeps its ".v2".
  const withoutExtension = title.replace(/\.pdf$/i, '')

  const sanitised = withoutExtension
    .replace(UNSAFE_CHARACTERS, ' ')
    // Collapse whitespace runs, including those just created by the replacement above, so
    // a title holding a newline or a tab does not download with a gap in its name.
    .replace(/\s+/g, ' ')
    .trim()
    // A trailing dot or space is stripped by Windows on write, which would silently turn
    // "Chapter 1." into a name the caller did not ask for.
    .replace(/[. ]+$/, '')

  if (!sanitised) return FALLBACK_STEM
  // `NUL` is unusable as a filename on Windows whatever extension follows it.
  if (WINDOWS_RESERVED_NAMES.test(sanitised)) return `${sanitised}-${FALLBACK_STEM}`
  return truncateToBytes(sanitised, MAX_FILENAME_BYTES - PDF_EXTENSION.length)
}

/**
 * Cut a string to at most `limit` UTF-8 bytes without splitting a character.
 *
 * Iterating the string (rather than indexing it) walks whole code points, so a surrogate
 * pair — an emoji — is never cut in half into a lone surrogate.
 */
function truncateToBytes(value: string, limit: number): string {
  const encoder = new TextEncoder()
  if (encoder.encode(value).length <= limit) return value

  let result = ''
  let bytes = 0
  for (const character of value) {
    const cost = encoder.encode(character).length
    if (bytes + cost > limit) break
    result += character
    bytes += cost
  }
  // Truncation can leave the trailing dot or space that `safeStem` just removed.
  return result.replace(/[. ]+$/, '') || FALLBACK_STEM
}

/**
 * Hand a Blob to the browser as a download named `filename`.
 *
 * A plain `<a href>` to the API cannot be used: the document endpoints require an
 * `Authorization` header, so the bytes have to be fetched first and handed over as an
 * object URL.
 *
 * Returns a cleanup function that revokes the object URL. The caller owns it, because when
 * it must run differs by caller: revoking too early cancels the download in some browsers,
 * and never revoking leaks the whole blob (up to 50 MiB) for the lifetime of the page.
 */
export function triggerBlobDownload(blob: Blob, filename: string): () => void {
  const url = URL.createObjectURL(blob)
  const anchor = window.document.createElement('a')
  anchor.href = url
  anchor.download = filename
  anchor.rel = 'noopener noreferrer'
  // Firefox requires the anchor to be in the document for a synthetic click to count.
  window.document.body.append(anchor)
  anchor.click()
  anchor.remove()

  let revoked = false
  return () => {
    if (revoked) return
    revoked = true
    URL.revokeObjectURL(url)
  }
}
