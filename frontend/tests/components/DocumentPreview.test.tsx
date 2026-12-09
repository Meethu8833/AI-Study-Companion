/**
 * The PDF.js preview: rendering, navigation, zoom, errors, and — the part that matters
 * most — what happens when the viewer goes away mid-flight.
 *
 * `src/documents/pdfjs.ts` is mocked (see tests/support/pdfjs-mock.ts for why, and for
 * what that does and does not prove). These tests assert the viewer's *lifecycle*: which
 * page was asked for, at which scale, which renders were cancelled, and whether the
 * document was destroyed. They deliberately do not claim anything about pixels — the real
 * library and real canvas are exercised in tests/e2e/documents.spec.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { DocumentPreview } from '../../src/components/documents/DocumentPreview'
import { makeDocument } from '../support/documents'
import { pdfjsMock, stubCanvasContext } from '../support/pdfjs-mock'

// The factory is hoisted above the imports, so it must not reference anything in this
// file's scope — hence the `await import` inside, rather than a captured helper.
vi.mock('../../src/documents/pdfjs', async () => {
  const { pdfjsModuleMock } = await import('../support/pdfjs-mock')
  return pdfjsModuleMock()
})

// `fetchDocumentBytes` is the only API call the viewer makes. Mocked at the module edge
// so these tests are about the viewer, not about auth plumbing (which the library tests
// and the e2e suite already cover). One test below asserts the request carries no token.
const fetchBytes = vi.fn<(id: string, kind?: string, signal?: AbortSignal) => Promise<ArrayBuffer>>()
// The download and "open in new tab" buttons fetch a Blob rather than a buffer.
const fetchBlob = vi.fn<(id: string, kind?: string, signal?: AbortSignal) => Promise<Blob>>()
vi.mock('../../src/documents/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/documents/api')>()),
  fetchDocumentBytes: (id: string, kind?: string, signal?: AbortSignal) =>
    fetchBytes(id, kind, signal),
  fetchDocumentBlob: (id: string, kind?: string, signal?: AbortSignal) =>
    fetchBlob(id, kind, signal),
}))

const DOC = makeDocument({ id: 'doc-1', title: 'Study Guide', page_count: 3 })

/** Resolve the byte fetch, so the next step is the PDF.js load. */
function serveBytes(): void {
  fetchBytes.mockResolvedValue(new ArrayBuffer(2048))
}

beforeEach(() => {
  pdfjsMock.reset()
  fetchBytes.mockReset()
  fetchBlob.mockReset()
  fetchBlob.mockResolvedValue(new Blob(['%PDF-'], { type: 'application/pdf' }))
  stubCanvasContext()
  serveBytes()
  // The viewer measures the container for fit-to-width; jsdom reports 0 for every
  // element, which would make fit-to-width a no-op and hide scale regressions.
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(800)
  // ResizeObserver does not exist in jsdom. The viewer already guards for that, but a
  // stub keeps the resize path exercised rather than skipped.
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  )
})

afterEach(() => {
  vi.restoreAllMocks()
})

/** Open the viewer and take it all the way to a painted first page. */
async function openToFirstPage(doc = DOC, pageCount = 3) {
  const onClose = vi.fn()
  const view = render(<DocumentPreview document={doc} onClose={onClose} />)

  await waitFor(() => expect(pdfjsMock.load).not.toBeNull())
  await act(async () => {
    pdfjsMock.resolveLoad(pageCount)
  })
  await waitFor(() => expect(pdfjsMock.unsettled().length).toBeGreaterThan(0))
  await act(async () => {
    pdfjsMock.finishLatest()
  })
  await waitFor(() => expect(screen.queryByTestId('preview-loading')).toBeNull())
  return { ...view, onClose }
}

