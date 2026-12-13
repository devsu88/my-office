import {
  documentStageLabel,
  PROCESSING_STAGES,
  processingStageIndex,
} from './documentStage'
import { strings } from './strings.it'
import type { DocumentsState } from './useDocuments'

export interface OnboardingEmptyStateProps {
  documentsState: DocumentsState
  onOpenDocuments: () => void
}

/** Empty, loading, error and onboarding states for Chat when no ready document exists (§4.7). */
export default function OnboardingEmptyState({
  documentsState,
  onOpenDocuments,
}: OnboardingEmptyStateProps) {
  const { documents, counts, loading, error, refresh } = documentsState

  if (loading) {
    return (
      <div className="onboarding-card" role="status" aria-live="polite">
        <div className="skeleton-line skeleton-title" aria-hidden="true" />
        <div className="skeleton-line" aria-hidden="true" />
        <p className="muted">{strings.documentsLoading}</p>
      </div>
    )
  }

  if (error && counts.total === 0) {
    return (
      <div className="onboarding-card onboarding-error" role="alert">
        <p className="error">{error}</p>
        <button type="button" className="button primary" onClick={() => void refresh()}>
          {strings.retry}
        </button>
      </div>
    )
  }

  if (counts.total === 0) {
    return (
      <section className="onboarding-card" aria-label={strings.onboardingTitle}>
        <h2 className="onboarding-title">{strings.onboardingTitle}</h2>
        <ol className="onboarding-steps">
          <li>
            <span className="step-num" aria-hidden="true">
              1
            </span>
            <span>{strings.onboardingStep1}</span>
          </li>
          <li>
            <span className="step-num" aria-hidden="true">
              2
            </span>
            <span>{strings.onboardingStep2}</span>
          </li>
          <li>
            <span className="step-num" aria-hidden="true">
              3
            </span>
            <span>{strings.onboardingStep3}</span>
          </li>
        </ol>

        <div className="onboarding-privacy">
          <span className="status-dot privacy-dot" aria-hidden="true" />
          <p>{strings.onboardingPrivacy}</p>
        </div>

        <div className="onboarding-actions">
          <button type="button" className="button primary" onClick={onOpenDocuments}>
            {strings.onboardingAddFirst}
          </button>
        </div>
      </section>
    )
  }

  if (counts.ready === 0 && counts.processing > 0) {
    const processingDocs = documents.filter((d) => d.status === 'processing')
    return (
      <section className="onboarding-card" aria-live="polite">
        <h2 className="onboarding-title">{strings.onboardingProcessingTitle}</h2>
        <p className="muted">{strings.onboardingProcessingDetail}</p>
        <ul className="onboarding-doc-list">
          {processingDocs.map((doc) => (
            <li key={doc.id}>
              <span className="mono">{doc.name}</span>
              <div className="onboarding-stage-meta">
                <span className="status-pill status-processing">{documentStageLabel(doc)}</span>
                <div className="stage-steps" aria-hidden="true">
                  {PROCESSING_STAGES.map((stage, idx) => {
                    const current = processingStageIndex(doc.stage)
                    const cls =
                      idx < current
                        ? 'stage-step is-done'
                        : idx === current
                          ? 'stage-step is-active'
                          : 'stage-step'
                    return <span key={stage} className={cls} />
                  })}
                </div>
              </div>
            </li>
          ))}
        </ul>
      </section>
    )
  }

  if (counts.ready === 0 && counts.failed > 0) {
    const failedDocs = documents.filter((d) => d.status === 'failed')
    return (
      <section className="onboarding-card onboarding-failed">
        <h2 className="onboarding-title">{strings.onboardingFailedTitle}</h2>
        <p className="muted">{strings.onboardingFailedDetail}</p>
        <ul className="onboarding-doc-list">
          {failedDocs.map((doc) => (
            <li key={doc.id} className="onboarding-failed-item">
              <div className="onboarding-failed-head">
                <span className="mono">{doc.name}</span>
                <span className="status-pill status-failed">{documentStageLabel(doc)}</span>
              </div>
              {doc.error && <p className="error small onboarding-failed-error">{doc.error}</p>}
            </li>
          ))}
        </ul>
        <div className="onboarding-actions">
          <button type="button" className="button primary" onClick={onOpenDocuments}>
            {strings.onboardingGoToDocuments}
          </button>
        </div>
      </section>
    )
  }

  return null
}
