import { useId, useRef, useState, type DragEvent } from 'react'
import { ACCEPTED_EXTENSION, ACCEPTED_MIME_TYPE, MAX_UPLOAD_SIZE_LABEL } from '../../documents/api'

/**
 * Drag-and-drop and click-to-browse area for selecting multiple PDFs.
 *
 * The visible file input is a real `<input type="file">` labelled by the surrounding text,
 * so keyboard and screen-reader users get the native picker; the drop zone is an
 * enhancement on top, not the only way in.
 */
export function UploadArea({
  onFilesSelected,
  disabled = false,
}: {
  onFilesSelected: (files: File[]) => void
  disabled?: boolean
}) {
  const inputId = useId()
  const inputRef = useRef<HTMLInputElement>(null)
  const [dragging, setDragging] = useState(false)

  function handleFiles(fileList: FileList | null) {
    const files = Array.from(fileList ?? [])
    if (files.length > 0) onFilesSelected(files)
    // Reset so choosing the same file again still fires a change event.
    if (inputRef.current) inputRef.current.value = ''
  }

  function onDrop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault()
    setDragging(false)
    if (disabled) return
    handleFiles(event.dataTransfer?.files ?? null)
  }

  function onDragOver(event: DragEvent<HTMLDivElement>) {
    // Without preventDefault the browser navigates to the dropped file instead.
    event.preventDefault()
    if (!disabled) setDragging(true)
  }

  return (
    <div
      onDrop={onDrop}
      onDragOver={onDragOver}
      onDragLeave={() => setDragging(false)}
      data-testid="upload-dropzone"
      className={`rounded-2xl border-2 border-dashed p-6 text-center transition sm:p-8 ${
        dragging ? 'border-indigo-500 bg-indigo-50' : 'border-slate-300 bg-white'
      } ${disabled ? 'opacity-60' : ''}`}
    >
      <p className="text-base font-semibold text-slate-800">
        Drag PDFs here, or choose files to upload
      </p>
      <p className="mt-1 text-sm text-slate-500">
        PDF files only · up to {MAX_UPLOAD_SIZE_LABEL} each · you can select several at once
      </p>

      <label
        htmlFor={inputId}
        className="mt-4 inline-block cursor-pointer rounded-lg bg-indigo-600 px-4 py-2.5 font-semibold text-white shadow-sm transition hover:bg-indigo-500 focus-within:ring-2 focus-within:ring-indigo-300"
      >
        Choose PDF files
      </label>
      <input
        ref={inputRef}
        id={inputId}
        type="file"
        multiple
        accept={`${ACCEPTED_EXTENSION},${ACCEPTED_MIME_TYPE}`}
        disabled={disabled}
        onChange={(event) => handleFiles(event.target.files)}
        // Visually hidden but still focusable and operable, unlike `hidden`/`display:none`.
        className="sr-only"
      />
    </div>
  )
}