describe('loading and first render', () => {
  it('shows a loading indicator until the first page has actually been painted', async () => {
    render(<DocumentPreview document={DOC} onClose={vi.fn()} />)

    // While the bytes are in flight.
    expect(screen.getByTestId('preview-loading').textContent).toContain('Loading preview…')

    await waitFor(() => expect(pdfjsMock.load).not.toBeNull())
    await act(async () => {
      pdfjsMock.resolveLoad(3)
    })

    // The document is open but nothing is drawn yet. The indicator must still be up:
    // reporting "ready" here is exactly how a blank viewer looks correct to a test.
    await waitFor(() => expect(screen.getByTestId('preview-loading').textContent).toContain('Rendering page…'))
    expect(pdfjsMock.unsettled()).toHaveLength(1)

    await act(async () => {
      pdfjsMock.finishLatest()
    })
    await waitFor(() => expect(screen.queryByTestId('preview-loading')).toBeNull())
  })

  it('renders the first page by default and reports the page count from the document', async () => {
    await openToFirstPage(DOC, 3)

    expect(pdfjsMock.renders[0].pageNumber).toBe(1)
    expect((screen.getByTestId('preview-page-input') as HTMLInputElement).value).toBe('1')
    expect(screen.getByTestId('preview-page-status').textContent).toContain('of 3')
  })

  /*
   * `data-rendered-page` is what the browser tests wait on to know a page is painted, so
   * its contract is pinned here: absent until a render resolves, and absent again while a
   * new one is in flight. An intermittent end-to-end failure came from waiting on signals
   * that are also true *before* a render starts (the page input, which updates
   * synchronously, and the loading indicator, which may not have mounted yet) and then
   * sampling a canvas that had been cleared but not drawn into.
   */
  it('marks the canvas with the painted page only once a render has resolved', async () => {
    render(<DocumentPreview document={DOC} onClose={vi.fn()} />)
    const canvas = () => screen.getByTestId('preview-canvas')

    await waitFor(() => expect(pdfjsMock.load).not.toBeNull())
    await act(async () => {
      pdfjsMock.resolveLoad(3)
    })

    // The document is open and a render is in flight: nothing is painted yet.
    await waitFor(() => expect(pdfjsMock.unsettled()).toHaveLength(1))
    expect(canvas().getAttribute('data-rendered-page')).toBeNull()

    await act(async () => {
      pdfjsMock.finishLatest()
    })
    await waitFor(() => expect(canvas().getAttribute('data-rendered-page')).toBe('1'))
  })

  it('clears the painted-page marker while a new page is rendering, then sets it', async () => {
    await openToFirstPage(DOC, 3)
    const canvas = () => screen.getByTestId('preview-canvas')
    expect(canvas().getAttribute('data-rendered-page')).toBe('1')

    await userEvent.click(screen.getByTestId('preview-next'))

    // Mid-flight the marker is gone, so a test cannot mistake the stale page for the new
    // one — this is the window in which the canvas is resized and therefore blank.
    await waitFor(() => expect(pdfjsMock.latest()?.pageNumber).toBe(2))
    expect(canvas().getAttribute('data-rendered-page')).toBeNull()

    await act(async () => {
      pdfjsMock.finishLatest()
    })
    await waitFor(() => expect(canvas().getAttribute('data-rendered-page')).toBe('2'))
  })

  it('marks only the surviving render after a burst of rapid page changes', async () => {
    await openToFirstPage(DOC, 3)
    const canvas = () => screen.getByTestId('preview-canvas')

    // Faster than a render completes: each click cancels the one before it.
    await userEvent.click(screen.getByTestId('preview-next'))
    await userEvent.click(screen.getByTestId('preview-next'))

    await waitFor(() => expect(pdfjsMock.latest()?.pageNumber).toBe(3))
    expect(canvas().getAttribute('data-rendered-page')).toBeNull()

    await act(async () => {
      pdfjsMock.finishLatest()
    })
    // Only the newest render may claim the canvas, so the marker is the last page asked
    // for, never an intermediate one that was cancelled.
    await waitFor(() => expect(canvas().getAttribute('data-rendered-page')).toBe('3'))
  })

  it('reports the count from the opened document, not from the list metadata', async () => {
    // The card said 3 pages; the file really has 7. The viewer must trust the file.
    await openToFirstPage(makeDocument({ id: 'doc-1', page_count: 3 }), 7)
    expect(screen.getByTestId('preview-page-status').textContent).toContain('of 7')
  })

  it('requests the bytes without a token in the URL', async () => {
    await openToFirstPage()
    const [id, kind] = fetchBytes.mock.calls[0]
    expect(id).toBe('doc-1')
    expect(kind).toBe('preview')
    // The identifier is all that is passed; the token travels in a header inside
    // authFetch. Nothing token-shaped may appear in what the viewer asks for.
    expect(JSON.stringify(fetchBytes.mock.calls[0].slice(0, 2))).not.toMatch(/token|bearer|jwt/i)
  })
})

