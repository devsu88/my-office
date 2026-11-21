// All user-facing UI strings (the UI is Italian-only, see spec §1).
export const strings = {
  appTitle: 'my-office',
  tagline: 'Il tuo assistente per i documenti, tutto in locale.',
  tabChat: 'Chat',
  tabDocuments: 'Documenti',

  // health banner (FR-21)
  backendDown: 'Il server di my-office non risponde. Controlla che il backend sia avviato.',
  chatDown: 'Il modello di chat non risponde: avvia scripts/serve-models.sh.',
  embeddingsDown: 'Il modello di embedding non risponde: avvia scripts/serve-models.sh.',

  // documents
  uploadLabel: 'Carica documenti',
  uploadHint: 'PDF con testo, .txt o .md, fino a 50 MB ciascuno.',
  uploading: (name: string) => `Caricamento di ${name}…`,
  documentsEmpty: 'Nessun documento. Carica i tuoi file per iniziare.',
  documentsCaption: 'I tuoi documenti',
  columnName: 'Nome',
  columnStatus: 'Stato',
  columnPages: 'Pagine',
  columnActions: 'Azioni',
  status: { processing: 'In elaborazione', ready: 'Pronto', failed: 'Non riuscito' },
  open: 'Apri',
  delete: 'Elimina',
  deleteDocument: (name: string) => `Elimina ${name}`,
  confirmDeleteDocument: (name: string) =>
    `Eliminare "${name}"? Il file e il suo indice verranno cancellati.`,

  // chat
  newConversation: 'Nuova conversazione',
  conversationsLabel: 'Conversazioni',
  untitled: 'Senza titolo',
  deleteConversation: (title: string) => `Elimina la conversazione ${title}`,
  confirmDeleteConversation: 'Eliminare questa conversazione?',
  emptyThread: 'Fai una domanda sui tuoi documenti.',
  questionLabel: 'La tua domanda',
  questionPlaceholder: 'Scrivi una domanda… (Invio per inviare)',
  send: 'Invia',
  you: 'Tu',
  assistant: 'my-office',
  thinking: 'Sto cercando nei documenti…',
  sources: 'Fonti',
  page: (n: number) => `p. ${n}`,
  documentDeleted: 'documento eliminato',
  sourcePanel: 'Fonte selezionata',
  citedSource: 'Fonte citata',
  sourcePanelEmpty: 'Le fonti delle risposte compaiono qui.',
  openFileAtPage: (n: number) => `Apri il file a pagina ${n}`,

  // errors
  networkError: 'Impossibile contattare il server. Riprova.',
  streamInterrupted: 'La risposta si è interrotta. Riprova.',
  genericError: 'Qualcosa è andato storto. Riprova.',
} as const
