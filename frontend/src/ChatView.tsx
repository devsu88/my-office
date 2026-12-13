import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  type Ref,
} from 'react'
import {
  api,
  ApiError,
  streamAnswer,
  type Citation,
  type ConversationSummary,
  type Highlights,
  type Message,
  type Span,
} from './api'
import type { HealthState } from './localStatus'
import { strings } from './strings.it'
import type { DocumentsState } from './useDocuments'

export interface ChatViewProps {
  documentsState?: DocumentsState
  health?: HealthState
  onOpenDocuments?: () => void
}

interface Pending {
  question: string
  streamed: string
}

/** A citation of one answer: `n` alone is not unique across the thread. */
interface SourceKey {
  messageId: number
  n: number
}

/** The picked source if it is still in the thread, else the first source of the latest answer. */
function findSource(messages: Message[], picked: SourceKey | null): (SourceKey & { citation: Citation }) | null {
  if (picked) {
    const citation = messages.find((m) => m.id === picked.messageId)?.citations.find((c) => c.n === picked.n)
    if (citation) return { ...picked, citation }
  }
  for (const m of [...messages].reverse()) {
    const first = m.citations[0]
    if (first) return { messageId: m.id, n: first.n, citation: first }
  }
  return null
}

export default function ChatView(_props: ChatViewProps) {
  const [conversations, setConversations] = useState<ConversationSummary[]>([])
  const [activeId, setActiveId] = useState<number | null>(null)
  const [messages, setMessages] = useState<Message[]>([])
  const [pending, setPending] = useState<Pending | null>(null)
  const [question, setQuestion] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [picked, setPicked] = useState<SourceKey | null>(null)
  const threadEnd = useRef<HTMLDivElement>(null)
  const sourcePanel = useRef<HTMLElement>(null)
  // Bumped by every selection, so a conversation that loads late can't override a newer choice.
  const selection = useRef(0)

  const showError = (e: unknown) => setError(e instanceof ApiError ? e.message : strings.genericError)

  const refreshList = useCallback(async (): Promise<ConversationSummary[] | null> => {
    try {
      const list = await api.listConversations()
      setConversations(list)
      return list
    } catch (e) {
      showError(e)
      return null
    }
  }, [])

  useEffect(() => {
    let active = true
    api
      .listConversations()
      .then((list) => active && setConversations(list))
      .catch((e) => active && showError(e))
    return () => {
      active = false
    }
  }, [])

  useEffect(() => {
    threadEnd.current?.scrollIntoView({ block: 'end' })
  }, [messages, pending])

  // On a narrow screen the panel sits under the thread: bring a newly picked source into view.
  useEffect(() => {
    if (picked) sourcePanel.current?.scrollIntoView({ block: 'nearest' })
  }, [picked])

  async function open(id: number) {
    if (pending) return
    const current = ++selection.current
    setError(null)
    try {
      const conversation = await api.getConversation(id)
      if (current !== selection.current) return
      setActiveId(id)
      setMessages(conversation.messages)
      setPicked(null)
    } catch (e) {
      if (current === selection.current) showError(e)
    }
  }

  function startNew() {
    if (pending) return
    selection.current++
    setActiveId(null)
    setMessages([])
    setPicked(null)
    setError(null)
  }

  async function remove(conversation: ConversationSummary) {
    if (!window.confirm(strings.confirmDeleteConversation)) return
    try {
      await api.deleteConversation(conversation.id)
      if (conversation.id === activeId) startNew()
    } catch (e) {
      showError(e)
    }
    await refreshList()
  }

  /** FR-22: the server found the supporting sentences after the answer; add them to its message. */
  function markSupportingSentences({ message_id, spans }: Highlights) {
    const withSpans = (c: Citation): Citation => ({ ...c, spans: spans[String(c.n)] ?? c.spans })
    setMessages((all) =>
      all.map((m) => (m.id === message_id ? { ...m, citations: m.citations.map(withSpans) } : m)),
    )
  }

  async function ask(event?: FormEvent) {
    event?.preventDefault()
    const text = question.trim()
    if (!text || pending) return
    setError(null)
    // A conversation still loading from an earlier click must not take over this question's thread.
    selection.current++
    // Pending from the start, so the sidebar stays locked while a new conversation is created.
    setQuestion('')
    setPending({ question: text, streamed: '' })
    // Put the question back for a retry, unless the user has typed a new one meanwhile.
    const restoreQuestion = () => setQuestion((current) => (current.trim() ? current : text))
    let id = activeId
    if (id === null) {
      try {
        id = (await api.createConversation()).id
        setActiveId(id)
      } catch (e) {
        showError(e)
        restoreQuestion()
        setPending(null)
        return
      }
    }
    const asked = selection.current
    try {
      await streamAnswer(id, text, {
        onToken: (token) => setPending((p) => p && { ...p, streamed: p.streamed + token }),
        onFinal: (answer) => {
          // The final text replaces the streamed one (invalid markers removed, or no-answer reply).
          setMessages((m) => [...m, { id: -answer.id, role: 'user', content: text, citations: [] }, answer])
          setPicked(null) // the panel follows the new answer
          setPending(null)
          void refreshList() // the title is saved with the answer: no need to wait for the highlights
        },
        onHighlights: markSupportingSentences,
        onError: (message) => {
          setError(message)
          restoreQuestion() // the turn was not saved: let the user retry
          setPending(null)
        },
      })
    } catch (e) {
      // A bug in a handler: network and server failures arrive through onError instead.
      console.error(e)
      showError(e)
      setPending(null)
    }
    const list = await refreshList()
    if (list && selection.current === asked && !list.some((c) => c.id === id)) {
      // Deleted meanwhile (e.g. from another tab), and the user has not opened another one since:
      // the next question starts a new conversation.
      selection.current++
      setActiveId(null)
      setMessages([])
    }
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault()
      void ask()
    }
  }

  const source = findSource(messages, picked)

  return (
    <div className="chat">
      <aside className="sidebar" aria-label={strings.conversationsLabel}>
        <button type="button" className="button primary" onClick={startNew} disabled={!!pending}>
          {strings.newConversation}
        </button>
        <ul className="conversation-list">
          {conversations.map((c) => {
            const title = c.title ?? strings.untitled
            return (
              <li key={c.id} className={c.id === activeId ? 'active' : undefined}>
                <button
                  type="button"
                  className="conversation-title"
                  aria-current={c.id === activeId ? 'true' : undefined}
                  onClick={() => void open(c.id)}
                  disabled={!!pending}
                >
                  {title}
                </button>
                <button
                  type="button"
                  className="icon-button"
                  aria-label={strings.deleteConversation(title)}
                  title={strings.delete}
                  onClick={() => void remove(c)}
                  disabled={!!pending}
                >
                  ×
                </button>
              </li>
            )
          })}
        </ul>
      </aside>

      <section className="thread" aria-label={strings.tabChat}>
        <div className="messages">
          {messages.length === 0 && !pending && <p className="muted">{strings.emptyThread}</p>}
          {messages.map((m) => (
            <MessageBubble key={m.id} message={m} selected={source} onSelect={setPicked} />
          ))}
          {pending && (
            <>
              <MessageBubble
                message={{ id: 0, role: 'user', content: pending.question, citations: [] }}
                selected={source}
                onSelect={setPicked}
              />
              <div className="message assistant" aria-live="polite" aria-busy="true">
                <div className="author">{strings.assistant}</div>
                <p className="content">{pending.streamed || strings.thinking}</p>
              </div>
            </>
          )}
          <div ref={threadEnd} />
        </div>

        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        <form className="ask" onSubmit={(e) => void ask(e)}>
          <label htmlFor="question" className="visually-hidden">
            {strings.questionLabel}
          </label>
          <textarea
            id="question"
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
            onKeyDown={onKeyDown}
            placeholder={strings.questionPlaceholder}
            rows={2}
            maxLength={2000}
          />
          <button type="submit" className="button primary" disabled={!question.trim() || !!pending}>
            {strings.send}
          </button>
        </form>
      </section>

      <SourcePanel ref={sourcePanel} source={source?.citation ?? null} />
    </div>
  )
}

