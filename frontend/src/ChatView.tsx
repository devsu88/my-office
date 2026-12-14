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
  type ReactNode,
} from 'react'
import {
  api,
  ApiError,
  streamAnswer,
  type Citation,
  type ConversationSummary,
  type Highlights,
  type Message,
  type MessageKind,
} from './api'
import CollectionSelector from './CollectionSelector'
import { suggestedQuestionsForCollection } from './collectionSuggestions'
import ConfirmDialog from './ConfirmDialog'
import ConversationDrawer from './ConversationDrawer'
import type { HealthState } from './localStatus'
import OnboardingEmptyState from './OnboardingEmptyState'
import SourceCards from './SourceCards'
import SourceDrawer from './SourceDrawer'
import { strings } from './strings.it'
import SuggestedQuestions from './SuggestedQuestions'
import type { CollectionsState } from './useCollections'
import { countDocuments, type DocumentsState } from './useDocuments'

const MAX_QUESTION_LENGTH = 2000
const MAX_VISIBLE_DOC_CHIPS = 4
const INLINE_MARKER_RE = /\[(\d+)\]/g

export interface ChatViewProps {
  documentsState?: DocumentsState
  collectionsState?: CollectionsState
  health?: HealthState
  onOpenDocuments?: () => void
  onStreamingChange?: (streaming: boolean) => void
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

function findPickedSource(messages: Message[], picked: SourceKey | null): Citation | null {
  if (!picked) return null
  return (
    messages.find((m) => m.id === picked.messageId)?.citations.find((c) => c.n === picked.n) ?? null
  )
}

export default function ChatView({
  documentsState,
  collectionsState,
  health,
  onOpenDocuments,
  onStreamingChange,
}: ChatViewProps) {
  const [conversations, setConversations] = useState<ConversationSummary[]>([])
  const [activeId, setActiveId] = useState<number | null>(null)
  const [messages, setMessages] = useState<Message[]>([])
  const [pending, setPending] = useState<Pending | null>(null)
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [error, setError] = useState<string | null>(null)
  const [failedQuestion, setFailedQuestion] = useState<string | null>(null)
  const [picked, setPicked] = useState<SourceKey | null>(null)
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [pendingDelete, setPendingDelete] = useState<ConversationSummary | null>(null)
  const [stopping, setStopping] = useState(false)
  const [switchingConversation, setSwitchingConversation] = useState(false)
  const [composerHeight, setComposerHeight] = useState(176)
  const [scrolledUpDuringStream, setScrolledUpDuringStream] = useState(false)
  const [liveAnnouncement, setLiveAnnouncement] = useState('')

  const drawerId = useId()
  const composerHintId = useId()
  const composerStatusId = useId()
  const tabPanelId = useId()
  const tabIdPrefix = useId()
  const threadEnd = useRef<HTMLDivElement>(null)
  const threadErrorRef = useRef<HTMLDivElement>(null)
  const composerDockRef = useRef<HTMLDivElement>(null)
  const pinnedToBottomRef = useRef(true)
  const conversationsTriggerRef = useRef<HTMLButtonElement>(null)
  const drawerNewButtonRef = useRef<HTMLButtonElement>(null)
  const sourceTriggerRef = useRef<HTMLElement | null>(null)
  // Bumped by every selection, so a conversation that loads late can't override a newer choice.
  const selection = useRef(0)
  const scopeGenRef = useRef(0)
  const requestIdRef = useRef(0)
  const convListSeqRef = useRef(0)
  const activeIdRef = useRef<number | null>(activeId)
  const activeRequestRef = useRef<{
    controller: AbortController
    convId: number | null
    fallbackTimer: number | null
  } | null>(null)

  useEffect(() => {
    activeIdRef.current = activeId
  }, [activeId])

  useEffect(() => {
    onStreamingChange?.(pending !== null)
  }, [pending, onStreamingChange])

  const hasCollections =
    collectionsState !== undefined && collectionsState.collections.length > 0
  const collectionsLoading = collectionsState?.loading === true
  const collectionsUnavailable =
    collectionsState !== undefined &&
    (collectionsState.loading ||
      collectionsState.error !== null ||
      collectionsState.collections.length === 0)
  const collectionsError =
    collectionsState === undefined
      ? null
      : (collectionsState.error ??
        (!collectionsState.loading && collectionsState.collections.length === 0
          ? strings.collectionsLoadError
          : null))
  const activeCollectionId = hasCollections
    ? (collectionsState.activeId ?? collectionsState.defaultId)
    : undefined
  const activeCollection = useMemo(
    () =>
      hasCollections
        ? (collectionsState.collections.find((c) => c.id === activeCollectionId) ?? null)
        : null,
    [hasCollections, collectionsState, activeCollectionId],
  )

  const [prevCollectionForSwitch, setPrevCollectionForSwitch] = useState(activeCollectionId)
  if (prevCollectionForSwitch !== activeCollectionId) {
    setPrevCollectionForSwitch(activeCollectionId)
    if (switchingConversation) {
      setSwitchingConversation(false)
    }
  }

  const draftScopeKey = (collectionId: number | undefined, convId: number | null) =>
    `${collectionId ?? 'none'}:${convId ?? 'new'}`
  const currentDraftKey = draftScopeKey(activeCollectionId, activeId)
  const question = drafts[currentDraftKey] ?? ''

  function setDraftForKey(key: string, updater: string | ((current: string) => string)) {
    setDrafts((prev) => {
      const current = prev[key] ?? ''
      const nextValue = typeof updater === 'function' ? updater(current) : updater
      if (nextValue === current) return prev
      if (nextValue === '') {
        if (!(key in prev)) return prev
        const next = { ...prev }
        delete next[key]
        return next
      }
      return { ...prev, [key]: nextValue }
    })
  }

  const showError = (e: unknown) =>
    setError(e instanceof ApiError ? e.message : strings.genericError)

  const refreshList = useCallback(
    async (expectedScopeGen = scopeGenRef.current): Promise<ConversationSummary[] | null> => {
      const seq = ++convListSeqRef.current
      try {
        const list = await api.listConversations(activeCollectionId)
        if (scopeGenRef.current !== expectedScopeGen || convListSeqRef.current !== seq) {
          return null
        }
        setConversations(list)
        return list
      } catch (e) {
        if (scopeGenRef.current === expectedScopeGen && convListSeqRef.current === seq) {
          showError(e)
        }
        return null
      }
    },
    [activeCollectionId],
  )

  const [trackedCollectionId, setTrackedCollectionId] = useState(activeCollectionId)
  if (trackedCollectionId !== activeCollectionId) {
    setTrackedCollectionId(activeCollectionId)
    // Only reset thread/drawer when switching from a loaded collection to another one,
    // never on initial collections hydration (undefined -> defaultId).
    if (trackedCollectionId !== undefined) {
      setActiveId(null)
      setMessages([])
      setPending(null)
      setStopping(false)
      setPicked(null)
      setError(null)
      setFailedQuestion(null)
      setDrawerOpen(false)
    }
  }

  const loadedCollectionRef = useRef<number | undefined>(activeCollectionId)

  useEffect(() => {
    if (collectionsLoading) return
    let active = true
    if (
      loadedCollectionRef.current !== undefined &&
      loadedCollectionRef.current !== activeCollectionId
    ) {
      selection.current++
      scopeGenRef.current++
      const req = activeRequestRef.current
      if (req) {
        if (req.fallbackTimer !== null) window.clearTimeout(req.fallbackTimer)
        req.controller.abort()
        activeRequestRef.current = null
      }
    }
    loadedCollectionRef.current = activeCollectionId
    const myScopeGen = scopeGenRef.current
    const seq = ++convListSeqRef.current
    api
      .listConversations(activeCollectionId)
      .then(
        (list) =>
          active &&
          scopeGenRef.current === myScopeGen &&
          convListSeqRef.current === seq &&
          setConversations(list),
      )
      .catch(
        (e) =>
          active &&
          scopeGenRef.current === myScopeGen &&
          convListSeqRef.current === seq &&
          showError(e),
      )
    return () => {
      active = false
    }
  }, [activeCollectionId, collectionsLoading])

  useEffect(() => {
    const onScroll = () => {
      const end = threadEnd.current
      const composer = composerDockRef.current
      if (!end || !composer) return
      const composerRect = composer.getBoundingClientRect()
      if (composerRect.height === 0) return
      const distanceFromBottom = end.getBoundingClientRect().bottom - composerRect.top
      const pinned = distanceFromBottom <= 48
      pinnedToBottomRef.current = pinned
      setScrolledUpDuringStream(!pinned)
    }
    window.addEventListener('scroll', onScroll, { passive: true })
    return () => window.removeEventListener('scroll', onScroll)
  }, [])

  function scrollThreadToBottom() {
    const end = threadEnd.current
    const composer = composerDockRef.current
    if (!end || !composer) return
    const composerRect = composer.getBoundingClientRect()
    if (composerRect.height === 0) return // hidden tab or jsdom without layout
    const overflow = Math.ceil(end.getBoundingClientRect().bottom + 8 - composerRect.top)
    if (overflow > 0) {
      window.scrollBy({ top: overflow })
    }
  }

  useEffect(() => {
    if (messages.length === 0 && !pending) return
    if (pending && !pinnedToBottomRef.current) return
    scrollThreadToBottom()
  }, [activeId, messages.length, pending])

  useEffect(() => {
    if (!error) return
    const errNode = threadErrorRef.current
    const composer = composerDockRef.current
    if (!errNode || !composer) return
    const composerRect = composer.getBoundingClientRect()
    if (composerRect.height === 0) return
    const overflow = Math.ceil(errNode.getBoundingClientRect().bottom + 8 - composerRect.top)
    if (overflow > 0) {
      window.scrollBy({ top: overflow })
    }
  }, [error])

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

  useEffect(() => {
    return () => {
      const req = activeRequestRef.current
      if (!req) return
      if (req.fallbackTimer !== null) window.clearTimeout(req.fallbackTimer)
      req.controller.abort()
    }
  }, [])

  function openSource(key: SourceKey, trigger: HTMLElement) {
    sourceTriggerRef.current = trigger
    setPicked(key)
  }

  async function open(id: number) {
    if (pending) return
    const current = ++selection.current
    const hadActive = activeId !== null || messages.length > 0
    if (hadActive) setSwitchingConversation(true)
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
    } finally {
      if (current === selection.current) setSwitchingConversation(false)
    }
  }

