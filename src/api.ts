import { supabase } from './auth'

const API_BASE_URL =
  import.meta.env.VITE_API_BASE_URL ??
  (import.meta.env.DEV ? 'http://localhost:8000' : '')

interface APIErrorBody {
  error?: {
    code?: string
    message?: string
    request_id?: string
  }
}

export class APIRequestError extends Error {
  readonly code: string
  readonly requestId?: string

  constructor(message: string, code = 'REQUEST_FAILED', requestId?: string) {
    super(message)
    this.name = 'APIRequestError'
    this.code = code
    this.requestId = requestId
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  if (!API_BASE_URL) {
    throw new APIRequestError(
      'Set VITE_API_BASE_URL to the deployed API URL in the frontend environment.',
      'API_NOT_CONFIGURED',
    )
  }

  let response: Response
  try {
    const accessToken = supabase
      ? (await supabase.auth.getSession()).data.session?.access_token
      : undefined
    response = await fetch(`${API_BASE_URL}${path}`, {
      ...init,
      headers: {
        'Content-Type': 'application/json',
        ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
        ...init?.headers,
      },
    })
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') {
      throw error
    }
    throw new APIRequestError('Cannot reach the API. Start the FastAPI server and try again.', 'API_UNAVAILABLE')
  }

  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as APIErrorBody
    throw new APIRequestError(
      body.error?.message ?? `Request failed with status ${response.status}.`,
      body.error?.code,
      body.error?.request_id,
    )
  }

  return (await response.json()) as T
}

export function get<T>(path: string, init?: RequestInit): Promise<T> {
  return request<T>(path, init)
}

export function post<T>(path: string, body: unknown): Promise<T> {
  return request<T>(path, {
    method: 'POST',
    body: JSON.stringify(body),
  })
}

export function del<T>(path: string): Promise<T> {
  return request<T>(path, { method: 'DELETE' })
}