describe('page navigation', () => {
  it('moves to the next and previous page', async () => {
    await openToFirstPage()
    const user = userEvent.setup()

    await user.click(screen.getByTestId('preview-next'))
    await waitFor(() => expect(pdfjsMock.latest()?.pageNumber).toBe(2))
    await act(async () => {
      pdfjsMock.finishLatest()
    })
    expect((screen.getByTestId('preview-page-input') as HTMLInputElement).value).toBe('2')

    await user.click(screen.getByTestId('preview-previous'))
    await waitFor(() => expect(pdfjsMock.latest()?.pageNumber).toBe(1))
    await act(async () => {
      pdfjsMock.finishLatest()
    })
    expect((screen.getByTestId('preview-page-input') as HTMLInputElement).value).toBe('1')
  })

  it('navigates directly to a typed page number', async () => {
    await openToFirstPage()
    const user = userEvent.setup()

    const input = screen.getByTestId('preview-page-input')
    await user.clear(input)
    await user.type(input, '3{Enter}')

    await waitFor(() => expect(pdfjsMock.latest()?.pageNumber).toBe(3))
    await act(async () => {
      pdfjsMock.finishLatest()
    })
    expect((input as HTMLInputElement).value).toBe('3')
  })

  it('clamps a typed page beyond the end, and rejects nonsense', async () => {
    await openToFirstPage()
    const user = userEvent.setup()
    const input = screen.getByTestId('preview-page-input')

    await user.clear(input)
    await user.type(input, '99{Enter}')
    await waitFor(() => expect(pdfjsMock.latest()?.pageNumber).toBe(3))
    await act(async () => {
      pdfjsMock.finishLatest()
    })
    expect((input as HTMLInputElement).value).toBe('3')

    // Not a number: snap back to the current page rather than render page NaN.
    await user.clear(input)
    await user.type(input, 'abc{Enter}')
    expect((input as HTMLInputElement).value).toBe('3')
  })

  /*
   * Typing a page and submitting it in the SAME tick must still use what was typed.
   *
   * `userEvent.type` awaits between keystrokes, so React has always committed the new
   * `pageInput` before Enter is handled and this path never shows. A real browser has no
   * such courtesy: an automated `fill()` followed immediately by `press('Enter')`, or a
   * fast paste-and-return, can deliver `keydown` on the render *before* the `change` was
   * committed. `fireEvent` reproduces that by dispatching both without awaiting between.
   *
   * The regression this pins: the submit handler read `pageInput` from its closure, so in
   * that window it re-submitted the PREVIOUS text. Typing 0 after 99 therefore re-ran
   * "go to 99", clamped to the last page, and rewrote the box to 3 — the typed 0 was
   * silently discarded and the viewer never went to page 1. It surfaced as an intermittent
   * end-to-end failure on the boundary-clamping test (D-032).
   */
  it('uses the typed value when the change and Enter arrive in one tick', async () => {
    await openToFirstPage()
    const input = screen.getByTestId('preview-page-input') as HTMLInputElement

    // Go to the last page first, so a stale read would clamp to 3 and look plausible.
    fireEvent.change(input, { target: { value: '99' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(pdfjsMock.latest()?.pageNumber).toBe(3))
    await act(async () => {
      pdfjsMock.finishLatest()
    })
    expect(input.value).toBe('3')

    // Now the race: both events in one tick, with no await in between.
    fireEvent.change(input, { target: { value: '0' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    // 0 clamps to the first page. A stale read of '99' would leave this at 3.
    await waitFor(() => expect(pdfjsMock.latest()?.pageNumber).toBe(1))
    await act(async () => {
      pdfjsMock.finishLatest()
    })
    expect(input.value).toBe('1')
  })

  it('disables the boundary controls at the first and last page', async () => {
    await openToFirstPage()
    const user = userEvent.setup()

    expect((screen.getByTestId('preview-previous') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('preview-next') as HTMLButtonElement).disabled).toBe(false)

    await user.click(screen.getByTestId('preview-next'))
    await act(async () => {
      pdfjsMock.finishLatest()
    })
    await user.click(screen.getByTestId('preview-next'))
    await act(async () => {
      pdfjsMock.finishLatest()
    })

    expect((screen.getByTestId('preview-page-input') as HTMLInputElement).value).toBe('3')
    expect((screen.getByTestId('preview-next') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('preview-previous') as HTMLButtonElement).disabled).toBe(false)
  })

  it('pages with the keyboard', async () => {
    await openToFirstPage()
    const user = userEvent.setup()

    await user.keyboard('{ArrowRight}')
    await waitFor(() => expect(pdfjsMock.latest()?.pageNumber).toBe(2))
    await act(async () => {
      pdfjsMock.finishLatest()
    })

    await user.keyboard('{ArrowLeft}')
    await waitFor(() => expect(pdfjsMock.latest()?.pageNumber).toBe(1))
  })

  it('does not page while the page-number box has focus', async () => {
    await openToFirstPage()
    const user = userEvent.setup()

    const input = screen.getByTestId('preview-page-input')
    await user.click(input)
    const rendersBefore = pdfjsMock.renders.length
    // An arrow key inside the text box is cursor movement, not navigation.
    await user.keyboard('{ArrowRight}')
    expect(pdfjsMock.renders).toHaveLength(rendersBefore)
  })
})

describe('rapid navigation', () => {
  it('cancels superseded renders and surfaces no error', async () => {
    await openToFirstPage()
    const user = userEvent.setup()

    // Three clicks with no render allowed to finish in between.
    await user.click(screen.getByTestId('preview-next'))
    await user.click(screen.getByTestId('preview-next'))

    await waitFor(() => expect(pdfjsMock.latest()?.pageNumber).toBe(3))

    // Every render but the newest was cancelled...
    const superseded = pdfjsMock.renders.slice(0, -1)
    expect(superseded.length).toBeGreaterThan(0)
    expect(superseded.every((render) => render.cancelled || render.settled)).toBe(true)

    // ...and a cancellation is not an error the user should ever see.
    expect(screen.queryByTestId('preview-error')).toBeNull()

    await act(async () => {
      pdfjsMock.finishLatest()
    })
    await waitFor(() => expect(screen.queryByTestId('preview-loading')).toBeNull())
    expect((screen.getByTestId('preview-page-input') as HTMLInputElement).value).toBe('3')
    expect(screen.queryByTestId('preview-error')).toBeNull()
  })

  it('leaves only one render in flight however fast the user clicks', async () => {
    await openToFirstPage()
    const user = userEvent.setup()

    await user.click(screen.getByTestId('preview-next'))
    await user.click(screen.getByTestId('preview-previous'))
    await user.click(screen.getByTestId('preview-next'))

    // The invariant: one render at a time, whatever the input rate.
    expect(pdfjsMock.unsettled().length).toBeLessThanOrEqual(1)
  })
})

describe('zoom and fit-to-width', () => {
  it('starts in fit-to-width, scaled to the container', async () => {
    await openToFirstPage()

    expect(screen.getByTestId('preview-fit-width').getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByTestId('preview-zoom-level').textContent).toContain('Fit')
    // 800px container, 24px inset, 600pt page => (800-24)/600 ≈ 1.293.
    expect(pdfjsMock.renders[0].scale).toBeCloseTo((800 - 24) / 600, 2)
  })

  it('zooms in and out, leaving fit-to-width and re-rendering at the new scale', async () => {
    await openToFirstPage()
    const user = userEvent.setup()

    await user.click(screen.getByTestId('preview-zoom-in'))
    await waitFor(() =>
      expect(screen.getByTestId('preview-fit-width').getAttribute('aria-pressed')).toBe('false'),
    )
    await act(async () => {
      pdfjsMock.finishLatest()
    })
    // One step up from the 1.0 baseline. Fit-to-width was ~1.29 on screen, but the zoom
    // ladder is absolute, not relative to the fitted scale.
    const zoomedIn = pdfjsMock.latest()!.scale
    expect(screen.getByTestId('preview-zoom-level').textContent).toContain('125%')
    expect(zoomedIn).toBeCloseTo(1.25, 2)

    await user.click(screen.getByTestId('preview-zoom-out'))
    await act(async () => {
      pdfjsMock.finishLatest()
    })
    expect(pdfjsMock.latest()!.scale).toBeLessThan(zoomedIn)
    expect(screen.getByTestId('preview-zoom-level').textContent).toContain('100%')
  })

  it('stops at the zoom bounds instead of growing without limit', async () => {
    await openToFirstPage()
    const user = userEvent.setup()

    for (let click = 0; click < 12; click += 1) {
      await user.click(screen.getByTestId('preview-zoom-in'))
      await act(async () => {
        pdfjsMock.finishLatest()
      })
    }
    expect(screen.getByTestId('preview-zoom-level').textContent).toContain('300%')
    expect(pdfjsMock.latest()!.scale).toBeLessThanOrEqual(3)

    for (let click = 0; click < 12; click += 1) {
      await user.click(screen.getByTestId('preview-zoom-out'))
      await act(async () => {
        pdfjsMock.finishLatest()
      })
    }
    expect(screen.getByTestId('preview-zoom-level').textContent).toContain('50%')
    expect(pdfjsMock.latest()!.scale).toBeGreaterThanOrEqual(0.5)
  })

  it('returns to fit-to-width after a manual zoom', async () => {
    await openToFirstPage()
    const user = userEvent.setup()

    await user.click(screen.getByTestId('preview-zoom-in'))
    await act(async () => {
      pdfjsMock.finishLatest()
    })
    expect(screen.getByTestId('preview-fit-width').getAttribute('aria-pressed')).toBe('false')

    await user.click(screen.getByTestId('preview-fit-width'))
    await waitFor(() =>
      expect(screen.getByTestId('preview-fit-width').getAttribute('aria-pressed')).toBe('true'),
    )
    await act(async () => {
      pdfjsMock.finishLatest()
    })
    expect(pdfjsMock.latest()!.scale).toBeCloseTo((800 - 24) / 600, 2)
  })

  it('zooms with the keyboard', async () => {
    await openToFirstPage()
    const user = userEvent.setup()

    await user.keyboard('{+}')
    await waitFor(() =>
      expect(screen.getByTestId('preview-fit-width').getAttribute('aria-pressed')).toBe('false'),
    )
    await act(async () => {
      pdfjsMock.finishLatest()
    })
    expect(screen.getByTestId('preview-zoom-level').textContent).toContain('125%')
  })
})

describe('errors', () => {
  it('shows an error and offers a retry when the bytes cannot be fetched', async () => {
    fetchBytes.mockRejectedValue(new Error('The document could not be loaded.'))
    render(<DocumentPreview document={DOC} onClose={vi.fn()} />)

    await waitFor(() =>
      expect(screen.getByTestId('preview-error').textContent).toContain('The document could not be loaded.'),
    )
    expect(screen.getByTestId('preview-retry')).not.toBeNull()
    // Nothing was opened, so there is nothing to release.
    expect(pdfjsMock.destroyed).toBe(0)
  })

  it('shows an error when the PDF itself cannot be opened', async () => {
    render(<DocumentPreview document={DOC} onClose={vi.fn()} />)
    await waitFor(() => expect(pdfjsMock.load).not.toBeNull())
    await act(async () => {
      pdfjsMock.rejectLoad('This file is not a readable PDF.')
    })

    await waitFor(() =>
      expect(screen.getByTestId('preview-error').textContent).toContain('This file is not a readable PDF.'),
    )
  })

  it('shows an error when a page fails to render', async () => {
    render(<DocumentPreview document={DOC} onClose={vi.fn()} />)
    await waitFor(() => expect(pdfjsMock.load).not.toBeNull())
    await act(async () => {
      pdfjsMock.resolveLoad(3)
    })
    await waitFor(() => expect(pdfjsMock.unsettled().length).toBe(1))
    await act(async () => {
      pdfjsMock.latest()!.fail('The page could not be drawn.')
    })

    await waitFor(() =>
      expect(screen.getByTestId('preview-error').textContent).toContain('The page could not be drawn.'),
    )
  })

  it('retries from the beginning, releasing the failed attempt first', async () => {
    fetchBytes.mockRejectedValueOnce(new Error('Network unreachable.'))
    render(<DocumentPreview document={DOC} onClose={vi.fn()} />)
    await waitFor(() => expect(screen.getByTestId('preview-error')).not.toBeNull())

    serveBytes()
    await userEvent.setup().click(screen.getByTestId('preview-retry'))

    await waitFor(() => expect(pdfjsMock.load).not.toBeNull())
    await act(async () => {
      pdfjsMock.resolveLoad(3)
    })
    await waitFor(() => expect(pdfjsMock.unsettled().length).toBe(1))
    await act(async () => {
      pdfjsMock.finishLatest()
    })

    await waitFor(() => expect(screen.queryByTestId('preview-error')).toBeNull())
    expect(screen.getByTestId('preview-page-status').textContent).toContain('of 3')
  })
})

describe('teardown', () => {
  it('calls onClose without tearing itself down, leaving that to the parent', async () => {
    const { onClose } = await openToFirstPage()

    await userEvent.setup().click(screen.getByRole('button', { name: 'Close' }))

    // The viewer is a controlled component: the library owns whether it is mounted, so
    // Close reports upwards rather than unmounting itself. The release happens in the
    // unmount tests below, which is the path the library actually takes.
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('destroys the document on unmount after a successful render', async () => {
    const view = await openToFirstPage()
    expect(pdfjsMock.destroyed).toBe(0)

    await act(async () => {
      view.unmount()
    })

    // The parsed document — potentially tens of megabytes of worker memory — is released.
    await waitFor(() => expect(pdfjsMock.destroyed).toBe(1))
  })

  it('cancels the in-flight render on unmount and shows no error afterwards', async () => {
    const view = render(<DocumentPreview document={DOC} onClose={vi.fn()} />)
    await waitFor(() => expect(pdfjsMock.load).not.toBeNull())
    await act(async () => {
      pdfjsMock.resolveLoad(3)
    })
    await waitFor(() => expect(pdfjsMock.unsettled().length).toBe(1))
    const inFlight = pdfjsMock.latest()!

    await act(async () => {
      view.unmount()
    })

    // The render that was painting when the viewer went away is cancelled, not left to
    // finish into a detached canvas, and its rejection is swallowed rather than becoming
    // an unhandled rejection or a setState on an unmounted component.
    expect(inFlight.cancelled).toBe(true)
    await waitFor(() => expect(pdfjsMock.destroyed).toBe(1))
  })

  it('aborts the byte fetch when the viewer closes while still loading', async () => {
    // Never resolves: the viewer is unmounted while the request is in flight.
    let capturedSignal: AbortSignal | undefined
    fetchBytes.mockImplementation((_id, _kind, signal) => {
      capturedSignal = signal
      return new Promise(() => {})
    })

    const view = render(<DocumentPreview document={DOC} onClose={vi.fn()} />)
    await waitFor(() => expect(capturedSignal).toBeDefined())
    expect(capturedSignal!.aborted).toBe(false)

    await act(async () => {
      view.unmount()
    })

    // The request is cancelled, so the bytes never arrive and nothing is held.
    expect(capturedSignal!.aborted).toBe(true)
    expect(pdfjsMock.load).toBeNull()
  })

  it('destroys a document that arrives after the viewer has gone, and shows nothing', async () => {
    // The logout case: the parse finishes after unmount. The document still has to be
    // released — it owns worker memory — but no private content may reach the UI.
    const view = render(<DocumentPreview document={DOC} onClose={vi.fn()} />)
    await waitFor(() => expect(pdfjsMock.load).not.toBeNull())

    await act(async () => {
      view.unmount()
    })
    await act(async () => {
      pdfjsMock.resolveLoad(3)
    })

    await waitFor(() => expect(pdfjsMock.destroyed).toBe(1))
    // Nothing was drawn after the viewer went away.
    expect(pdfjsMock.renders).toHaveLength(0)
    expect(document.body.textContent).not.toContain('Study Guide')
  })

  it('releases the page proxy after each successful render', async () => {
    await openToFirstPage()
    const afterFirst = pdfjsMock.cleanedUp
    expect(afterFirst).toBeGreaterThan(0)

    const user = userEvent.setup()
    await user.click(screen.getByTestId('preview-next'))
    await act(async () => {
      pdfjsMock.finishLatest()
    })

    // Each page's decoded resources are freed rather than accumulating per page turn.
    await waitFor(() => expect(pdfjsMock.cleanedUp).toBeGreaterThan(afterFirst))
  })
})

describe('accessibility', () => {
  it('is a labelled modal dialog with a labelled toolbar', async () => {
    await openToFirstPage()

    const dialog = screen.getByRole('dialog')
    expect(dialog.getAttribute('aria-modal')).toBe('true')
    expect(dialog.getAttribute('aria-label')).toMatch(/Study Guide/)
    expect(within(dialog).getByRole('toolbar', { name: 'PDF viewer controls' })).not.toBeNull()
  })

  it('gives every control an accessible name', async () => {
    await openToFirstPage()
    const dialog = screen.getByRole('dialog')

    for (const name of ['Previous page', 'Next page', 'Zoom in', 'Zoom out', 'Fit width', 'Close']) {
      expect(within(dialog).getByRole('button', { name })).not.toBeNull()
    }
    expect(within(dialog).getByLabelText('Page number')).not.toBeNull()
  })

  it('moves focus to the close button and closes on Escape', async () => {
    const { onClose } = await openToFirstPage()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Close' }))

    await userEvent.setup().keyboard('{Escape}')
    expect(onClose).toHaveBeenCalled()
  })

  /*
   * Focus is claimed once, when the modal opens — and never again.
   *
   * The initial focus used to be set inside the keyboard effect, which depends on the
   * `viewer` object. That object is new on every render, so the effect re-ran constantly
   * and re-focused the Close button each time, taking focus away from whatever the user
   * was actually using. The page-number box was the visible casualty: every re-render
   * (including the ones a page turn causes) moved focus to Close, and a following Enter
   * then activated Close and **shut the viewer instead of navigating**. In Chromium that
   * closed the modal on roughly one rapid-navigation sequence in three.
   *
   * This test pins the invariant directly: after interacting with the page box, focus is
   * still in the page box.
   */
  it('does not steal focus back from the page box when the viewer re-renders', async () => {
    await openToFirstPage(DOC, 3)
    const input = screen.getByTestId('preview-page-input')

    input.focus()
    expect(document.activeElement).toBe(input)

    /*
     * Drive the page change from the box itself, by typing — not by clicking a toolbar
     * button. A real click legitimately moves focus to the button clicked, so clicking
     * would test the browser's behaviour rather than ours. Typing keeps focus where the
     * user has it, which is exactly the situation the bug ruined.
     */
    await userEvent.clear(input)
    await userEvent.type(input, '2{Enter}')
    await waitFor(() => expect(pdfjsMock.latest()?.pageNumber).toBe(2))
    await act(async () => {
      pdfjsMock.finishLatest()
    })

    // Focus must still be in the box the user is typing in, not back on Close.
    expect(document.activeElement).toBe(input)
  })
})

describe('download from the preview', () => {
  /** Capture the `download` attribute of every anchor the component clicks. */
  function captureDownloadNames(): string[] {
    const names: string[] = []
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      names.push(this.download)
    })
    return names
  }

  beforeEach(() => {
    // jsdom implements neither.
    vi.stubGlobal('URL', Object.assign(URL, {
      createObjectURL: vi.fn(() => 'blob:http://localhost/preview-uuid'),
      revokeObjectURL: vi.fn(),
    }))
  })

  it('names the download after the title, matching the library button', async () => {
    const names = captureDownloadNames()
    await openToFirstPage(makeDocument({ id: 'doc-1', title: 'Study Guide', original_filename: 'raw-upload.pdf' }))

    await userEvent.click(screen.getByTestId('preview-download'))

    await waitFor(() => expect(names).toEqual(['Study Guide.pdf']))
    // The regression: the preview used to fall back to `original_filename`.
    expect(names[0]).not.toContain('raw-upload')
  })

  it('requests the download endpoint, not the preview one', async () => {
    captureDownloadNames()
    await openToFirstPage()

    await userEvent.click(screen.getByTestId('preview-download'))

    await waitFor(() => expect(fetchBlob).toHaveBeenCalled())
    expect(fetchBlob.mock.calls[0].slice(0, 2)).toEqual(['doc-1', 'download'])
  })

  it('does not close the preview when downloading', async () => {
    captureDownloadNames()
    const { onClose } = await openToFirstPage()

    await userEvent.click(screen.getByTestId('preview-download'))
    await waitFor(() =>
      expect((screen.getByTestId('preview-download') as HTMLButtonElement).disabled).toBe(false),
    )

    // The modal is still open and still showing the document.
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog')).not.toBeNull()
    expect(screen.queryByTestId('preview-error')).toBeNull()
  })

  it('revokes the object URL when the preview closes, so nothing leaks', async () => {
    captureDownloadNames()
    const view = await openToFirstPage()

    await userEvent.click(screen.getByTestId('preview-download'))
    await waitFor(() => expect(URL.createObjectURL).toHaveBeenCalled())

    view.unmount()
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:http://localhost/preview-uuid')
  })

  it('reports a failed download without closing the preview', async () => {
    captureDownloadNames()
    fetchBlob.mockRejectedValue(new Error('Network unreachable'))
    const { onClose } = await openToFirstPage()

    await userEvent.click(screen.getByTestId('preview-download'))

    expect((await screen.findByRole('alert')).textContent).toContain('Network unreachable')
    expect(onClose).not.toHaveBeenCalled()
  })

  it('sanitises a hostile title before using it as a filename', async () => {
    const names = captureDownloadNames()
    await openToFirstPage(makeDocument({ id: 'doc-1', title: 'a/b\\c.pdf', page_count: 3 }))

    await userEvent.click(screen.getByTestId('preview-download'))

    await waitFor(() => expect(names).toEqual(['a b c.pdf']))
  })
})