  function startNew() {
    if (pending) return
    selection.current++
    setSwitchingConversation(false)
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
      const deletedKey = draftScopeKey(activeCollectionId, target.id)
      setDrafts((prev) => {
        if (!(deletedKey in prev)) return prev
        const next = { ...prev }
        delete next[deletedKey]
        return next
      })
      if (target.id === activeId) startNew()
      drawerNewButtonRef.current?.focus()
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

  const scopedDocumentsState = useMemo<DocumentsState | undefined>(() => {
    if (!documentsState) return undefined
    if (activeCollectionId === undefined || !collectionsState) return documentsState
    const docs = documentsState.documents.filter(
      (d) => (d.collection_id ?? collectionsState.defaultId) === activeCollectionId,
    )
    return {
      ...documentsState,
      documents: docs,
      counts: countDocuments(docs),
    }
  }, [documentsState, collectionsState, activeCollectionId])

  const readyCountByCollection = useMemo(() => {
    const map = new Map<number, number>()
    if (!documentsState || !collectionsState) return map
    for (const c of collectionsState.collections) map.set(c.id, 0)
    for (const doc of documentsState.documents) {
      if (doc.status !== 'ready') continue
      const colId = doc.collection_id ?? collectionsState.defaultId
      map.set(colId, (map.get(colId) ?? 0) + 1)
    }
    return map
  }, [documentsState, collectionsState])

  const assistantDown =
    health === 'unreachable' ||
    (health !== null && health !== undefined && (!health.chat || !health.embeddings))

  const noReadyDocuments =
    scopedDocumentsState !== undefined &&
    !scopedDocumentsState.loading &&
    scopedDocumentsState.counts.ready === 0 &&
    messages.length === 0 &&
    activeId === null
  const docsBlockingReason =
    scopedDocumentsState !== undefined &&
    !scopedDocumentsState.loading &&
    scopedDocumentsState.counts.ready === 0
      ? scopedDocumentsState.counts.processing > 0
        ? strings.composerProcessingReason
        : scopedDocumentsState.counts.failed > 0
          ? strings.composerFailedReason
          : scopedDocumentsState.error
            ? null
            : strings.composerNoDocumentsReason
      : null
  const composerBlockedByDocs = docsBlockingReason !== null && activeId === null && messages.length === 0

  function stopGeneration() {
    const req = activeRequestRef.current
    if (!req || stopping) return
    setStopping(true)
    if (req.convId === null) {
      req.controller.abort()
      return
    }
    req.fallbackTimer = window.setTimeout(() => {
      req.controller.abort()
    }, 1200)
    void api.stopGeneration(req.convId).catch(() => {
      req.controller.abort()
    })
  }

  async function submitQuestion(rawText: string) {
    const text = rawText.trim()
    if (
      !text ||
      pending ||
      switchingConversation ||
      assistantDown ||
      composerBlockedByDocs ||
      collectionsUnavailable
    ) {
      return
    }
    setError(null)
    setFailedQuestion(null)
    setStopping(false)
    setLiveAnnouncement('')
    pinnedToBottomRef.current = true
    setScrolledUpDuringStream(false)
    // A conversation still loading from an earlier click must not take over this question's thread.
    selection.current++
    // Pending from the start, so the drawer stays locked while a new conversation is created.
    const submittedDraftKey = draftScopeKey(activeCollectionId, activeId)
    const collectionAtSubmit = activeCollectionId
    setDraftForKey(submittedDraftKey, (current) => (current.trim() === text ? '' : current))
    setPending({ question: text, streamed: '' })
    const controller = new AbortController()
    const myScopeGen = scopeGenRef.current
    const myRequestId = ++requestIdRef.current
    const isCurrentRequest = () =>
      scopeGenRef.current === myScopeGen && requestIdRef.current === myRequestId
    activeRequestRef.current = { controller, convId: activeId, fallbackTimer: null }
    let targetDraftKey = submittedDraftKey
    // Put the question back for a retry, unless the user has typed a new one meanwhile.
    const restoreQuestion = () =>
      setDraftForKey(targetDraftKey, (current) => (current.trim() ? current : text))
    let id = activeId
    if (id === null) {
      try {
        id = (
          await api.createConversation(activeCollectionId, { signal: controller.signal })
        ).id
        if (!isCurrentRequest()) return
        targetDraftKey = draftScopeKey(collectionAtSubmit, id)
        setDrafts((prev) => {
          const pendingDraft = prev[submittedDraftKey]
          if (!pendingDraft) return prev
          const next = { ...prev }
          delete next[submittedDraftKey]
          if (!next[targetDraftKey]) {
            next[targetDraftKey] = pendingDraft
          }
          return next
        })
        setActiveId(id)
        if (activeRequestRef.current?.controller === controller) {
          activeRequestRef.current.convId = id
        }
      } catch (e) {
        if (!isCurrentRequest()) return
        activeRequestRef.current = null
        setStopping(false)
        if (!controller.signal.aborted) {
          showError(e)
          setFailedQuestion(text)
        }
        restoreQuestion()
        setPending(null)
        return
      }
    }
    if (!isCurrentRequest()) return
    if (controller.signal.aborted) {
      activeRequestRef.current = null
      setStopping(false)
      restoreQuestion()
      setPending(null)
      return
    }
    const asked = selection.current
    const convIdForStream = id
    let streamedSoFar = ''
    try {
      await streamAnswer(
        convIdForStream,
        text,
        {
          onToken: (token) => {
            if (!isCurrentRequest()) return
            streamedSoFar += token
            setPending((p) => p && { ...p, streamed: p.streamed + token })
          },
          onFinal: (answer) => {
            if (!isCurrentRequest()) return
            // The final text replaces the streamed one (invalid markers removed, or no-answer reply).
            setMessages((m) => [
              ...m,
              { id: -answer.id, role: 'user', content: text, citations: [] },
              answer,
            ])
            setPicked(null)
            setPending(null)
            setStopping(false)
            setLiveAnnouncement(
              answer.kind === 'interrupted'
                ? strings.answerStoppedAnnouncement
                : strings.answerReadyAnnouncement(answer.citations.length),
            )
            void refreshList(myScopeGen) // the title is saved with the answer: no need to wait for highlights
          },
          onHighlights: (highlights) => {
            if (scopeGenRef.current !== myScopeGen || activeIdRef.current !== convIdForStream) {
              return
            }
            markSupportingSentences(highlights)
          },
          onAborted: () => {
            if (!isCurrentRequest()) return
            const partial = streamedSoFar.trim()
            if (partial) {
              const synthId = Date.now()
              setMessages((m) => [
                ...m,
                { id: -synthId - 1, role: 'user', content: text, citations: [] },
                {
                  id: -synthId,
                  role: 'assistant',
                  kind: 'interrupted',
                  content: partial,
                  citations: [],
                },
              ])
              setPicked(null)
              setPending(null)
              setStopping(false)
              setLiveAnnouncement(strings.answerStoppedAnnouncement)
              void api
                .getConversation(convIdForStream)
                .then((conv) => {
                  if (
                    scopeGenRef.current === myScopeGen &&
                    activeIdRef.current === convIdForStream &&
                    conv.messages.length > 0
                  ) {
                    setMessages(conv.messages)
                  }
                })
                .catch(() => {
                  // Keep the local interrupted turn visible even if reconciliation fails.
                })
              return
            }
            restoreQuestion()
            setPending(null)
            setStopping(false)
            setLiveAnnouncement(strings.answerStoppedAnnouncement)
          },
          onError: (message) => {
            if (!isCurrentRequest()) return
            setError(message)
            setFailedQuestion(text)
            restoreQuestion() // the turn was not saved: let the user retry
            setPending(null)
            setStopping(false)
          },
        },
        { signal: controller.signal },
      )
    } catch (e) {
      if (!isCurrentRequest()) return
      // A bug in a handler: network and server failures arrive through onError instead.
      console.error(e)
      showError(e)
      setPending(null)
      setStopping(false)
    } finally {
      const req = activeRequestRef.current
      if (req?.controller === controller) {
        if (req.fallbackTimer !== null) window.clearTimeout(req.fallbackTimer)
        activeRequestRef.current = null
      }
    }
    if (scopeGenRef.current !== myScopeGen) return
    const list = await refreshList(myScopeGen)
    if (
      list &&
      scopeGenRef.current === myScopeGen &&
      selection.current === asked &&
      !list.some((c) => c.id === convIdForStream)
    ) {
      // Deleted meanwhile (e.g. from another tab), and the user has not opened another one since:
      // the next question starts a new conversation.
      selection.current++
      const oldKey = draftScopeKey(collectionAtSubmit, convIdForStream)
      const newKey = draftScopeKey(collectionAtSubmit, null)
      setDrafts((prev) => {
        const orphaned = prev[oldKey]
        if (!orphaned) return prev
        const next = { ...prev }
        delete next[oldKey]
        if (!next[newKey]) {
          next[newKey] = orphaned
        }
        return next
      })
      setActiveId(null)
      setMessages([])
      setPicked(null)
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
    () => (scopedDocumentsState?.documents ?? []).filter((d) => d.status === 'ready'),
    [scopedDocumentsState],
  )
  const visibleChips = readyDocs.slice(0, MAX_VISIBLE_DOC_CHIPS)
  const extraDocs = Math.max(0, readyDocs.length - visibleChips.length)
  const notReadyCount = scopedDocumentsState
    ? scopedDocumentsState.counts.processing + scopedDocumentsState.counts.failed
    : 0
  const starterQuestions = useMemo(
    () => suggestedQuestionsForCollection(activeCollection),
    [activeCollection],
  )

  const activeSource = findPickedSource(messages, picked)
  const composerNotice = assistantDown
    ? strings.assistantUnavailableComposer
    : collectionsUnavailable
      ? collectionsLoading && !collectionsError
        ? strings.collectionsLoading
        : strings.collectionsBlockedComposer
      : composerBlockedByDocs
        ? docsBlockingReason
        : switchingConversation
          ? strings.switchingConversation
          : pending
            ? strings.streamingComposerHint
            : null
  const describedBy = [composerHintId, composerNotice ? composerStatusId : null]
    .filter(Boolean)
    .join(' ')
  const showOnboarding =
    !collectionsUnavailable &&
    scopedDocumentsState !== undefined &&
    messages.length === 0 &&
    !pending &&
    activeId === null &&
    (scopedDocumentsState.loading ||
      scopedDocumentsState.counts.ready === 0 ||
      (scopedDocumentsState.error !== null && scopedDocumentsState.counts.total === 0))

  return (
    <div
      className="chat-layout"
      style={{ '--composer-height': `${composerHeight}px` } as CSSProperties}
    >
      <p className="visually-hidden" role="status" aria-live="polite" aria-atomic="true">
        {liveAnnouncement}
      </p>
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
        newButtonRef={drawerNewButtonRef}
        suspendEscape={pendingDelete !== null}
      />

      <ConfirmDialog
        open={pendingDelete !== null}
        title={strings.deleteConversationTitle}
        description={strings.confirmDeleteConversation}
        confirmLabel={strings.delete}
        fallbackFocusRef={drawerNewButtonRef}
        onConfirm={() => void confirmDeleteConversation()}
        onCancel={() => setPendingDelete(null)}
      />

      <SourceDrawer
        source={activeSource}
        returnFocusTo={sourceTriggerRef}
        onClose={() => setPicked(null)}
      />

      <div className="chat-column">
        <div className="scope-bar">
          {collectionsState && collectionsLoading && !hasCollections && (
            <p className="muted small scope-state-note" role="status">
              {strings.collectionsLoading}
            </p>
          )}

          {collectionsState && collectionsError && (
            <div className="scope-error" role="alert">
              <p className="error small">{collectionsError}</p>
              <button
                type="button"
                className="button"
                onClick={() => void collectionsState.refresh()}
              >
                {strings.retry}
              </button>
            </div>
          )}

          {hasCollections && collectionsState && (
            <CollectionSelector
              collectionsState={collectionsState}
              readyCountByCollection={readyCountByCollection}
              streaming={!!pending}
              panelId={tabPanelId}
              tabIdPrefix={tabIdPrefix}
            />
          )}

          <div className="scope-bar-top">
            <div className="scope-info">
              <span className="scope-label">
                {collectionsState === undefined
                  ? scopedDocumentsState
                    ? strings.scopeAllDocuments(scopedDocumentsState.counts.ready)
                    : strings.tabChat
                  : activeCollection && scopedDocumentsState
                    ? strings.collectionScopeCount(
                        activeCollection.name,
                        scopedDocumentsState.counts.ready,
                      )
                    : activeCollection
                      ? activeCollection.name
                      : strings.collectionsLabel}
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

        <div
          id={tabPanelId}
          role={hasCollections ? 'tabpanel' : undefined}
          aria-labelledby={
            hasCollections && activeCollection ? `${tabIdPrefix}-${activeCollection.id}` : undefined
          }
          className="chat-tabpanel"
        >
          <section className="thread" aria-label={strings.tabChat}>
          <div className="messages">
            {showOnboarding && scopedDocumentsState ? (
              <OnboardingEmptyState
                documentsState={scopedDocumentsState}
                onOpenDocuments={() => onOpenDocuments?.()}
              />
            ) : (
              messages.length === 0 &&
              !pending && (
                <div className="empty-chat">
                  <h2 className="empty-chat-title">{strings.emptyChatTitle}</h2>
                  <p className="muted">{strings.emptyThread}</p>
                  {scopedDocumentsState &&
                    !collectionsUnavailable &&
                    !scopedDocumentsState.loading &&
                    scopedDocumentsState.counts.ready > 0 && (
                      <SuggestedQuestions
                        questions={starterQuestions}
                        disabled={!!pending || assistantDown || collectionsUnavailable}
                        onSelect={(q) => void submitQuestion(q)}
                      />
                    )}
                </div>
              )
            )}
            {messages.map((m) => (
              <MessageBubble
                key={m.id}
                message={m}
                selectedN={picked?.messageId === m.id ? picked.n : null}
                onSelectSource={(n, trigger) => openSource({ messageId: m.id, n }, trigger)}
              />
            ))}
            {pending && (
              <>
                <MessageBubble
                  message={{ id: 0, role: 'user', content: pending.question, citations: [] }}
                  selectedN={null}
                  onSelectSource={() => {}}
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
            <div ref={threadEnd} className="thread-end" />
          </div>

          {error && (
            <div ref={threadErrorRef} className="thread-error" role="alert">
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

          {pending && scrolledUpDuringStream && (
            <div className="jump-to-latest-wrap">
              <button
                type="button"
                className="button secondary-control jump-to-latest"
                onClick={() => {
                  pinnedToBottomRef.current = true
                  setScrolledUpDuringStream(false)
                  scrollThreadToBottom()
                }}
              >
                {strings.jumpToLatest}
              </button>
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
                onChange={(e) => setDraftForKey(currentDraftKey, e.target.value)}
                onKeyDown={onKeyDown}
                placeholder={strings.questionPlaceholder}
                rows={2}
                maxLength={MAX_QUESTION_LENGTH}
                disabled={noReadyDocuments || collectionsUnavailable}
                aria-describedby={describedBy}
              />
              <div className="ask-actions">
                {pending && (
                  <button
                    type="button"
                    className="button stop-button"
                    disabled={stopping}
                    onClick={stopGeneration}
                  >
                    {stopping ? strings.stoppingGeneration : strings.stopGeneration}
                  </button>
                )}
                <button
                  type="submit"
                  className="button primary"
                  disabled={
                    !question.trim() ||
                    !!pending ||
                    switchingConversation ||
                    assistantDown ||
                    composerBlockedByDocs ||
                    collectionsUnavailable
                  }
                  aria-describedby={composerNotice ? composerStatusId : undefined}
                >
                  {strings.send}
                </button>
              </div>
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
        </div>
      </div>
    </div>
  )
}

function renderContentWithCitations(
  content: string,
  citations: Citation[],
  selectedN: number | null,
  onSelectSource: (n: number, trigger: HTMLElement) => void,
): ReactNode {
  if (citations.length === 0) return content
  const byNumber = new Map(citations.map((c) => [c.n, c]))
  const parts: ReactNode[] = []
  let lastIndex = 0
  let occurrence = 0

  for (const match of content.matchAll(INLINE_MARKER_RE)) {
    const start = match.index ?? 0
    const n = Number.parseInt(match[1], 10)
    const citation = byNumber.get(n)
    if (!citation) continue
    if (start > lastIndex) parts.push(content.slice(lastIndex, start))
    occurrence++
    parts.push(
      <button
        key={`${n}-${occurrence}`}
        type="button"
        className={`inline-cite ${!citation.document_exists ? 'is-deleted' : ''}`}
        aria-label={strings.openCitationLabel(citation.n, citation.document_name, citation.page)}
        aria-current={selectedN === n ? 'true' : undefined}
        onClick={(event) => onSelectSource(n, event.currentTarget)}
      >
        [{n}]
      </button>,
    )
    lastIndex = start + match[0].length
  }

  if (lastIndex === 0) return content
  if (lastIndex < content.length) parts.push(content.slice(lastIndex))
  return parts
}

interface BubbleProps {
  message: Message
  selectedN: number | null
  onSelectSource: (n: number, trigger: HTMLElement) => void
}

function resolveMessageKind(message: Message): MessageKind | null {
  if (message.kind) return message.kind
  return message.citations.length > 0 ? 'answer' : null
}

function MessageBubble({ message, selectedN, onSelectSource }: BubbleProps) {
  const kind = message.role === 'assistant' ? resolveMessageKind(message) : null
  const isNoAnswer = kind === 'no_answer'
  const isInterrupted = kind === 'interrupted'
  const showSources =
    message.role === 'assistant' && !isNoAnswer && !isInterrupted && message.citations.length > 0

  return (
    <div
      className={`message ${message.role}${isNoAnswer ? ' is-no-answer' : ''}${isInterrupted ? ' is-interrupted' : ''}`}
    >
      <div className="author visually-hidden">
        {message.role === 'user' ? strings.you : strings.assistant}
      </div>
      {isNoAnswer && <p className="no-answer-eyebrow">{strings.noAnswerEyebrow}</p>}
      {isInterrupted && <p className="interrupted-eyebrow">{strings.interruptedLabel}</p>}
      <p className="content">
        {message.role === 'assistant' && !isNoAnswer && !isInterrupted
          ? renderContentWithCitations(message.content, message.citations, selectedN, onSelectSource)
          : message.content}
      </p>
      {isNoAnswer && <p className="no-answer-hint">{strings.noAnswerHint}</p>}
      {showSources && (
        <SourceCards
          messageId={message.id}
          citations={message.citations}
          selectedN={selectedN}
          onSelect={onSelectSource}
        />
      )}
    </div>
  )
}