/** The cited passage, with the supporting sentences marked when the server picked any. */
function Excerpt({ text, spans }: { text: string; spans: Span[] }) {
  const marked: Span[] = []
  let from = 0
  for (const [start, end] of [...spans].sort((a, b) => a[0] - b[0])) {
    const s = Math.max(start, from)
    const e = Math.min(end, text.length)
    if (s < e) marked.push([s, e])
    from = Math.max(from, e)
  }
  if (marked.length === 0) return <blockquote className="source-excerpt">{text}</blockquote>
  const parts: ReactNode[] = []
  let at = 0
  marked.forEach(([s, e]) => {
    if (s > at) parts.push(text.slice(at, s))
    parts.push(<mark key={s}>{text.slice(s, e)}</mark>)
    at = e
  })
  if (at < text.length) parts.push(text.slice(at))
  return <blockquote className="source-excerpt has-marks">{parts}</blockquote>
}

function SourcePanel({ source: c, ref }: { source: Citation | null; ref: Ref<HTMLElement> }) {
  const headingId = useId()
  return (
    <aside className="source" aria-labelledby={headingId} ref={ref}>
      <h2 className="source-heading" id={headingId}>
        {strings.sourcePanel}
      </h2>
      {c ? (
        <div className="source-card">
          {/* Only the file and page are announced when the source changes; the highlights that
              follow change the passage and would otherwise be read out a second time. */}
          <div aria-live="polite" className="source-where">
            <div className="source-file">{c.document_name}</div>
            <div className="source-page">{strings.page(c.page)}</div>
          </div>
          <div className="source-label">{strings.citedSource}</div>
          <Excerpt text={c.excerpt} spans={c.spans ?? []} />
          {c.document_exists ? (
            <a href={api.documentFileUrl(c.document_id, c.page)} target="_blank" rel="noreferrer">
              {strings.openFileAtPage(c.page)}
            </a>
          ) : (
            <span className="muted">{strings.documentDeleted}</span>
          )}
        </div>
      ) : (
        <p className="muted">{strings.sourcePanelEmpty}</p>
      )}
    </aside>
  )
}

