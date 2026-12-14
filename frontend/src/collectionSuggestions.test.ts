import { describe, expect, it } from 'vitest'
import { suggestedQuestionsForCollection } from './collectionSuggestions'
import { strings } from './strings.it'
import type { CollectionInfo } from './api'

const col = (name: string, is_default = false): CollectionInfo => ({
  id: is_default ? 1 : 2,
  name,
  is_default,
  documents_total: 1,
  documents_ready: 1,
})

describe('suggestedQuestionsForCollection (MO-22)', () => {
  it('returns default suggestions for null or default collection', () => {
    expect(suggestedQuestionsForCollection(null)).toBe(strings.suggestedQuestions)
    expect(suggestedQuestionsForCollection(col('Generale', true))).toBe(strings.suggestedQuestions)
  })

  it('matches contracts, invoices, and meetings collections case-insensitively and with accents', () => {
    expect(suggestedQuestionsForCollection(col('Contratti 2026'))).toBe(
      strings.suggestedQuestionsContracts,
    )
    expect(suggestedQuestionsForCollection(col('Contabilità'))).toBe(
      strings.suggestedQuestionsInvoices,
    )
    expect(suggestedQuestionsForCollection(col('RIUNIONI CDA'))).toBe(
      strings.suggestedQuestionsMeetings,
    )
  })

  it('does not false-match substrings inside unrelated words (MO-22)', () => {
    expect(suggestedQuestionsForCollection(col('Sospeso'))).toEqual([])
    expect(suggestedQuestionsForCollection(col('Raccordo'))).toEqual([])
    expect(suggestedQuestionsForCollection(col('Archivio CDAX'))).toEqual([])
    expect(suggestedQuestionsForCollection(col('Note personali'))).toEqual([])
  })
})
