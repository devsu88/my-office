import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DocumentInfo } from './api'
import ChatView from './ChatView'
import { strings } from './strings.it'
import { countDocuments, type DocumentsState } from './useDocuments'

function makeDoc(
  id: number,
  name: string,
  status: DocumentInfo['status'],
  error: string | null = null,
): DocumentInfo {
  return {
    id,
    name,
    mime: 'application/pdf',
    status,
    error,
    pages: status === 'ready' ? 3 : null,
    created_at: '2026-12-13 09:00:00',
  }
}

function makeState(
  documents: DocumentInfo[],
  opts?: { loading?: boolean; error?: string | null; refresh?: () => Promise<void> },
): DocumentsState {
  return {
    documents,
    counts: countDocuments(documents),
    loading: opts?.loading ?? false,
    error: opts?.error ?? null,
    refresh: opts?.refresh ?? vi.fn(async () => {}),
  }
}

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn()
  vi.stubGlobal('fetch', vi.fn(async () => Response.json([])))
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('OnboardingEmptyState in ChatView (ticket A5, §4.7)', () => {
  it('shows three-step onboarding and local privacy box with zero documents', () => {
    const onOpenDocuments = vi.fn()
    render(<ChatView documentsState={makeState([])} onOpenDocuments={onOpenDocuments} />)

    expect(screen.getByText(strings.onboardingTitle)).toBeTruthy()
    expect(screen.getByText(strings.onboardingStep1)).toBeTruthy()
    expect(screen.getByText(strings.onboardingStep2)).toBeTruthy()
    expect(screen.getByText(strings.onboardingStep3)).toBeTruthy()
    expect(screen.getByText(strings.onboardingPrivacy)).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: strings.onboardingAddFirst }))
    expect(onOpenDocuments).toHaveBeenCalledTimes(1)

    const textarea = screen.getByLabelText<HTMLTextAreaElement>(strings.questionLabel)
    expect(textarea.disabled).toBe(true)
    expect(screen.getByText(strings.composerNoDocumentsReason)).toBeTruthy()
  })

  it('shows waiting state and explains why composer is disabled when only processing documents exist', () => {
    render(
      <ChatView
        documentsState={makeState([makeDoc(1, 'contratto.pdf', 'processing')])}
        onOpenDocuments={vi.fn()}
      />,
    )

    expect(screen.getByText(strings.onboardingProcessingTitle)).toBeTruthy()
    expect(screen.getByText('contratto.pdf')).toBeTruthy()
    expect(screen.getByLabelText<HTMLTextAreaElement>(strings.questionLabel).disabled).toBe(true)
    expect(screen.getByText(strings.composerProcessingReason)).toBeTruthy()
  })

  it('shows specific failure reasons and honest guidance when only failed documents exist', () => {
    const onOpenDocuments = vi.fn()
    render(
      <ChatView
        documentsState={makeState([
          makeDoc(
            2,
            'scansione.pdf',
            'failed',
            'Nessun testo trovato (le scansioni non sono ancora supportate)',
          ),
        ])}
        onOpenDocuments={onOpenDocuments}
      />,
    )

    expect(screen.getByText(strings.onboardingFailedTitle)).toBeTruthy()
    expect(screen.getByText('scansione.pdf')).toBeTruthy()
    expect(
      screen.getByText('Nessun testo trovato (le scansioni non sono ancora supportate)'),
    ).toBeTruthy()
    expect(screen.queryByRole('button', { name: strings.retry })).toBeNull() // no fake retry in Slice A
    fireEvent.click(screen.getByRole('button', { name: strings.onboardingGoToDocuments }))
    expect(onOpenDocuments).toHaveBeenCalledTimes(1)
    expect(screen.getByLabelText<HTMLTextAreaElement>(strings.questionLabel).disabled).toBe(true)
    expect(screen.getByText(strings.composerFailedReason)).toBeTruthy()
  })

  it('shows loading or retryable error state instead of fake zero-document onboarding', () => {
    const refresh = vi.fn(async () => {})
    const { rerender } = render(
      <ChatView
        documentsState={makeState([], { loading: true, refresh })}
        onOpenDocuments={vi.fn()}
      />,
    )
    expect(screen.getByText(strings.documentsLoading)).toBeTruthy()
    expect(screen.queryByText(strings.onboardingTitle)).toBeNull()

    rerender(
      <ChatView
        documentsState={makeState([], { loading: false, error: strings.networkError, refresh })}
        onOpenDocuments={vi.fn()}
      />,
    )
    expect(screen.getByRole('alert').textContent).toContain(strings.networkError)
    expect(screen.queryByText(strings.onboardingTitle)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: strings.retry }))
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('hides onboarding and enables chat once at least one document is ready', () => {
    render(
      <ChatView
        documentsState={makeState([makeDoc(1, 'contratto.pdf', 'ready')])}
        onOpenDocuments={vi.fn()}
      />,
    )

    expect(screen.queryByText(strings.onboardingTitle)).toBeNull()
    expect(screen.getByText(strings.emptyChatTitle)).toBeTruthy()
    expect(screen.getByLabelText<HTMLTextAreaElement>(strings.questionLabel).disabled).toBe(false)
  })
})
