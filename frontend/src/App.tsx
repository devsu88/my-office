import { useCallback, useEffect, useRef, useState } from 'react'
import { api, type SystemStatus } from './api'
import ChatView from './ChatView'
import DocumentsView from './DocumentsView'
import LocalStatusBadge from './LocalStatusBadge'
import { deriveLocalStatus, type HealthState } from './localStatus'
import { strings } from './strings.it'
import { useCollections } from './useCollections'
import { useDocuments } from './useDocuments'

type Tab = 'chat' | 'documents'
const HEALTH_POLL_MS = 10_000

export default function App() {
  const [tab, setTab] = useState<Tab>('chat')
  const [health, setHealth] = useState<HealthState>(null)
  const [systemStatus, setSystemStatus] = useState<SystemStatus | null>(null)
  const [streaming, setStreaming] = useState(false)
  const healthSeqRef = useRef(0)
  const statusSeqRef = useRef(0)
  const documentsState = useDocuments()
  const collectionsState = useCollections(documentsState.refresh)

  const refreshStatus = useCallback(() => {
    const seq = ++statusSeqRef.current
    void api
      .status()
      .then((s) => {
        if (seq === statusSeqRef.current && s && typeof s.version === 'string' && s.documents) {
          setSystemStatus(s)
        }
      })
      .catch(() => {
        // Degraded/unreachable state is already reported by health polling.
      })
  }, [])

  useEffect(() => {
    let active = true
    const check = () => {
      const hSeq = ++healthSeqRef.current
      const sSeq = ++statusSeqRef.current
      void api
        .health()
        .then((h) => active && hSeq === healthSeqRef.current && setHealth(h))
        .catch(() => {
          if (!active || hSeq !== healthSeqRef.current) return
          setHealth('unreachable')
          setSystemStatus(null)
        })
      void api
        .status()
        .then((s) => {
          if (
            active &&
            sSeq === statusSeqRef.current &&
            s &&
            typeof s.version === 'string' &&
            s.documents
          ) {
            setSystemStatus(s)
          }
        })
        .catch(() => {
          if (active && sSeq === statusSeqRef.current) setSystemStatus(null)
        })
    }
    check()
    const timer = setInterval(check, HEALTH_POLL_MS)
    return () => {
      active = false
      clearInterval(timer)
    }
  }, [])

  // Refresh extended status whenever document counts change (e.g. indexing completes).
  useEffect(() => {
    if (health && health !== 'unreachable') refreshStatus()
  }, [
    health,
    documentsState.counts.ready,
    documentsState.counts.processing,
    documentsState.counts.failed,
    refreshStatus,
  ])

  const { degradedBanner } = deriveLocalStatus(health, documentsState.counts, documentsState.error)

  return (
    <div className="app">
      <header className="app-header">
        <div className="app-header-inner">
          <div className="brand">
            <span className="brand-mark" aria-hidden="true">
              <svg width="20" height="20" viewBox="0 0 20 20" fill="none">
                <rect x="2" y="2" width="16" height="16" rx="4" fill="currentColor" />
                <path
                  d="M6 7h8M6 10h8M6 13h5"
                  stroke="var(--on-primary)"
                  strokeWidth="1.6"
                  strokeLinecap="round"
                />
              </svg>
            </span>
            <div className="brand-text">
              <h1>{strings.appTitle}</h1>
              <p className="tagline">{strings.tagline}</p>
            </div>
          </div>

          <nav className="app-nav" aria-label={strings.appTitle}>
            {(['chat', 'documents'] as const).map((t) => (
              <button
                key={t}
                type="button"
                className="tab"
                aria-current={tab === t ? 'page' : undefined}
                onClick={() => setTab(t)}
              >
                {t === 'chat' ? strings.tabChat : strings.tabDocuments}
              </button>
            ))}
          </nav>

          <LocalStatusBadge
            health={health}
            counts={documentsState.counts}
            documentsError={documentsState.error}
            systemStatus={systemStatus}
          />
        </div>
      </header>

      {degradedBanner && (
        <div className="banner" role="alert">
          <div className="banner-inner">
            <p>{degradedBanner}</p>
          </div>
        </div>
      )}

      <main className="app-main">
        {/* Both views stay mounted so switching tabs keeps the open conversation, the draft
            question and any answer still streaming. */}
        <div hidden={tab !== 'chat'}>
          <ChatView
            documentsState={documentsState}
            collectionsState={collectionsState}
            health={health}
            onOpenDocuments={() => setTab('documents')}
            onStreamingChange={setStreaming}
          />
        </div>
        <div hidden={tab !== 'documents'}>
          <DocumentsView
            documentsState={documentsState}
            collectionsState={collectionsState}
            streaming={streaming}
          />
        </div>
      </main>
    </div>
  )
}
