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
