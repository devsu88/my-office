// All user-facing UI strings (the UI is Italian-only, see spec §1).
export const strings = {
  appTitle: 'my-office',
  tagline: 'I tuoi documenti. Le tue risposte. Senza cloud.',
  tabChat: 'Chat',
  tabDocuments: 'Documenti',
  close: 'Chiudi',
  cancel: 'Annulla',
  retry: 'Riprova',

  // local status badge and panel (FR-21)
  statusPanelTitle: 'Stato del sistema locale',
  statusBadgeHealthy: '100% locale · nessun dato lascia questo computer',
  statusBadgeEmpty: '100% locale · nessun documento',
  statusBadgeProcessing: '100% locale · preparazione documenti in corso',
  statusBadgeFailed: (n: number) =>
    n === 1
      ? '100% locale · 1 documento con problemi'
      : `100% locale · ${n} documenti con problemi`,
  statusBadgeDocumentsError: '100% locale · elenco documenti non disponibile',
  statusBadgeNotReady: 'Assistente non pronto',
  statusBadgeUnreachable: 'my-office non risponde',
  statusBadgeChecking: 'Verifica stato locale…',
  statusRowAssistant: 'Assistente',
  statusRowDocuments: 'Documenti',
  statusRowSearch: 'Ricerca nei documenti',
  statusRowLastIndexed: 'Ultima preparazione completata',
  statusRowModel: 'Modello in uso',
  statusRowVersion: 'Versione',
  statusLastIndexedNone: 'Nessuna preparazione completata',
  statusModelUnavailable: 'Non disponibile',
  statusModelFallback: 'Modello locale',
  statusAssistantActive: 'Assistente attivo su questo computer',
  statusAssistantActiveDetail:
    'Ricerca e risposte avvengono solo su questa macchina, senza connessioni esterne.',
  statusAssistantDown: 'Assistente non attivo',
  statusAssistantChecking: 'Verifica in corso',
  statusAssistantCheckingDetail: 'Controllo la disponibilità dei servizi locali su questo computer.',
  statusDocumentsSummary: (ready: number, processing: number, failed: number) =>
    `Documenti pronti: ${ready} · In preparazione: ${processing} · Con problemi: ${failed}`,
  statusSearchReady: 'Pronta',
  statusSearchEmpty: 'In attesa del primo documento',
  statusSearchPreparing: 'In preparazione',
  statusSearchUnavailable: 'Non disponibile',
  backendDown:
    'my-office non risponde. Controlla che il servizio locale sia avviato su questo computer.',
  modelsDown:
    'I servizi locali di risposta e ricerca non sono attivi. Avvia i servizi locali di my-office su questo computer.',
  chatDown:
    'Il servizio locale che genera le risposte non è pronto. Controlla che i servizi locali di my-office siano avviati.',
  embeddingsDown:
    'Il servizio locale di ricerca nei documenti non è pronto. Controlla che i servizi locali di my-office siano avviati.',

  // documents
  uploadLabel: 'Carica documenti',
  uploadDropHint: 'Trascina qui i file oppure scegli dal computer.',
  uploadDropActive: 'Rilascia qui i file per caricarli.',
  uploadHint: 'PDF con testo, .txt o .md, fino a 50 MB ciascuno.',
  uploading: (name: string) => `Caricamento di ${name}…`,
  documentsLoading: 'Caricamento dei documenti…',
  documentsEmpty: 'Nessun documento. Carica i tuoi file per iniziare.',
  documentsCaption: 'I tuoi documenti',
  documentsSearchLabel: 'Cerca tra i documenti',
  documentsSearchPlaceholder: 'Cerca documento per nome…',
  documentsSearchClear: 'Cancella ricerca',
  documentsSearchCount: (shown: number, total: number) =>
    shown === 0
      ? 'Nessun documento corrisponde alla ricerca.'
      : shown === 1
        ? `1 documento trovato su ${total}.`
        : `${shown} documenti trovati su ${total}.`,
  columnName: 'Nome',
  columnFormat: 'Formato',
  columnStatus: 'Stato',
  columnPages: 'Pagine',
  columnCollection: 'Raccolta',
  columnUploadedAt: 'Caricato il',
  columnActions: 'Azioni',
  status: { processing: 'In elaborazione', ready: 'Pronto', failed: 'Non riuscito' },
  stages: {
    queued: 'In coda',
    reading: 'Lettura del documento',
    indexing: 'Indicizzazione',
    done: 'Pronto',
    error: 'Errore',
  },
  open: 'Apri',
  openOriginal: 'Apri originale',
  openDocument: (name: string) => `Apri originale ${name}`,
  preview: 'Anteprima',
  previewDocument: (name: string) => `Anteprima di ${name}`,
  previewTitle: 'Anteprima documento',
  previewLoading: 'Caricamento dell’anteprima…',
  previewPdfNotice:
    'Testo estratto dall’indice locale (non è la pagina PDF renderizzata). Per impaginazione, tabelle e grafica apri il file originale.',
  previewProcessingNote:
    'Il documento è ancora in elaborazione: il testo estratto sarà disponibile appena l’indicizzazione sarà completata.',
  previewFailedNote:
    'Anteprima testuale non disponibile perché l’elaborazione del documento non è riuscita.',
  previewEmptyNote: 'Nessun testo estratto disponibile per questo documento.',
  previewTruncatedNote:
    'Anteprima limitata ai primi estratti del documento. Per consultare il testo completo apri il file originale.',
  previewCollectionLabel: (name: string) => `Raccolta: ${name}`,
  retryDocument: (name: string) => `Riprova elaborazione di ${name}`,
  moveDocumentLabel: (name: string) => `Sposta ${name} in una raccolta`,
  uploadTargetCollection: (name: string) => `I nuovi file verranno aggiunti alla raccolta «${name}».`,
  allCollectionsFilter: (total: number) => `Tutte le raccolte (${total})`,
  collectionFilterOption: (name: string, total: number) => `${name} (${total})`,
  documentsCollectionEmpty: (name: string) =>
    `Nessun documento nella raccolta «${name}». Carica un file o spostalo da un’altra raccolta.`,

  // collections (FR-26, Slice B6)
  collectionsLabel: 'Raccolte documentali',
  collectionsLoading: 'Caricamento delle raccolte…',
  collectionsLoadError:
    'Impossibile caricare le raccolte. Riprova prima di inviare domande o caricare documenti.',
  collectionsBlockedComposer:
    'Ambito raccolta non disponibile: riprova a caricare le raccolte prima di inviare una domanda.',
  uploadBlockedCollections: 'Caricamento bloccato finché le raccolte non sono disponibili.',
  newCollection: '+ Nuova raccolta',
  newCollectionTitle: 'Crea una nuova raccolta',
  renameCollection: 'Rinomina raccolta',
  renameCollectionTitle: 'Rinomina la raccolta',
  deleteCollection: 'Elimina raccolta',
  deleteCollectionTitle: 'Eliminare questa raccolta?',
  confirmDeleteCollection: (name: string, fallbackName: string) =>
    `Eliminando «${name}» nessun documento andrà perso: tutti i documenti e le conversazioni verranno spostati nella raccolta «${fallbackName}».`,
  collectionNameLabel: 'Nome della raccolta',
  collectionNamePlaceholder: 'Es. Contratti, Fatture 2026, Verbali…',
  save: 'Salva',
  create: 'Crea',
  createCollectionSubmit: 'Crea',
  renameCollectionSubmit: 'Salva',
  collectionScopeCount: (name: string, ready: number) =>
    ready === 1 ? `${name} · 1 pronto` : `${name} · ${ready} pronti`,
  collectionTabAria: (name: string, ready: number) =>
    ready === 1 ? `${name}, 1 documento pronto` : `${name}, ${ready} documenti pronti`,
  streamingCollectionLocked:
    'Attendi il completamento della risposta prima di cambiare o modificare la raccolta attiva.',
  suggestedQuestionsContracts: [
    'Quali sono le condizioni di pagamento previste dal contratto?',
    'Che cosa prevede il contratto in caso di recesso o disdetta?',
    'Quali sono la durata e le scadenze del contratto?',
    'Sono previste penali in caso di ritardo?',
  ],
  suggestedQuestionsInvoices: [
    'Qual è l’importo totale e l’IVA delle fatture caricate?',
    'Quali fatture scadono nei prossimi giorni?',
    'Quali sono le coordinate IBAN per il pagamento?',
    'Riassumi gli importi delle fatture presenti in questa raccolta',
  ],
  suggestedQuestionsMeetings: [
    'Riassumi le decisioni principali prese nelle riunioni',
    'Quali attività e responsabili sono stati assegnati?',
    'Quali scadenze sono emerse dai verbali?',
  ],
  delete: 'Elimina',
  deleteDocument: (name: string) => `Elimina ${name}`,
  deleteDocumentTitle: 'Eliminare questo documento?',
  confirmDeleteDocument: (name: string) =>
    `Eliminando "${name}" il documento non sarà più usato nelle risposte. Le citazioni nelle conversazioni passate resteranno come riferimento storico.`,

  // onboarding and empty states (§4.7)
  onboardingTitle: 'Fai domande ai tuoi documenti. Le risposte restano su questo computer.',
  onboardingStep1: 'Aggiungi i tuoi documenti',
  onboardingStep2: 'Fai una domanda',
  onboardingStep3: 'Verifica la fonte con un clic',
  onboardingPrivacy:
    'Nessun documento viene inviato in rete: ricerca e risposte avvengono su questa macchina.',
  onboardingAddFirst: 'Aggiungi il primo documento',
  onboardingProcessingTitle: 'Stiamo preparando i tuoi documenti…',
  onboardingProcessingDetail:
    'Appena il primo documento sarà pronto potrai fare domande qui. Lo stato si aggiorna automaticamente.',
  onboardingFailedTitle: 'Nessun documento pronto per le risposte',
  onboardingFailedDetail:
    'I documenti caricati hanno riscontrato un problema. Riprova o rimuovili dalla sezione Documenti, oppure carica un file con testo selezionabile.',
  onboardingGoToDocuments: 'Vai ai documenti',
  composerNoDocumentsReason:
    'Aggiungi almeno un documento nella sezione Documenti per iniziare a fare domande.',
  composerProcessingReason:
    'I tuoi documenti sono in elaborazione: potrai inviare domande appena il primo sarà pronto.',
  composerFailedReason:
    'Nessun documento pronto: rimuovi i file non riusciti o carica un nuovo documento nella sezione Documenti.',

  // chat
  newConversation: 'Nuova conversazione',
  conversationsLabel: 'Conversazioni',
  conversationsButton: 'Conversazioni',
  noConversationsYet: 'Nessuna conversazione salvata.',
  untitled: 'Senza titolo',
  deleteConversation: (title: string) => `Elimina la conversazione ${title}`,
  deleteConversationTitle: 'Eliminare questa conversazione?',
  confirmDeleteConversation:
    'La conversazione e tutti i suoi messaggi verranno rimossi da questo computer.',
  scopeAllDocuments: (ready: number) =>
    ready === 1 ? 'Tutti i documenti · 1 pronto' : `Tutti i documenti · ${ready} pronti`,
  moreDocuments: (n: number) => `+ ${n} altri`,
  notReadyDocumentsNote: (n: number) =>
    n === 1
      ? '1 documento non è ancora pronto e non viene usato nelle risposte.'
      : `${n} documenti non sono ancora pronti e non vengono usati nelle risposte.`,
  streamingSwitchLocked:
    'Attendi il completamento della risposta prima di cambiare o eliminare una conversazione.',
  streamingComposerHint:
    'Risposta in corso: puoi già scrivere la prossima domanda, la bozza resta salvata.',
  streamingAnswering: 'Generazione della risposta in corso…',
  jumpToLatest: 'Torna alla risposta',
  assistantUnavailableComposer:
    'L’assistente locale non è pronto in questo momento: controlla lo stato in alto prima di inviare.',
  emptyChatTitle: 'Chiedi ai tuoi documenti',
  emptyThread: 'Fai una domanda sui tuoi documenti.',
  suggestedQuestionsLabel: 'Domande da cui iniziare',
  suggestedQuestions: [
    'Quali sono le condizioni di pagamento nei miei contratti?',
    'Riassumi le scadenze importanti dei documenti',
    'Che cosa prevede il contratto in caso di recesso?',
    'Elenca i documenti che scadono nei prossimi mesi',
  ],
  questionLabel: 'La tua domanda',
  questionPlaceholder: 'Scrivi una domanda sui tuoi documenti…',
  composerHint:
    "Le risposte citano sempre documento e pagina. Se l'informazione non c'è, my-office te lo dice.",
  composerLimit: (count: number, max: number) => `${count}/${max} caratteri`,
  send: 'Invia',
  stopGeneration: 'Interrompi',
  stoppingGeneration: 'Interruzione…',
  switchingConversation: 'Apertura conversazione in corso…',
  interruptedLabel: 'Risposta interrotta',
  you: 'Tu',
  assistant: 'my-office',
  thinking: 'Sto cercando nei documenti…',
  sources: 'Fonti',
  page: (n: number) => `p. ${n}`,
  pageFull: (n: number) => `Pagina ${n}`,
  documentDeleted: 'Documento eliminato',
  documentDeletedHistoryNote:
    'Documento eliminato — l’estratto resta consultabile come riferimento storico.',
  citedSource: 'Fonte citata',
  backToConversation: 'Torna alla conversazione',
  openOriginalAtPage: (n: number) => `Apri originale a pagina ${n}`,
  openCitationLabel: (n: number, name: string, page: number) =>
    `Apri fonte ${n}: ${name}, pagina ${page}`,
  noAnswerEyebrow: 'Informazione non trovata nei documenti',
  noAnswerHint:
    'Prova a riformulare usando le parole dei documenti, oppure aggiungi il documento che la contiene.',
  excerptHintMarked:
    'Le frasi evidenziate sono un aiuto alla verifica. Per il testo completo apri l’originale.',
  excerptLabel: 'Estratto dal documento',
  formatPdf: 'PDF',
  formatTxt: 'TXT',
  formatMd: 'Markdown',

  // accessibility live announcements (MO-21)
  answerReadyAnnouncement: (citationsCount: number) =>
    citationsCount > 0
      ? `Risposta completata con ${citationsCount} ${citationsCount === 1 ? 'fonte citata' : 'fonti citate'}.`
      : 'Risposta completata.',
  answerStoppedAnnouncement: 'Generazione interrotta.',
  documentStageAnnouncement: (name: string, label: string) => `${name}: ${label}.`,

  // errors
  networkError: 'Impossibile contattare il server. Riprova.',
  streamInterrupted: 'La risposta si è interrotta. Riprova.',
  genericError: 'Qualcosa è andato storto. Riprova.',
} as const
