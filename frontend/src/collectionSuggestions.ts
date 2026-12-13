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
  const name = collection.name.toLowerCase()
  if (/contratt|fornit|legal|accord/.test(name)) return strings.suggestedQuestionsContracts
  if (/fattur|contab|spes|preventiv|pagament/.test(name)) return strings.suggestedQuestionsInvoices
  if (/riunion|verbal|progett|cda|appunt/.test(name)) return strings.suggestedQuestionsMeetings
  return []
}
