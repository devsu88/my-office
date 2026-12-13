import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DocumentInfo } from './api'
import DocumentsView from './DocumentsView'
import { strings } from './strings.it'
import { countDocuments, type DocumentsState } from './useDocuments'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const DOCS: DocumentInfo[] = [
  {
    id: 1,
    name: 'contratto-fornitura.pdf',
    mime: 'application/pdf',
    status: 'ready',
    error: null,
    pages: 12,
    created_at: '2026-12-13 09:00:00',
  },
  {
    id: 2,
    name: 'note-riunione.md',
    mime: 'text/markdown',
    status: 'processing',
    error: null,
    pages: null,
    created_at: '2026-12-13 09:05:00',
  },
  {
    id: 3,
    name: 'scansione.pdf',
    mime: 'application/pdf',
    status: 'failed',
    error: 'Nessun testo trovato (le scansioni non sono ancora supportate)',
    pages: null,
    created_at: '2026-12-13 09:10:00',
  },
]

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

describe('DocumentsView (ticket A5, §4.6)', () => {
  it('shows loading state and error state with retry instead of a fake empty state', () => {
    const refresh = vi.fn(async () => {})
    const { rerender } = render(
      <DocumentsView documentsState={makeState([], { loading: true, refresh })} />,
    )
    expect(screen.getByText(strings.documentsLoading)).toBeTruthy()
    expect(screen.queryByText(strings.documentsEmpty)).toBeNull()

    rerender(
      <DocumentsView
        documentsState={makeState([], { loading: false, error: strings.networkError, refresh })}
      />,
    )
    expect(screen.getByRole('alert').textContent).toContain(strings.networkError)
    expect(screen.queryByText(strings.documentsEmpty)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: strings.retry }))
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('filters documents by name and announces the count via aria-live', () => {
    render(<DocumentsView documentsState={makeState(DOCS)} />)

    const search = screen.getByLabelText(strings.documentsSearchLabel)
    fireEvent.change(search, { target: { value: 'contratto' } })

    expect(screen.getByText('contratto-fornitura.pdf')).toBeTruthy()
    expect(screen.queryByText('note-riunione.md')).toBeNull()
    expect(screen.getByText(strings.documentsSearchCount(1, 3))).toBeTruthy()

    fireEvent.change(search, { target: { value: 'inesistente' } })
    expect(screen.getAllByText(strings.documentsSearchCount(0, 3)).length).toBeGreaterThanOrEqual(1)

    fireEvent.click(screen.getByRole('button', { name: strings.documentsSearchClear }))
    expect(screen.getByText('note-riunione.md')).toBeTruthy()
  })

  it('confirms deletion in UI with historical-citation notice and never calls window.confirm', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm')
    const refresh = vi.fn(async () => {})
    const fetchMock = vi.fn(async () => new Response(null, { status: 204 }))
    vi.stubGlobal('fetch', fetchMock)

    render(<DocumentsView documentsState={makeState(DOCS, { refresh })} />)

    const delButton = screen.getByRole('button', {
      name: strings.deleteDocument('contratto-fornitura.pdf'),
    })
    fireEvent.click(delButton)

    const dialog = screen.getByRole('alertdialog', { name: strings.deleteDocumentTitle })
    expect(dialog.textContent).toContain('riferimento storico')

    // Cancel aborts deletion.
    fireEvent.click(within(dialog).getByRole('button', { name: strings.cancel }))
    expect(fetchMock).not.toHaveBeenCalled()
    expect(screen.queryByRole('alertdialog')).toBeNull()

    // Confirm triggers DELETE and refreshes list.
    fireEvent.click(delButton)
    const dialog2 = screen.getByRole('alertdialog', { name: strings.deleteDocumentTitle })
    fireEvent.click(within(dialog2).getByRole('button', { name: strings.delete }))

    await vi.waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith('/api/documents/1', { method: 'DELETE' }),
    )
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(confirmSpy).not.toHaveBeenCalled()
    confirmSpy.mockRestore()
  })

  it.each<[number, string, string]>([
    [
      409,
      'duplicato.pdf',
      'Questo file è già presente tra i tuoi documenti. Se la sua elaborazione è fallita, eliminalo e caricalo di nuovo.',
    ],
    [413, 'enorme.pdf', 'File troppo grande: il limite è 50 MB.'],
    [415, 'foglio.docx', 'Tipo di file non supportato: puoi caricare PDF, .txt e .md.'],
  ])('displays specific backend error for HTTP %s upload rejection', async (status, fileName, detail) => {
    const refresh = vi.fn(async () => {})
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ detail }, { status })),
    )

    render(<DocumentsView documentsState={makeState([], { refresh })} />)
    const input = screen.getByLabelText(strings.uploadLabel) as HTMLInputElement
    const file = new File(['abc'], fileName, { type: 'application/octet-stream' })
    fireEvent.change(input, { target: { files: [file] } })

    expect(await screen.findByText(`${fileName}: ${detail}`)).toBeTruthy()
  })

  it('shows scanned-PDF failure details directly in the document row', () => {
    render(<DocumentsView documentsState={makeState(DOCS)} />)
    const row = screen.getByRole('row', { name: /scansione\.pdf/ })
    expect(within(row).getByText(strings.status.failed)).toBeTruthy()
    expect(
      within(row).getByText('Nessun testo trovato (le scansioni non sono ancora supportate)'),
    ).toBeTruthy()
    expect(
      within(row).getByRole('link', { name: strings.openDocument('scansione.pdf') }),
    ).toBeTruthy()
  })
})
