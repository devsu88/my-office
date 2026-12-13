import type { CollectionInfo } from './api'
import { strings } from './strings.it'

/**
 * Curated static suggestions per collection (§4.4, Slice B6).
 * Returns [] when a custom collection has no domain-matched prompts so the section disappears
 * cleanly instead of showing irrelevant prompts.
 */
export function suggestedQuestionsForCollection(
  collection: CollectionInfo | null,
): readonly string[] {
  if (!collection) return strings.suggestedQuestions
  if (collection.is_default) return strings.suggestedQuestions
  const name = collection.name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
  if (/\b(?:contratt|fornit|legal|accord)/.test(name)) return strings.suggestedQuestionsContracts
  if (/\b(?:fattur|contab|spes|preventiv|pagament)/.test(name)) return strings.suggestedQuestionsInvoices
  if (/\b(?:riunion|verbal|progett|cda\b|appunt)/.test(name)) return strings.suggestedQuestionsMeetings
  return []
}