interface BubbleProps {
  message: Message
  selected: SourceKey | null
  onSelect: (key: SourceKey) => void
}

function MessageBubble({ message, selected, onSelect }: BubbleProps) {
  return (
    <div className={`message ${message.role}`}>
      <div className="author">{message.role === 'user' ? strings.you : strings.assistant}</div>
      <p className="content">{message.content}</p>
      {message.citations.length > 0 && (
        <div className="citations">
          <span className="visually-hidden">{strings.sources}:</span>
          {message.citations.map((c) => (
            <CitationChip
              key={c.n}
              citation={c}
              current={selected?.messageId === message.id && selected.n === c.n}
              onSelect={() => onSelect({ messageId: message.id, n: c.n })}
            />
          ))}
        </div>
      )}
    </div>
  )
}

interface ChipProps {
  citation: Citation
  current: boolean
  onSelect: () => void
}

/** FR-14: opens the original file at the cited page; FR-8: deleted documents keep their label.
 * A plain click shows the source in the side panel; a modified or middle click keeps the link. */
function CitationChip({ citation: c, current, onSelect }: ChipProps) {
  const label = `[${c.n}] ${c.document_name}, ${strings.page(c.page)}`
  if (!c.document_exists) {
    return (
      <span className="chip deleted" title={c.excerpt}>
        <s>{label}</s> — {strings.documentDeleted}
      </span>
    )
  }
  const onClick = (event: MouseEvent) => {
    if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return
    event.preventDefault()
    onSelect()
  }
  return (
    <a
      className="chip"
      aria-current={current ? 'true' : undefined}
      onClick={onClick}
      href={api.documentFileUrl(c.document_id, c.page)}
      target="_blank"
      rel="noreferrer"
      title={c.excerpt}
    >
      {label}
    </a>
  )
}
