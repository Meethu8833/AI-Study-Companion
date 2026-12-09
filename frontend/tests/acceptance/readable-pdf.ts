/**
 * A genuinely valid PDF whose pages carry large, human-readable text.
 *
 * Why this exists next to `makePdfBytes` in tests/e2e/fixtures.ts rather than replacing
 * it: that fixture builds pages with an **empty** content stream. It is exactly right for
 * the automated suite, which asserts on page counts, checksums and HTTP behaviour and
 * never looks at pixels. It is useless for the manual preview checkpoint, because a
 * correctly working PDF viewer would still paint a blank page.
 *
 * So this writes real text-drawing operators. No new dependency: the text is drawn with
 * `BT /F1 <size> Tf <x> <y> Td (...) Tj ET` using Helvetica, one of the 14 standard fonts
 * every conforming PDF reader must provide without an embedded font file.
 *
 * Only WinAnsi-safe ASCII is used, so no font encoding work is needed for the test
 * captions. `(`, `)` and `\` are escaped, which is the whole escaping rule for a PDF
 * literal string.
 */

/** One page: a big heading, an optional subtitle, and a page-number footer. */
export type ReadablePage = {
  heading: string
  subtitle?: string
}

/** Escape a string for a PDF literal `( ... )`. */
function pdfString(value: string): string {
  return value.replace(/([\\()])/g, '\\$1')
}

/**
 * Centre text by estimating its width.
 *
 * Helvetica's real per-glyph widths live in its AFM metrics, which would mean shipping a
 * metrics table for a cosmetic gain. 0.5 em per character is a deliberate approximation:
 * the caption may sit a few points off centre, which does not matter for reading it. It is
 * never used for assertions.
 */
function centredX(text: string, fontSize: number, pageWidth: number): number {
  const estimatedWidth = text.length * fontSize * 0.5
  return Math.max(24, (pageWidth - estimatedWidth) / 2)
}

/** A4 at 72 dpi, so the preview looks like a real document rather than a square swatch. */
const PAGE_WIDTH = 595
const PAGE_HEIGHT = 842

/**
 * Build a multi-page PDF with visible text on every page.
 *
 * `marker` changes the bytes without changing the visible layout, which is how two
 * *different* documents (different SHA-256, so not duplicates) can look the same.
 */
export function makeReadablePdf(pages: ReadablePage[], marker = ''): Buffer {
  if (pages.length === 0) throw new Error('A readable PDF needs at least one page.')

  // Object numbering: 1 catalog, 2 pages tree, 3 font, then per page a page object
  // followed by its content stream.
  const fontId = 3
  const firstPageId = 4
  const pageIds = pages.map((_page, index) => firstPageId + index * 2)
  const contentIds = pages.map((_page, index) => firstPageId + index * 2 + 1)

  const objects: string[] = []
  objects.push('<< /Type /Catalog /Pages 2 0 R >>')
  objects.push(
    `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pages.length} >>`,
  )
  objects.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>')

  pages.forEach((page, index) => {
    const lines: string[] = []

    // A light panel behind the text, so a successfully rendered page is unmistakable
    // rather than a faint line of type on white.
    lines.push('0.93 0.95 0.99 rg')
    lines.push(`40 ${PAGE_HEIGHT - 300} ${PAGE_WIDTH - 80} 220 re f`)
    lines.push('0.0 0.0 0.0 rg')

    const headingSize = 22
    lines.push('BT')
    lines.push(`/F1 ${headingSize} Tf`)
    lines.push(
      `${centredX(page.heading, headingSize, PAGE_WIDTH).toFixed(2)} ${PAGE_HEIGHT - 180} Td`,
    )
    lines.push(`(${pdfString(page.heading)}) Tj`)
    lines.push('ET')

    if (page.subtitle) {
      const subtitleSize = 14
      lines.push('0.25 0.25 0.35 rg')
      lines.push('BT')
      lines.push(`/F1 ${subtitleSize} Tf`)
      lines.push(
        `${centredX(page.subtitle, subtitleSize, PAGE_WIDTH).toFixed(2)} ${PAGE_HEIGHT - 220} Td`,
      )
      lines.push(`(${pdfString(page.subtitle)}) Tj`)
      lines.push('ET')
    }

    // A very large page number, readable even when the preview is scaled to fit.
    const numberText = String(index + 1)
    lines.push('0.80 0.82 0.88 rg')
    lines.push('BT')
    lines.push('/F1 150 Tf')
    lines.push(`${centredX(numberText, 150, PAGE_WIDTH).toFixed(2)} ${PAGE_HEIGHT - 520} Td`)
    lines.push(`(${pdfString(numberText)}) Tj`)
    lines.push('ET')

    const footer = `Page ${index + 1} of ${pages.length} - acceptance test fixture`
    lines.push('0.35 0.35 0.40 rg')
    lines.push('BT')
    lines.push('/F1 11 Tf')
    lines.push(`${centredX(footer, 11, PAGE_WIDTH).toFixed(2)} 60 Td`)
    lines.push(`(${pdfString(footer)}) Tj`)
    lines.push('ET')

    // A comment, not a drawing operator: it changes the bytes (and the checksum) while
    // leaving the rendered page identical.
    if (marker) lines.push(`% ${pdfString(marker)}`)

    const stream = lines.join('\n')

    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_WIDTH} ${PAGE_HEIGHT}] ` +
        `/Resources << /Font << /F1 ${fontId} 0 R >> >> /Contents ${contentIds[index]} 0 R >>`,
    )
    objects.push(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`)
  })

  // Serialise with a cross-reference table. Byte offsets are taken from the latin1 length,
  // which equals the byte length because every character written here is below U+0100.
  let pdf = '%PDF-1.4\n'
  const offsets: number[] = []
  objects.forEach((body, index) => {
    offsets.push(pdf.length)
    pdf += `${index + 1} 0 obj\n${body}\nendobj\n`
  })

  const xrefOffset = pdf.length
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (const offset of offsets) {
    pdf += `${String(offset).padStart(10, '0')} 00000 n \n`
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`

  return Buffer.from(pdf, 'latin1')
}

/** The three pages the preview checkpoint asks to see, in order. */
export const PREVIEW_PAGES: ReadablePage[] = [
  { heading: 'AI Study Companion - PDF Preview Test', subtitle: 'Page 1 of 3' },
  { heading: 'Document Management Verification', subtitle: 'Page 2 of 3' },
  { heading: 'End of Preview Test', subtitle: 'Page 3 of 3' },
]

/** A `setInputFiles` payload carrying a readable PDF. */
export function readablePdfUpload(
  name: string,
  pages: ReadablePage[] = PREVIEW_PAGES,
  marker = '',
): { name: string; mimeType: string; buffer: Buffer } {
  return { name, mimeType: 'application/pdf', buffer: makeReadablePdf(pages, marker) }
}
