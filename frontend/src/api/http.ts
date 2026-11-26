export const API_BASE_URL = (import.meta.env.VITE_API_BASE_URL ?? 'http://localhost:8020/api/v1').replace(
  /\/+$/,
  '',
)

/** An HTTP error from the API, with a message that is safe to show to the user. */
export class ApiError extends Error {
  readonly status: number
  readonly fieldErrors: Record<string, string>

  constructor(status: number, message: string, fieldErrors: Record<string, string> = {}) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.fieldErrors = fieldErrors
  }
}

export const NETWORK_ERROR_MESSAGE = "Can't reach the server. Check your connection and try again."

type ValidationIssue = { loc?: unknown[]; msg?: string }

/** Turn a FastAPI error response (`{"detail": string}` or a 422 issue list) into an ApiError. */
export async function toApiError(response: Response): Promise<ApiError> {
  let detail: unknown
  try {
    detail = ((await response.json()) as { detail?: unknown }).detail
  } catch {
    detail = undefined
  }

  if (typeof detail === 'string') {
    return new ApiError(response.status, detail)
  }
  if (Array.isArray(detail)) {
    const fieldErrors: Record<string, string> = {}
    for (const issue of detail as ValidationIssue[]) {
      const field = issue.loc?.at(-1)
      if (typeof field === 'string' && issue.msg && !fieldErrors[field]) {
        fieldErrors[field] = issue.msg.replace(/^Value error, /, '')
      }
    }
    return new ApiError(response.status, 'Please correct the highlighted fields.', fieldErrors)
  }
  return new ApiError(response.status, 'Something went wrong. Please try again.')
}

/** fetch() against the API that turns network failures into an ApiError. */
export async function apiFetch(path: string, init: RequestInit = {}): Promise<Response> {
  try {
    return await fetch(`${API_BASE_URL}${path}`, init)
  } catch {
    throw new ApiError(0, NETWORK_ERROR_MESSAGE)
  }
}
