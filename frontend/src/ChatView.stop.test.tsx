import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import ChatView from './ChatView'
import { strings } from './strings.it'

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn()
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('ChatView generation stop (ticket C3, FR-28, AC-20)', () => {
  it('stops mid-stream via POST /stop, renders interrupted turn without sources, and unlocks composer', async () => {
    let controllerRef!: ReadableStreamDefaultController<Uint8Array>
    const stopCalls: string[] = []

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === '/api/conversations' && init?.method === 'POST') {
          return Response.json({ id: 7, title: null, created_at: '', updated_at: '' })
        }
        if (url.startsWith('/api/conversations') && !init?.method) {
          return Response.json([{ id: 7, title: 'Penale?', created_at: '', updated_at: '' }])
        }
        if (url === '/api/conversations/7/stop' && init?.method === 'POST') {
          stopCalls.push(url)
          const final = {
            id: 42,
            role: 'assistant',
            kind: 'interrupted',
            content: 'La penale prevista',
            citations: [],
          }
          controllerRef.enqueue(
            new TextEncoder().encode(`event: final\ndata: ${JSON.stringify(final)}\n\n`),
          )
          controllerRef.close()
          return new Response(null, { status: 204 })
        }
        if (url === '/api/conversations/7/messages') {
          const body = new ReadableStream<Uint8Array>({
            start(c) {
              controllerRef = c
              c.enqueue(new TextEncoder().encode('event: token\ndata: "La penale prevista"\n\n'))
            },
          })
          return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } })
        }
        return Response.json([])
      }),
    )

    render(<ChatView />)
    const input = screen.getByLabelText<HTMLTextAreaElement>(strings.questionLabel)
    fireEvent.change(input, { target: { value: 'Qual è la penale?' } })
    fireEvent.click(screen.getByRole('button', { name: strings.send }))

    await screen.findByText(strings.streamingAnswering)
    const stopButton = screen.getByRole('button', { name: strings.stopGeneration })
    fireEvent.click(stopButton)

    await screen.findByText(strings.interruptedLabel)
    expect(screen.getByText('La penale prevista')).toBeTruthy()
    expect(stopCalls).toEqual(['/api/conversations/7/stop'])
    expect(screen.queryByRole('button', { name: strings.stopGeneration })).toBeNull()
    expect(screen.queryByText(strings.sources)).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()

    // Composer is unlocked for a follow-up question.
    fireEvent.change(input, { target: { value: 'Nuova domanda' } })
    expect(screen.getByRole('button', { name: strings.send }).hasAttribute('disabled')).toBe(false)
  })

  it('restores the question when stopped before the first token (event: stopped)', async () => {
    let controllerRef!: ReadableStreamDefaultController<Uint8Array>

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === '/api/conversations' && init?.method === 'POST') {
          return Response.json({ id: 8, title: null, created_at: '', updated_at: '' })
        }
        if (url.startsWith('/api/conversations') && !init?.method) {
          return Response.json([])
        }
        if (url === '/api/conversations/8/stop' && init?.method === 'POST') {
          controllerRef.enqueue(new TextEncoder().encode('event: stopped\ndata: null\n\n'))
          controllerRef.close()
          return new Response(null, { status: 204 })
        }
        if (url === '/api/conversations/8/messages') {
          const body = new ReadableStream<Uint8Array>({
            start(c) {
              controllerRef = c
            },
          })
          return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } })
        }
        return Response.json([])
      }),
    )

    render(<ChatView />)
    const input = screen.getByLabelText<HTMLTextAreaElement>(strings.questionLabel)
    fireEvent.change(input, { target: { value: 'Domanda interrotta subito' } })
    fireEvent.click(screen.getByRole('button', { name: strings.send }))

    await screen.findByText(strings.thinking)
    fireEvent.click(screen.getByRole('button', { name: strings.stopGeneration }))

    await vi.waitFor(() => expect(input.value).toBe('Domanda interrotta subito'))
    expect(screen.queryByText(strings.interruptedLabel)).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('aborts via AbortController fallback if /stop fails, without showing an error alert', async () => {
    let capturedSignal: AbortSignal | null | undefined

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === '/api/conversations' && init?.method === 'POST') {
          return Response.json({ id: 9, title: null, created_at: '', updated_at: '' })
        }
        if (url.startsWith('/api/conversations') && !init?.method) {
          return Response.json([])
        }
        if (url === '/api/conversations/9/stop' && init?.method === 'POST') {
          return new Response(null, { status: 500 })
        }
        if (url === '/api/conversations/9/messages') {
          capturedSignal = init?.signal
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              init?.signal?.addEventListener('abort', () => {
                controller.error(new DOMException('Aborted', 'AbortError'))
              })
            },
          })
          return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } })
        }
        return Response.json([])
      }),
    )

    render(<ChatView />)
    const input = screen.getByLabelText<HTMLTextAreaElement>(strings.questionLabel)
    fireEvent.change(input, { target: { value: 'Domanda con fallback' } })
    fireEvent.click(screen.getByRole('button', { name: strings.send }))

    await screen.findByText(strings.thinking)
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: strings.stopGeneration }))
    })

    await vi.waitFor(() => expect(capturedSignal?.aborted).toBe(true))
    await vi.waitFor(() => expect(input.value).toBe('Domanda con fallback'))
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('aborts in-flight createConversation when stopped before conversation id exists (MO-08)', async () => {
    let createSignal: AbortSignal | undefined
    const messageCalls: string[] = []

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === '/api/conversations' && init?.method === 'POST') {
          createSignal = init.signal ?? undefined
          return new Promise<Response>((_resolve, reject) => {
            init.signal?.addEventListener('abort', () => {
              reject(new DOMException('Aborted', 'AbortError'))
            })
          })
        }
        if (url.startsWith('/api/conversations') && !init?.method) {
          return Response.json([])
        }
        if (url.endsWith('/messages')) {
          messageCalls.push(url)
        }
        return Response.json([])
      }),
    )

    render(<ChatView />)
    const input = screen.getByLabelText<HTMLTextAreaElement>(strings.questionLabel)
    fireEvent.change(input, { target: { value: 'Domanda fermata subito' } })
    fireEvent.click(screen.getByRole('button', { name: strings.send }))

    await screen.findByText(strings.thinking)
    fireEvent.click(screen.getByRole('button', { name: strings.stopGeneration }))

    await vi.waitFor(() => expect(createSignal?.aborted).toBe(true))
    await vi.waitFor(() => expect(input.value).toBe('Domanda fermata subito'))
    expect(messageCalls).toHaveLength(0)
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('preserves partial interrupted turn in thread when AbortController fallback fires after tokens (MO-08)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === '/api/conversations' && init?.method === 'POST') {
          return Response.json({ id: 10, title: null, created_at: '', updated_at: '' })
        }
        if (url === '/api/conversations/10') {
          return Response.json({
            id: 10,
            title: 'Qual è la penale?',
            created_at: '',
            updated_at: '',
            messages: [
              { id: 1, role: 'user', content: 'Qual è la penale?', citations: [] },
              {
                id: 2,
                role: 'assistant',
                kind: 'interrupted',
                content: 'La penale prevista',
                citations: [],
              },
            ],
          })
        }
        if (url.startsWith('/api/conversations') && !init?.method) {
          return Response.json([{ id: 10, title: 'Qual è la penale?', created_at: '', updated_at: '' }])
        }
        if (url === '/api/conversations/10/stop' && init?.method === 'POST') {
          return new Response(null, { status: 500 })
        }
        if (url === '/api/conversations/10/messages') {
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('event: token\ndata: "La penale prevista"\n\n'))
              init?.signal?.addEventListener('abort', () => {
                controller.error(new DOMException('Aborted', 'AbortError'))
              })
            },
          })
          return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } })
        }
        return Response.json([])
      }),
    )

    render(<ChatView />)
    const input = screen.getByLabelText<HTMLTextAreaElement>(strings.questionLabel)
    fireEvent.change(input, { target: { value: 'Qual è la penale?' } })
    fireEvent.click(screen.getByRole('button', { name: strings.send }))

    await screen.findByText(strings.streamingAnswering)
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: strings.stopGeneration }))
    })

    await screen.findByText(strings.interruptedLabel)
    expect(screen.getByText('La penale prevista')).toBeTruthy()
    expect(input.value).toBe('')
    expect(screen.queryByRole('alert')).toBeNull()
  })
})
