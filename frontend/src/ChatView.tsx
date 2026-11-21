import { useCallback, useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react'
import {
  api,
  ApiError,
  streamAnswer,
  type Citation,
  type ConversationSummary,
  type Message,
} from './api'
import { strings } from './strings.it'

interface Pending {
  question: string
  streamed: string
}

export default function ChatView() {
  const [conversations, setConversations] = useState<ConversationSummary[]>([])
  const [activeId, setActiveId] = useState<number | null>(null)
  const [messages, setMessages] = useState<Message[]>([])
  const [pending, setPending] = useState<Pending | null>(null)
  const [question, setQuestion] = useState('')
  const [error, setError] = useState<string | null>(null)
  const threadEnd = useRef<HTMLDivElement>(null)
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

  async function open(id: number) {
    if (pending) return
    const current = ++selection.current
    setError(null)
    try {
      const conversation = await api.getConversation(id)
      if (current !== selection.current) return
      setActiveId(id)
      setMessages(conversation.messages)
    } catch (e) {
      if (current === selection.current) showError(e)
    }
  }

  function startNew() {
    if (pending) return
    selection.current++
    setActiveId(null)
    setMessages([])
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
          setPending(null)
        },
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
            <MessageBubble key={m.id} message={m} />
          ))}
          {pending && (
            <>
              <MessageBubble message={{ id: 0, role: 'user', content: pending.question, citations: [] }} />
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
    </div>
  )
}

function MessageBubble({ message }: { message: Message }) {
  return (
    <div className={`message ${message.role}`}>
      <div className="author">{message.role === 'user' ? strings.you : strings.assistant}</div>
      <p className="content">{message.content}</p>
      {message.citations.length > 0 && (
        <div className="citations">
          <span className="visually-hidden">{strings.sources}:</span>
          {message.citations.map((c) => (
            <CitationChip key={c.n} citation={c} />
          ))}
        </div>
      )}
    </div>
  )
}

/** FR-14: opens the original file at the cited page; FR-8: deleted documents keep their label. */
function CitationChip({ citation: c }: { citation: Citation }) {
  const label = `[${c.n}] ${c.document_name}, ${strings.page(c.page)}`
  if (!c.document_exists) {
    return (
      <span className="chip deleted" title={c.excerpt}>
        <s>{label}</s> — {strings.documentDeleted}
      </span>
    )
  }
  return (
    <a
      className="chip"
      href={api.documentFileUrl(c.document_id, c.page)}
      target="_blank"
      rel="noreferrer"
      title={c.excerpt}
    >
      {label}
    </a>
  )
}
