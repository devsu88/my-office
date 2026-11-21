import { strings } from './strings.it'

export type DocumentStatus = 'processing' | 'ready' | 'failed'

export interface DocumentInfo {
  id: number
  name: string
  mime: string
  status: DocumentStatus
  error: string | null
  pages: number | null
  created_at: string
}

export interface Citation {
  n: number
  document_id: number
  document_name: string
  page: number
  excerpt: string
  document_exists: boolean
}

export interface Message {
  id: number
  role: 'user' | 'assistant'
  content: string
  citations: Citation[]
}

export interface ConversationSummary {
  id: number
  title: string | null
  created_at: string
  updated_at: string
}

export interface Conversation extends ConversationSummary {
  messages: Message[]
}

export interface Health {
  status: string
  chat: boolean
  embeddings: boolean
}

/** An error whose message can be shown to the user as is (Italian). */
export class ApiError extends Error {}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  let response: Response
  try {
    response = await fetch(path, init)
  } catch {
    throw new ApiError(strings.networkError)
  }
  if (!response.ok) throw new ApiError(await errorDetail(response))
  return (response.status === 204 ? undefined : await response.json()) as T
}

async function errorDetail(response: Response): Promise<string> {
  try {
    const body = await response.json()
    if (typeof body.detail === 'string') return body.detail
  } catch {
    // not JSON
  }
  return strings.genericError
}

export const api = {
  health: () => request<Health>('/api/health'),

  listDocuments: () => request<DocumentInfo[]>('/api/documents'),
  uploadDocument: (file: File) => {
    const body = new FormData()
    body.append('file', file)
    return request<DocumentInfo>('/api/documents', { method: 'POST', body })
  },
  deleteDocument: (id: number) => request<void>(`/api/documents/${id}`, { method: 'DELETE' }),
  documentFileUrl: (id: number, page?: number) =>
    `/api/documents/${id}/file${page ? `#page=${page}` : ''}`,

  listConversations: () => request<ConversationSummary[]>('/api/conversations'),
  createConversation: () => request<ConversationSummary>('/api/conversations', { method: 'POST' }),
  getConversation: (id: number) => request<Conversation>(`/api/conversations/${id}`),
  deleteConversation: (id: number) =>
    request<void>(`/api/conversations/${id}`, { method: 'DELETE' }),
}

export interface AnswerHandlers {
  onToken: (token: string) => void
  onFinal: (message: Message) => void
  onError: (message: string) => void
}

/**
 * Ask a question and read the SSE answer (`token`*, then one `final` or `error`).
 * `fetch` + a stream reader, because EventSource cannot POST. At most one of onFinal/onError is
 * called: exactly one, unless a handler throws. Then the promise rejects with that error (a bug
 * in the caller, never reported through onError) and the stream is cancelled.
 */
export async function streamAnswer(
  conversationId: number,
  question: string,
  handlers: AnswerHandlers,
): Promise<void> {
  let response: Response
  try {
    response = await fetch(`/api/conversations/${conversationId}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question }),
    })
  } catch {
    handlers.onError(strings.networkError)
    return
  }
  if (!response.ok || !response.body) {
    handlers.onError(await errorDetail(response))
    return
  }

  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
  let buffer = ''
  let last: { name: string; data: unknown } | null = null
  try {
    read: for (;;) {
      // Only the read is guarded: an exception in a handler is the caller's bug, not a dropped
      // connection, and must not trigger onError as well.
      let chunk: ReadableStreamReadResult<string>
      try {
        chunk = await reader.read()
      } catch {
        break // connection dropped mid-answer
      }
      if (chunk.done) break
      buffer += chunk.value
      let end: number
      while ((end = buffer.indexOf('\n\n')) !== -1) {
        const event = parseEvent(buffer.slice(0, end))
        buffer = buffer.slice(end + 2)
        if (event?.name === 'token') handlers.onToken(event.data as string)
        else if (event?.name === 'final' || event?.name === 'error') {
          last = event
          break read
        }
      }
    }
  } finally {
    // Stops the server's work if a handler threw; harmless after the final or error event.
    reader.cancel().catch(() => {})
  }
  if (last?.name === 'final') handlers.onFinal(last.data as Message)
  else if (last?.name === 'error') handlers.onError(last.data as string)
  else handlers.onError(strings.streamInterrupted)
}

function parseEvent(block: string): { name: string; data: unknown } | null {
  let name = ''
  let data = ''
  for (const line of block.split('\n')) {
    if (line.startsWith('event: ')) name = line.slice(7)
    else if (line.startsWith('data: ')) data += line.slice(6)
  }
  if (!name) return null
  try {
    return { name, data: JSON.parse(data) }
  } catch {
    return null
  }
}
