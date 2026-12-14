import { strings } from './strings.it'

export type DocumentStatus = 'processing' | 'ready' | 'failed'
export type DocumentStage = 'queued' | 'reading' | 'indexing' | 'done' | 'error'

export interface DocumentInfo {
  id: number
  name: string
  mime: string
  status: DocumentStatus
  stage?: DocumentStage
  error: string | null
  pages: number | null
  created_at: string
  indexed_at?: string | null
  collection_id?: number
}

export interface DocumentPreviewPage {
  page: number
  text: string
}

export interface DocumentPreview {
  id: number
  name: string
  mime: string
  status: DocumentStatus
  stage: DocumentStage
  error: string | null
  pages: number | null
  collection_id: number
  collection_name: string
  preview_pages: DocumentPreviewPage[]
  truncated: boolean
}

export interface Citation {
  n: number
  document_id: number
  document_name: string
  page: number
  excerpt: string
  document_exists: boolean
  /** FR-22: [start, end) offsets into `excerpt` (UTF-16 units) of the supporting sentences.
   * Absent or empty: no sentence was picked, the whole passage is the source. */
  spans?: Span[]
}

export type Span = [number, number]

/** The `highlights` event: spans per citation number, for a message already saved. */
export interface Highlights {
  message_id: number
  spans: Record<string, Span[]>
}

export type MessageKind =
  | 'answer'
  | 'no_answer'
  | 'off_topic'
  | 'library'
  | 'greeting'
  | 'info'
  | 'interrupted'

export interface Message {
  id: number
  role: 'user' | 'assistant'
  kind?: MessageKind | null
  content: string
  citations: Citation[]
}

export interface CollectionInfo {
  id: number
  name: string
  is_default: boolean
  documents_total: number
  documents_ready: number
}

export interface ConversationSummary {
  id: number
  title: string | null
  created_at: string
  updated_at: string
  collection_id?: number
}

export interface Conversation extends ConversationSummary {
  messages: Message[]
}

export interface Health {
  status: string
  chat: boolean
  embeddings: boolean
}

export interface SystemStatus {
  chat_model: string | null
  embedding_model: string | null
  documents: {
    ready: number
    processing: number
    failed: number
  }
  last_indexed_at: string | null
  version: string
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
  status: () => request<SystemStatus>('/api/status'),

  listCollections: () => request<CollectionInfo[]>('/api/collections'),
  createCollection: (name: string) =>
    request<CollectionInfo>('/api/collections', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name }),
    }),
  renameCollection: (id: number, name: string) =>
    request<CollectionInfo>(`/api/collections/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name }),
    }),
  deleteCollection: (id: number) =>
    request<void>(`/api/collections/${id}`, { method: 'DELETE' }),

  listDocuments: (collectionId?: number) =>
    request<DocumentInfo[]>(
      collectionId !== undefined ? `/api/documents?collection_id=${collectionId}` : '/api/documents',
    ),
  uploadDocument: (file: File, collectionId?: number) => {
    const body = new FormData()
    body.append('file', file)
    if (collectionId !== undefined) body.append('collection_id', String(collectionId))
    return request<DocumentInfo>('/api/documents', { method: 'POST', body })
  },
  moveDocument: (id: number, collectionId: number) =>
    request<DocumentInfo>(`/api/documents/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ collection_id: collectionId }),
    }),
  retryDocument: (id: number) =>
    request<DocumentInfo>(`/api/documents/${id}/retry`, { method: 'POST' }),
  deleteDocument: (id: number) => request<void>(`/api/documents/${id}`, { method: 'DELETE' }),
  getDocumentPreview: (id: number, options?: { signal?: AbortSignal }) =>
    request<DocumentPreview>(
      `/api/documents/${id}/preview`,
      options ? { signal: options.signal } : undefined,
    ),
  documentFileUrl: (id: number, page?: number) =>
    `/api/documents/${id}/file${page ? `#page=${page}` : ''}`,

  listConversations: (collectionId?: number) =>
    request<ConversationSummary[]>(
      collectionId !== undefined
        ? `/api/conversations?collection_id=${collectionId}`
        : '/api/conversations',
    ),
  createConversation: (collectionId?: number, options?: { signal?: AbortSignal }) =>
    request<ConversationSummary>(
      '/api/conversations',
      collectionId !== undefined
        ? {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ collection_id: collectionId }),
            signal: options?.signal,
          }
        : { method: 'POST', signal: options?.signal },
    ),
  getConversation: (id: number) => request<Conversation>(`/api/conversations/${id}`),
  deleteConversation: (id: number) =>
    request<void>(`/api/conversations/${id}`, { method: 'DELETE' }),
  stopGeneration: (id: number) =>
    request<void>(`/api/conversations/${id}/stop`, { method: 'POST' }),
}

export interface AnswerHandlers {
  onToken: (token: string) => void
  onFinal: (message: Message) => void
  onHighlights?: (highlights: Highlights) => void
  onAborted?: () => void
  onError: (message: string) => void
}

/**
 * Ask a question and read the SSE answer (`token`*, then one `final`, `error`, or `stopped`; after
 * `final` the server may still send one `highlights`). `fetch` + a stream reader, because
 * EventSource cannot POST. At most one of onFinal/onError/onAborted is called: unless a handler
 * throws, then the promise rejects with that error and the stream is cancelled.
 */
export async function streamAnswer(
  conversationId: number,
  question: string,
  handlers: AnswerHandlers,
  options?: { signal?: AbortSignal },
): Promise<void> {
  let response: Response
  try {
    response = await fetch(`/api/conversations/${conversationId}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question }),
      signal: options?.signal,
    })
  } catch {
    if (options?.signal?.aborted) {
      handlers.onAborted?.()
      return
    }
    handlers.onError(strings.networkError)
    return
  }
  if (!response.ok || !response.body) {
    handlers.onError(await errorDetail(response))
    return
  }

  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
  let buffer = ''
  let answered = false
  let aborted = false
  let failure: string | null = null
  try {
    read: for (;;) {
      // Only the read is guarded: an exception in a handler is the caller's bug, not a dropped
      // connection, and must not trigger onError as well.
      let chunk: ReadableStreamReadResult<string>
      try {
        chunk = await reader.read()
      } catch {
        break // connection dropped or aborted
      }
      if (chunk.done) break
      buffer += chunk.value
      let end: number
      while ((end = buffer.indexOf('\n\n')) !== -1) {
        const event = parseEvent(buffer.slice(0, end))
        buffer = buffer.slice(end + 2)
        if (event?.name === 'token' && !answered) handlers.onToken(event.data as string)
        else if (event?.name === 'final' && !answered) {
          answered = true
          handlers.onFinal(event.data as Message)
        } else if (event?.name === 'highlights' && answered) {
          handlers.onHighlights?.(event.data as Highlights)
          break read
        } else if (event?.name === 'stopped' && !answered) {
          aborted = true
          break read
        } else if (event?.name === 'error' && !answered) {
          failure = event.data as string
          break read
        }
      }
    }
  } finally {
    // Stops the server's work if a handler threw; harmless after the last event.
    reader.cancel().catch(() => {})
  }
  if (!answered) {
    if (aborted || options?.signal?.aborted) handlers.onAborted?.()
    else handlers.onError(failure ?? strings.streamInterrupted)
  }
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
