import { useEffect, useState } from 'react'
import { api, type Health } from './api'
import ChatView from './ChatView'
import DocumentsView from './DocumentsView'
import { strings } from './strings.it'

type Tab = 'chat' | 'documents'
const HEALTH_POLL_MS = 10_000

export default function App() {
  const [tab, setTab] = useState<Tab>('chat')

  return (
    <div className="app">
      <header className="app-header">
        <div>
          <h1>{strings.appTitle}</h1>
          <p className="tagline">{strings.tagline}</p>
        </div>
        <nav aria-label={strings.appTitle}>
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
      </header>
      <HealthBanner />
      <main className="app-main">
        {/* Both views stay mounted so switching tabs keeps the open conversation, the draft
            question and any answer still streaming. */}
        <div hidden={tab !== 'chat'}>
          <ChatView />
        </div>
        <div hidden={tab !== 'documents'}>
          <DocumentsView />
        </div>
      </main>
    </div>
  )
}

/** FR-21: say clearly when the backend or a model is down instead of failing silently. */
function HealthBanner() {
  const [health, setHealth] = useState<Health | null | 'unreachable'>(null)

  useEffect(() => {
    let active = true
    const check = () =>
      api
        .health()
        .then((h) => active && setHealth(h))
        .catch(() => active && setHealth('unreachable'))
    check()
    const timer = setInterval(check, HEALTH_POLL_MS)
    return () => {
      active = false
      clearInterval(timer)
    }
  }, [])

  const problems =
    health === 'unreachable'
      ? [strings.backendDown]
      : [
          ...(health && !health.chat ? [strings.chatDown] : []),
          ...(health && !health.embeddings ? [strings.embeddingsDown] : []),
        ]
  if (problems.length === 0) return null
  return (
    <div className="banner" role="alert">
      {problems.map((p) => (
        <p key={p}>{p}</p>
      ))}
    </div>
  )
}
