import { afterEach, expect, it, vi } from 'vitest'
import { streamAnswer } from './api'

afterEach(() => {
  vi.unstubAllGlobals()
})

function sseResponse(...events: [string, unknown][]): Response {
  const body = events.map(([name, data]) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`)
  return new Response(body.join(''), { headers: { 'Content-Type': 'text/event-stream' } })
}

it('a failing onFinal handler is not reported as an interrupted answer', async () => {
  const final = { id: 2, role: 'assistant', content: 'Risposta [1].', citations: [] }
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => sseResponse(['token', 'Risposta'], ['final', final])),
  )
  const bug = new Error('bug in onFinal')
  const handlers = {
    onToken: vi.fn(),
    onFinal: vi.fn(() => {
      throw bug
    }),
    onError: vi.fn(),
  }

  // The turn was saved on the server: showing "interrotta" and putting the question back would
  // invite a duplicate turn. The handler's own error surfaces instead.
  await expect(streamAnswer(1, 'Domanda?', handlers)).rejects.toBe(bug)
  expect(handlers.onToken).toHaveBeenCalledWith('Risposta')
  expect(handlers.onFinal).toHaveBeenCalledWith(final)
  expect(handlers.onError).not.toHaveBeenCalled()
})

it('a failing onToken handler is not reported as an interrupted answer', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => sseResponse(['token', 'Risposta'])))
  const bug = new Error('bug in onToken')
  const handlers = {
    onToken: vi.fn(() => {
      throw bug
    }),
    onFinal: vi.fn(),
    onError: vi.fn(),
  }

  await expect(streamAnswer(1, 'Domanda?', handlers)).rejects.toBe(bug)
  expect(handlers.onError).not.toHaveBeenCalled()
})

it('cancels the answer stream when a handler throws', async () => {
  const cancel = vi.fn()
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      // A token and then nothing: the server would keep generating while nobody reads.
      controller.enqueue(new TextEncoder().encode('event: token\ndata: "Risposta"\n\n'))
    },
    cancel,
  })
  vi.stubGlobal('fetch', vi.fn(async () => new Response(body)))
  const handlers = {
    onToken: vi.fn(() => {
      throw new Error('bug in onToken')
    }),
    onFinal: vi.fn(),
    onError: vi.fn(),
  }

  await expect(streamAnswer(1, 'Domanda?', handlers)).rejects.toThrow('bug in onToken')
  await vi.waitFor(() => expect(cancel).toHaveBeenCalled())
})

const FINAL = { id: 2, role: 'assistant', content: 'Risposta [1].', citations: [] }
const HIGHLIGHTS = { message_id: 2, spans: { '1': [[13, 26]] } }

it('reports the answer at once and the supporting sentences when they follow', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => sseResponse(['token', 'Risposta'], ['final', FINAL], ['highlights', HIGHLIGHTS])),
  )
  const order: string[] = []
  const handlers = {
    onToken: vi.fn(),
    onFinal: vi.fn(() => order.push('final')),
    onHighlights: vi.fn(() => order.push('highlights')),
    onError: vi.fn(),
  }

  await streamAnswer(1, 'Domanda?', handlers)

  expect(order).toEqual(['final', 'highlights'])
  expect(handlers.onFinal).toHaveBeenCalledWith(FINAL)
  expect(handlers.onHighlights).toHaveBeenCalledWith(HIGHLIGHTS)
  expect(handlers.onError).not.toHaveBeenCalled()
})

it('keeps the stream open after the final answer until the highlights arrive', async () => {
  const cancel = vi.fn()
  let controller!: ReadableStreamDefaultController<Uint8Array>
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c
      c.enqueue(new TextEncoder().encode(`event: final\ndata: ${JSON.stringify(FINAL)}\n\n`))
    },
    cancel,
  })
  vi.stubGlobal('fetch', vi.fn(async () => new Response(body)))
  const handlers = { onToken: vi.fn(), onFinal: vi.fn(), onHighlights: vi.fn(), onError: vi.fn() }

  const done = streamAnswer(1, 'Domanda?', handlers)
  await vi.waitFor(() => expect(handlers.onFinal).toHaveBeenCalledTimes(1))
  expect(cancel).not.toHaveBeenCalled() // the server is still computing the highlights
  expect(handlers.onHighlights).not.toHaveBeenCalled()

  controller.enqueue(new TextEncoder().encode(`event: highlights\ndata: ${JSON.stringify(HIGHLIGHTS)}\n\n`))
  controller.close()
  await done

  expect(handlers.onHighlights).toHaveBeenCalledWith(HIGHLIGHTS)
  expect(handlers.onError).not.toHaveBeenCalled()
})

it('a connection lost after the final answer is not an interrupted answer', async () => {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(`event: final\ndata: ${JSON.stringify(FINAL)}\n\n`))
    },
    pull(controller) {
      // Called once the final event has been read: the connection then drops. (Erroring in
      // start() would discard the queued event.)
      controller.error(new TypeError('network error'))
    },
  })
  vi.stubGlobal('fetch', vi.fn(async () => new Response(body)))
  const handlers = { onToken: vi.fn(), onFinal: vi.fn(), onHighlights: vi.fn(), onError: vi.fn() }

  await streamAnswer(1, 'Domanda?', handlers)

  expect(handlers.onFinal).toHaveBeenCalledTimes(1)
  expect(handlers.onHighlights).not.toHaveBeenCalled()
  expect(handlers.onError).not.toHaveBeenCalled()
})

it('calls onAborted and never onError when stopped via server event or AbortSignal (C3)', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => sseResponse(['stopped', null])))
  const handlers = {
    onToken: vi.fn(),
    onFinal: vi.fn(),
    onAborted: vi.fn(),
    onError: vi.fn(),
  }
  await streamAnswer(1, 'Domanda?', handlers)
  expect(handlers.onAborted).toHaveBeenCalledTimes(1)
  expect(handlers.onError).not.toHaveBeenCalled()

  const controller = new AbortController()
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init?: RequestInit) => {
      controller.abort()
      if (init?.signal?.aborted) throw new DOMException('Aborted', 'AbortError')
      return sseResponse()
    }),
  )
  const handlers2 = {
    onToken: vi.fn(),
    onFinal: vi.fn(),
    onAborted: vi.fn(),
    onError: vi.fn(),
  }
  await streamAnswer(1, 'Domanda?', handlers2, { signal: controller.signal })
  expect(handlers2.onAborted).toHaveBeenCalledTimes(1)
  expect(handlers2.onError).not.toHaveBeenCalled()
})
