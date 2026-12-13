import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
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
import ConfirmDialog from './ConfirmDialog'
import ConversationDrawer from './ConversationDrawer'
import type { HealthState } from './localStatus'
import { strings } from './strings.it'
import SuggestedQuestions from './SuggestedQuestions'
import type { DocumentsState } from './useDocuments'

const MAX_QUESTION_LENGTH = 2000
const MAX_VISIBLE_DOC_CHIPS = 4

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
function findSource(
  messages: Message[],
  picked: SourceKey | null,
): (SourceKey & { citation: Citation }) | null {
  if (picked) {
    const citation = messages
      .find((m) => m.id === picked.messageId)
      ?.citations.find((c) => c.n === picked.n)
    if (citation) return { ...picked, citation }
  }
  for (const m of [...messages].reverse()) {
    const first = m.citations[0]
    if (first) return { messageId: m.id, n: first.n, citation: first }
  }
  return null
}

export default function ChatView({ documentsState, health, onOpenDocuments }: ChatViewProps) {
  const [conversations, setConversations] = useState<ConversationSummary[]>([])
  const [activeId, setActiveId] = useState<number | null>(null)
  const [messages, setMessages] = useState<Message[]>([])
  const [pending, setPending] = useState<Pending | null>(null)
  const [question, setQuestion] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [failedQuestion, setFailedQuestion] = useState<string | null>(null)
  const [picked, setPicked] = useState<SourceKey | null>(null)
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [pendingDelete, setPendingDelete] = useState<ConversationSummary | null>(null)
  const [composerHeight, setComposerHeight] = useState(176)

  const drawerId = useId()
  const composerHintId = useId()
  const composerStatusId = useId()
  const threadEnd = useRef<HTMLDivElement>(null)
  const sourcePanel = useRef<HTMLElement>(null)
  const composerDockRef = useRef<HTMLDivElement>(null)
  const conversationsTriggerRef = useRef<HTMLButtonElement>(null)
  // Bumped by every selection, so a conversation that loads late can't override a newer choice.
  const selection = useRef(0)

  const showError = (e: unknown) =>
    setError(e instanceof ApiError ? e.message : strings.genericError)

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

  useEffect(() => {
    if (picked) sourcePanel.current?.scrollIntoView({ block: 'nearest' })
  }, [picked])

  // Keep bottom padding in sync with the sticky composer so the last source card is never covered.
  useEffect(() => {
    const node = composerDockRef.current
    if (!node || typeof ResizeObserver === 'undefined') return
    const update = () => {
      const h = Math.ceil(node.getBoundingClientRect().height)
      if (h > 0) setComposerHeight(h)
    }
    update()
    const observer = new ResizeObserver(update)
    observer.observe(node)
    return () => observer.disconnect()
  }, [])

  async function open(id: number) {
    if (pending) return
    const current = ++selection.current
    setError(null)
    setFailedQuestion(null)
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
    setFailedQuestion(null)
  }

  async function confirmDeleteConversation() {
    if (!pendingDelete || pending) return
    const target = pendingDelete
    setPendingDelete(null)
    try {
      await api.deleteConversation(target.id)
      if (target.id === activeId) startNew()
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

  const assistantDown =
    health === 'unreachable' ||
    (health !== null && health !== undefined && (!health.chat || !health.embeddings))

  async function submitQuestion(rawText: string) {
    const text = rawText.trim()
    if (!text || pending || assistantDown) return
    setError(null)
    setFailedQuestion(null)
    // A conversation still loading from an earlier click must not take over this question's thread.
    selection.current++
    // Pending from the start, so the drawer stays locked while a new conversation is created.
    setQuestion((current) => (current.trim() === text ? '' : current))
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
        setFailedQuestion(text)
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
          setMessages((m) => [
            ...m,
            { id: -answer.id, role: 'user', content: text, citations: [] },
            answer,
          ])
          setPicked(null)
          setPending(null)
          void refreshList() // the title is saved with the answer: no need to wait for highlights
        },
        onHighlights: markSupportingSentences,
        onError: (message) => {
          setError(message)
          setFailedQuestion(text)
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

  function ask(event?: FormEvent) {
    event?.preventDefault()
    void submitQuestion(question)
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault()
      ask()
    }
  }

  const readyDocs = useMemo(
    () => (documentsState?.documents ?? []).filter((d) => d.status === 'ready'),
    [documentsState],
  )
  const visibleChips = readyDocs.slice(0, MAX_VISIBLE_DOC_CHIPS)
  const extraDocs = Math.max(0, readyDocs.length - visibleChips.length)
  const notReadyCount = documentsState
    ? documentsState.counts.processing + documentsState.counts.failed
    : 0

  const source = findSource(messages, picked)
  const composerNotice = assistantDown
    ? strings.assistantUnavailableComposer
    : pending
      ? strings.streamingComposerHint
      : null
  const describedBy = [composerHintId, composerNotice ? composerStatusId : null]
    .filter(Boolean)
    .join(' ')

  return (
    <div
      className="chat-layout"
      style={{ '--composer-height': `${composerHeight}px` } as CSSProperties}
    >
      <ConversationDrawer
        id={drawerId}
        open={drawerOpen}
        conversations={conversations}
        activeId={activeId}
        streaming={!!pending}
        onClose={() => setDrawerOpen(false)}
        onSelect={(id) => void open(id)}
        onNew={startNew}
        onRequestDelete={setPendingDelete}
        returnFocusTo={conversationsTriggerRef}
        suspendEscape={pendingDelete !== null}
      />

      <ConfirmDialog
        open={pendingDelete !== null}
        title={strings.deleteConversationTitle}
        description={strings.confirmDeleteConversation}
        confirmLabel={strings.delete}
        onConfirm={() => void confirmDeleteConversation()}
        onCancel={() => setPendingDelete(null)}
      />

      <div className="chat-column">
        <div className="scope-bar">
          <div className="scope-bar-top">
            <div className="scope-info">
              <span className="scope-label">
                {documentsState
                  ? strings.scopeAllDocuments(documentsState.counts.ready)
                  : strings.tabChat}
              </span>
            </div>

            <div className="scope-actions">
              <button
                ref={conversationsTriggerRef}
                type="button"
                className="button secondary-control"
                aria-expanded={drawerOpen}
                aria-controls={drawerId}
                onClick={() => setDrawerOpen((was) => !was)}
              >
                <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                  <path
                    d="M2.5 4h11M2.5 8h11M2.5 12h7"
                    stroke="currentColor"
                    strokeWidth="1.6"
                    strokeLinecap="round"
                  />
                </svg>
                <span>{strings.conversationsButton}</span>
                {conversations.length > 0 && (
                  <span className="count-pill" aria-hidden="true">
                    {conversations.length}
                  </span>
                )}
              </button>
            </div>
          </div>

          {visibleChips.length > 0 && (
            <div className="scope-chips" aria-label={strings.documentsCaption}>
              {visibleChips.map((doc) => (
                <span key={doc.id} className="doc-chip" title={doc.name}>
                  {doc.name}
                </span>
              ))}
              {extraDocs > 0 && (
                <button
                  type="button"
                  className="doc-chip doc-chip-more"
                  onClick={() => onOpenDocuments?.()}
                >
                  {strings.moreDocuments(extraDocs)}
                </button>
              )}
            </div>
          )}

          {notReadyCount > 0 && (
            <p className="scope-note" role="status">
              {strings.notReadyDocumentsNote(notReadyCount)}
            </p>
          )}
        </div>

        <section className="thread" aria-label={strings.tabChat}>
          <div className="messages">
            {messages.length === 0 && !pending && (
              <div className="empty-chat">
                <h2 className="empty-chat-title">{strings.emptyChatTitle}</h2>
                <p className="muted">{strings.emptyThread}</p>
                {documentsState && !documentsState.loading && documentsState.counts.ready > 0 && (
                  <SuggestedQuestions
                    questions={strings.suggestedQuestions}
                    disabled={!!pending || assistantDown}
                    onSelect={(q) => void submitQuestion(q)}
                  />
                )}
              </div>
            )}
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
                <div className="message assistant" aria-busy="true">
                  <div className="author visually-hidden">{strings.assistant}</div>
                  <p className="streaming-status" aria-live="polite">
                    <span className="streaming-dot" aria-hidden="true" />
                    <span>
                      {pending.streamed ? strings.streamingAnswering : strings.thinking}
                    </span>
                  </p>
                  {pending.streamed && <p className="content">{pending.streamed}</p>}
                </div>
              </>
            )}
            <div ref={threadEnd} />
          </div>

          {error && (
            <div className="thread-error" role="alert">
              <p className="error">{error}</p>
              {failedQuestion && (
                <button
                  type="button"
                  className="button"
                  onClick={() => void submitQuestion(failedQuestion)}
                  disabled={!!pending || assistantDown}
                >
                  {strings.retry}
                </button>
              )}
            </div>
          )}

          <div className="composer-dock" ref={composerDockRef}>
            {composerNotice && (
              <p id={composerStatusId} className="composer-notice" role="status">
                {composerNotice}
              </p>
            )}
            <form className="ask" onSubmit={ask}>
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
                maxLength={MAX_QUESTION_LENGTH}
                aria-describedby={describedBy}
              />
              <button
                type="submit"
                className="button primary"
                disabled={!question.trim() || !!pending || assistantDown}
                aria-describedby={composerNotice ? composerStatusId : undefined}
              >
                {strings.send}
              </button>
            </form>
            <div className="composer-meta">
              <p id={composerHintId} className="composer-hint">
                {strings.composerHint}
              </p>
              <span className="composer-counter">
                {strings.composerLimit(question.length, MAX_QUESTION_LENGTH)}
              </span>
            </div>
          </div>
        </section>

        {/* Replaced by SourceDrawer + inline SourceCards in ticket A4 */}
        <SourcePanel ref={sourcePanel} source={source?.citation ?? null} />
      </div>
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
      <div className="author visually-hidden">
        {message.role === 'user' ? strings.you : strings.assistant}
      </div>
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
