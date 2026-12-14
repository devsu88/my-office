import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import LocalStatusBadge from './LocalStatusBadge'
import { deriveLocalStatus, type HealthState } from './localStatus'
import { strings } from './strings.it'
import type { DocumentCounts } from './useDocuments'

afterEach(() => {
  cleanup()
})

const EMPTY: DocumentCounts = { total: 0, ready: 0, processing: 0, failed: 0 }
const READY_2: DocumentCounts = { total: 2, ready: 2, processing: 0, failed: 0 }
const OK_HEALTH: HealthState = { status: 'ok', chat: true, embeddings: true }

describe('LocalStatusBadge (ticket A1, FR-21)', () => {
  it('shows green healthy state only when backend, models and documents are all healthy', () => {
    const status = deriveLocalStatus(OK_HEALTH, READY_2, null)
    expect(status.tone).toBe('ok')
    expect(status.badgeLabel).toBe(strings.statusBadgeHealthy)
    expect(status.degradedBanner).toBeNull()
    expect(status.searchState).toBe(strings.statusSearchReady)
  })

  it.each<[string, HealthState, DocumentCounts, string | null, string, string]>([
    [
      'initial health loading',
      null,
      EMPTY,
      null,
      'loading',
      strings.statusBadgeChecking,
    ],
    [
      'backend unreachable',
      'unreachable',
      READY_2,
      null,
      'error',
      strings.statusBadgeUnreachable,
    ],
    [
      'chat model down',
      { status: 'ok', chat: false, embeddings: true },
      READY_2,
      null,
      'error',
      strings.statusBadgeNotReady,
    ],
    [
      'embedding model down',
      { status: 'ok', chat: true, embeddings: false },
      READY_2,
      null,
      'error',
      strings.statusBadgeNotReady,
    ],
    [
      'both models down',
      { status: 'ok', chat: false, embeddings: false },
      READY_2,
      null,
      'error',
      strings.statusBadgeNotReady,
    ],
    [
      'documents processing',
      OK_HEALTH,
      { total: 3, ready: 2, processing: 1, failed: 0 },
      null,
      'warn',
      strings.statusBadgeProcessing,
    ],
    [
      'one failed document',
      OK_HEALTH,
      { total: 2, ready: 1, processing: 0, failed: 1 },
      null,
      'warn',
      strings.statusBadgeFailed(1),
    ],
    [
      'multiple failed documents',
      OK_HEALTH,
      { total: 3, ready: 1, processing: 0, failed: 2 },
      null,
      'warn',
      strings.statusBadgeFailed(2),
    ],
    [
      'documents fetch failed',
      OK_HEALTH,
      EMPTY,
      strings.networkError,
      'warn',
      strings.statusBadgeDocumentsError,
    ],
  ])(
    'is never green when %s',
    (_label, health, counts, docsError, expectedTone, expectedBadge) => {
      const derived = deriveLocalStatus(health, counts, docsError)
      expect(derived.tone).toBe(expectedTone)
      expect(derived.tone).not.toBe('ok')
      expect(derived.badgeLabel).toBe(expectedBadge)
      if (health === 'unreachable') {
        expect(derived.badgeLabel).not.toContain('100% locale')
      }
    },
  )

  it('opens and closes the status panel via click, Escape and close button, restoring focus', () => {
    render(
      <LocalStatusBadge
        health={OK_HEALTH}
        counts={{ total: 4, ready: 2, processing: 1, failed: 1 }}
        documentsError={null}
      />,
    )

    const trigger = screen.getByRole('button', { name: strings.statusBadgeProcessing })
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByRole('dialog')).toBeNull()

    fireEvent.click(trigger)
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    const dialog = screen.getByRole('dialog', { name: strings.statusPanelTitle })
    expect(dialog.textContent).toContain(strings.statusAssistantActive)
    expect(dialog.textContent).toContain(strings.statusDocumentsSummary(2, 1, 1))
    expect(dialog.textContent).toContain(strings.statusSearchPreparing)

    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.activeElement).toBe(trigger)

    fireEvent.click(trigger)
    fireEvent.click(screen.getByRole('button', { name: strings.close }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.activeElement).toBe(trigger)
  })

  it('renders measured extended status details (last indexed, model, version) when available', () => {
    const { rerender } = render(
      <LocalStatusBadge
        health={OK_HEALTH}
        counts={READY_2}
        documentsError={null}
        systemStatus={{
          chat_model: 'Qwen3.5-4B-Q4_K_M.gguf',
          embedding_model: 'Qwen3-Embedding-0.6B-Q8_0.gguf',
          documents: { ready: 2, processing: 0, failed: 0 },
          last_indexed_at: '2026-12-13T09:00:00.000Z',
          version: '0.1.0',
        }}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: strings.statusBadgeHealthy }))
    const dialog = screen.getByRole('dialog', { name: strings.statusPanelTitle })
    expect(dialog.textContent).toContain('Qwen3.5 4B')
    expect(dialog.textContent).not.toContain('.gguf')
    expect(dialog.textContent).not.toContain('Q4_K_M')
    expect(dialog.textContent).toContain('0.1.0')
    expect(dialog.textContent).toContain('2026')
    expect(dialog.textContent).not.toContain(strings.statusLastIndexedNone)

    // When model or timestamp are absent, show honest fallbacks instead of invented values.
    rerender(
      <LocalStatusBadge
        health={OK_HEALTH}
        counts={EMPTY}
        documentsError={null}
        systemStatus={{
          chat_model: null,
          embedding_model: null,
          documents: { ready: 0, processing: 0, failed: 0 },
          last_indexed_at: null,
          version: '0.1.0',
        }}
      />,
    )
    expect(dialog.textContent).toContain(strings.statusLastIndexedNone)
    expect(dialog.textContent).toContain(strings.statusModelUnavailable)
  })

  it('never mentions internal scripts in user-facing health/status copy', () => {
    const allStrings = (Object.values(strings) as unknown[])
      .filter((v): v is string => typeof v === 'string')
      .join('\n')
    expect(allStrings).not.toContain('serve-models.sh')
    expect(allStrings).not.toContain('scripts/')
  })

  it('traps Tab focus inside the status dialog when open (MO-17)', () => {
    render(<LocalStatusBadge health={OK_HEALTH} counts={READY_2} documentsError={null} />)

    fireEvent.click(screen.getByRole('button', { name: strings.statusBadgeHealthy }))
    const dialog = screen.getByRole('dialog', { name: strings.statusPanelTitle })
    const closeBtn = screen.getByRole('button', { name: strings.close })
    expect(document.activeElement).toBe(closeBtn)

    fireEvent.keyDown(document, { key: 'Tab', shiftKey: true })
    expect(dialog.contains(document.activeElement)).toBe(true)

    const tabNotCancelled = fireEvent.keyDown(document, { key: 'Tab' })
    expect(tabNotCancelled).toBe(false)
    expect(document.activeElement).toBe(closeBtn)
  })

  it('displays a user-friendly model label without exposing .gguf or quantization tags (MO-22)', () => {
    render(
      <LocalStatusBadge
        health={OK_HEALTH}
        counts={READY_2}
        documentsError={null}
        systemStatus={{
          chat_model: 'Qwen3.5-4B-Q4_K_M.gguf',
          embedding_model: 'Qwen3-Embedding-0.6B-Q8_0.gguf',
          documents: { ready: 2, processing: 0, failed: 0 },
          last_indexed_at: '2026-12-13T09:00:00.000Z',
          version: '0.1.0',
        }}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: strings.statusBadgeHealthy }))
    const dialog = screen.getByRole('dialog', { name: strings.statusPanelTitle })
    expect(dialog.textContent).toContain('Qwen3.5 4B')
    expect(dialog.textContent?.toLowerCase()).not.toContain('.gguf')
    expect(dialog.textContent).not.toContain('Q4_K_M')
  })

  it.each<[string, string]>([
    ['Qwen3.5-4B-Q4_K_M.gguf', 'Qwen3.5 4B'],
    ['/srv/models/Qwen3.5-4B-Q4_K_M.gguf', 'Qwen3.5 4B'],
    ['C:\\models\\Llama-3.2-3B-Instruct_IQ4_XS.GGUF', 'Llama 3.2 3B Instruct'],
    ['Mistral-7B.Q8_0.gguf', 'Mistral 7B'],
    ['CustomModel-BF16.gguf', 'CustomModel'],
    ['gemma-2-2b-it-fp16.gguf', 'gemma 2 2b it'],
    ['Model-F32.gguf', 'Model'],
    ['Model-MXFP4-00001-of-00002.gguf', 'Model'],
    ['my-unknown-model', 'my unknown model'],
    ['.gguf', 'Modello locale'],
    ['Q4_K_M.gguf', 'Modello locale'],
  ])(
    'maps raw model %s to user-friendly label %s without .gguf (MO-22)',
    (rawModel, expectedLabel) => {
      render(
        <LocalStatusBadge
          health={OK_HEALTH}
          counts={READY_2}
          documentsError={null}
          systemStatus={{
            chat_model: rawModel,
            embedding_model: null,
            documents: { ready: 2, processing: 0, failed: 0 },
            last_indexed_at: null,
            version: '0.1.0',
          }}
        />,
      )

      fireEvent.click(screen.getByRole('button', { name: strings.statusBadgeHealthy }))
      const dialog = screen.getByRole('dialog', { name: strings.statusPanelTitle })
      const modelEl = dialog.querySelector('.status-model-label')
      expect(modelEl?.textContent?.trim()).toBe(expectedLabel)
      expect(dialog.textContent?.toLowerCase()).not.toContain('.gguf')
    },
  )

  it('uses an idle non-green tone when zero documents exist (MO-24)', () => {
    const status = deriveLocalStatus(OK_HEALTH, EMPTY, null)
    expect(status.tone).toBe('idle')
    expect(status.tone).not.toBe('ok')
    expect(status.badgeLabel).toMatch(/nessun documento/i)
    expect(status.degradedBanner).toBeNull()
  })
})
