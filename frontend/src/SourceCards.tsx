import type { Citation } from './api'
import { strings } from './strings.it'

const PREVIEW_MAX_CHARS = 140

function excerptPreview(text: string): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  if (clean.length <= PREVIEW_MAX_CHARS) return clean
  return `${clean.slice(0, PREVIEW_MAX_CHARS).trimEnd()}…`
}

export interface SourceCardsProps {
  messageId: number
  citations: Citation[]
  selectedN: number | null
  onSelect: (n: number, trigger: HTMLElement) => void
}

/** Numbered source cards rendered under each cited assistant answer (§4.3, FR-14). */
export default function SourceCards({
  messageId,
  citations,
  selectedN,
  onSelect,
}: SourceCardsProps) {
  if (citations.length === 0) return null

  return (
    <div className="source-cards" aria-label={strings.sources}>
      <p className="source-cards-eyebrow">{strings.sources}</p>
      <ol className="source-cards-list">
        {citations.map((c) => {
          const isCurrent = selectedN === c.n
          return (
            <li key={`${messageId}-${c.n}`}>
              <button
                type="button"
                className={`source-list-card ${!c.document_exists ? 'is-deleted' : ''}`}
                aria-current={isCurrent ? 'true' : undefined}
                onClick={(event) => onSelect(c.n, event.currentTarget)}
              >
                <span className="source-card-num" aria-hidden="true">
                  {c.n}
                </span>
                <span className="source-card-body">
                  <span className="source-card-meta">
                    <span className="source-card-file">{c.document_name}</span>
                    <span className="source-card-sep" aria-hidden="true">
                      ·
                    </span>
                    <span className="source-card-page">{strings.page(c.page)}</span>
                    {!c.document_exists && (
                      <span className="source-deleted-pill">{strings.documentDeleted}</span>
                    )}
                  </span>
                  <span className="source-card-preview">«{excerptPreview(c.excerpt)}»</span>
                </span>
              </button>
            </li>
          )
        })}
      </ol>
    </div>
  )
}
