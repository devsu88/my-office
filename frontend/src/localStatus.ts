import type { Health } from './api'
import { strings } from './strings.it'
import type { DocumentCounts } from './useDocuments'

export type HealthState = Health | null | 'unreachable'
export type LocalStatusTone = 'ok' | 'idle' | 'warn' | 'error' | 'loading'

export interface DerivedLocalStatus {
  tone: LocalStatusTone
  badgeLabel: string
  assistantTitle: string
  assistantDetail: string
  searchState: string
  degradedBanner: string | null
}

const MODEL_SHARD_SUFFIX = /-\d{5}-of-\d{5}$/i
const MODEL_QUANT_TAIL =
  /(?:^|[-_.])(?:I?Q\d+(?:_[A-Z0-9]+)*|B?F(?:16|32)|FP(?:16|32)|MXFP\d+|INT\d+)$/i

/** Turn a technical model filename or path into a plain user-facing label (MO-22). */
export function formatModelLabel(raw: string): string {
  const baseName = raw.trim().replace(/^.*[\\/]/, '')
  let name = baseName.replace(/\.gguf$/i, '').replace(MODEL_SHARD_SUFFIX, '')
  while (MODEL_QUANT_TAIL.test(name)) {
    name = name.replace(MODEL_QUANT_TAIL, '')
  }
  const cleaned = name
    .replace(/[-_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/[.-]+$/g, '')
    .trim()
  return cleaned || strings.statusModelFallback
}

/** Derive an honest, plain-language local status from real `/api/health` and document counts. */
export function deriveLocalStatus(
  health: HealthState,
  counts: DocumentCounts,
  documentsError: string | null,
): DerivedLocalStatus {
  if (health === 'unreachable') {
    return {
      tone: 'error',
      badgeLabel: strings.statusBadgeUnreachable,
      assistantTitle: strings.statusAssistantDown,
      assistantDetail: strings.backendDown,
      searchState: strings.statusSearchUnavailable,
      degradedBanner: strings.backendDown,
    }
  }

  if (health === null) {
    return {
      tone: 'loading',
      badgeLabel: strings.statusBadgeChecking,
      assistantTitle: strings.statusAssistantChecking,
      assistantDetail: strings.statusAssistantCheckingDetail,
      searchState: strings.statusSearchPreparing,
      degradedBanner: null,
    }
  }

  if (!health.chat || !health.embeddings) {
    const detail =
      !health.chat && !health.embeddings
        ? strings.modelsDown
        : !health.chat
          ? strings.chatDown
          : strings.embeddingsDown
    return {
      tone: 'error',
      badgeLabel: strings.statusBadgeNotReady,
      assistantTitle: strings.statusAssistantDown,
      assistantDetail: detail,
      searchState: health.embeddings ? strings.statusSearchReady : strings.statusSearchUnavailable,
      degradedBanner: detail,
    }
  }

  if (documentsError) {
    return {
      tone: 'warn',
      badgeLabel: strings.statusBadgeDocumentsError,
      assistantTitle: strings.statusAssistantActive,
      assistantDetail: strings.statusAssistantActiveDetail,
      searchState: strings.statusSearchUnavailable,
      degradedBanner: null,
    }
  }

  if (counts.processing > 0) {
    return {
      tone: 'warn',
      badgeLabel: strings.statusBadgeProcessing,
      assistantTitle: strings.statusAssistantActive,
      assistantDetail: strings.statusAssistantActiveDetail,
      searchState: strings.statusSearchPreparing,
      degradedBanner: null,
    }
  }

  if (counts.failed > 0) {
    return {
      tone: 'warn',
      badgeLabel: strings.statusBadgeFailed(counts.failed),
      assistantTitle: strings.statusAssistantActive,
      assistantDetail: strings.statusAssistantActiveDetail,
      searchState: strings.statusSearchReady,
      degradedBanner: null,
    }
  }

  if (counts.total === 0) {
    return {
      tone: 'idle',
      badgeLabel: strings.statusBadgeEmpty,
      assistantTitle: strings.statusAssistantActive,
      assistantDetail: strings.statusAssistantActiveDetail,
      searchState: strings.statusSearchEmpty,
      degradedBanner: null,
    }
  }

  return {
    tone: 'ok',
    badgeLabel: strings.statusBadgeHealthy,
    assistantTitle: strings.statusAssistantActive,
    assistantDetail: strings.statusAssistantActiveDetail,
    searchState: strings.statusSearchReady,
    degradedBanner: null,
  }
}
