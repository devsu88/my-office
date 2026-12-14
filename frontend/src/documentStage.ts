import type { DocumentInfo, DocumentStage } from './api'
import { strings } from './strings.it'

export const PROCESSING_STAGES: readonly DocumentStage[] = ['queued', 'reading', 'indexing']

export function documentStageLabel(doc: Pick<DocumentInfo, 'status' | 'stage'>): string {
  return doc.stage ? strings.stages[doc.stage] : strings.status[doc.status]
}

export function processingStageIndex(stage?: DocumentStage): number {
  const index = stage ? PROCESSING_STAGES.indexOf(stage) : 0
  return index === -1 ? 0 : index
}
