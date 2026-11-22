# /// script
# requires-python = ">=3.12"
# dependencies = ["reportlab>=4"]
# ///
"""Generate synthetic Italian sample documents and the golden question set (spec D2, AC-11).

Run from the repo root:  uv run scripts/make_samples.py
Writes samples/*.pdf|*.md and scripts/eval/golden.json. All names and figures are fictional.
Documents and questions live together here so the expected facts can't drift from the text.
"""

import json
import textwrap
from pathlib import Path

from reportlab.lib.pagesizes import A4
from reportlab.pdfgen import canvas

ROOT = Path(__file__).resolve().parents[1]
SAMPLES = ROOT / "samples"
GOLDEN = ROOT / "scripts" / "eval" / "golden.json"


def _tool_pages(
    name: str, install: str, commands: str, rules: str, folder: str, mcp: str, tip: str
) -> list[str]:
    """Two long pages in the shape of a coding-agent handout: every tool has the same sections,
    so that a question about one tool also matches the other tool's pages, and each tool takes
    several chunks (a library where the top-6 can be filled by one tool)."""
    return [
        f"{name} - scheda di riferimento\n\n"
        f"1 Installazione: {install}\n"
        f"Avvia {name} nella cartella del progetto. Controlla la versione con {name.lower()} "
        "--version. Il primo avvio chiede di accedere a un provider e di scegliere un modello. "
        "I modelli gratuiti sono raggruppati in un elenco a parte. Su Windows si usa la shell "
        "di sistema; su Mac e Linux il terminale. Se l'installazione non parte, controlla la "
        "connessione e i permessi della cartella di destinazione.\n\n"
        f"2 Comandi principali: {commands}.\n"
        f"I comandi si scrivono nella casella di testo di {name} e si completano con il tasto "
        "Tab. Un comando può avere argomenti: il nome della sessione, un percorso, un modello. "
        "L'elenco completo dei comandi dipende dalla versione installata e dai plugin attivi. "
        "I comandi personalizzati si trovano nella cartella dei comandi del progetto.",
        f"3 File e cartelle: il file {rules} contiene le istruzioni del progetto e viene letto "
        f"a ogni avvio; la cartella {folder} contiene le impostazioni, le competenze e i "
        "plugin. Nella cartella personale si trovano le impostazioni valide per ogni progetto, "
        "le sessioni salvate e gli accessi ai provider. Le competenze sono cartelle con un file "
        "di istruzioni e, se serve, script di supporto che lo strumento esegue su richiesta.\n\n"
        f"4 Server MCP: per aggiungerne uno si usa {mcp}. Il server viene salvato nella "
        "configurazione del progetto, oppure in quella personale se si aggiunge l'opzione "
        "globale. Il primo comando avvia un server locale, il secondo si collega a uno remoto. "
        "Dopo averlo aggiunto bisogna accedere al server la prima volta che si usa.\n\n"
        f"5 Consigli: {tip}. Una sessione precedente si riprende dal menu delle sessioni. "
        "Per scrivere un prompt lungo si può aprire l'editor di testo. Per eseguire un comando "
        "di shell si antepone un punto esclamativo. Per fermare una risposta si preme Esc.",
    ]


# file name -> list of pages (PDF) or a single text (Markdown)
DOCUMENTS: dict[str, list[str] | str] = {
    "fattura_2026_047.pdf": [
        "FATTURA N. 47 del 12/03/2026\n\n"
        "Fornitore: Officine Fittizie S.r.l., via dei Mille 12, 40121 Bologna, P.IVA 00000000001\n"
        "Cliente: Studio Bianchi Associati, corso Italia 5, 50123 Firenze\n\n"
        "Oggetto: manutenzione straordinaria delle stampanti dell'ufficio di Firenze, "
        "intervento eseguito il 5 marzo 2026.",
        "Dettaglio\n\n"
        "Manodopera tecnica (12 ore): 900,00 euro\n"
        "Ricambi (rulli e fusori): 600,00 euro\n"
        "Imponibile: 1.500,00 euro\nIVA 22%: 330,00 euro\n"
        "TOTALE DA PAGARE: 1.830,00 euro\n\n"
        "Pagamento con bonifico bancario entro 30 giorni dalla data della fattura.\n"
        "IBAN: IT00 X000 0000 0000 0000 0000 001",
    ],
    "fattura_2026_052.pdf": [
        "FATTURA N. 52 del 28/03/2026\n\n"
        "Fornitore: Officine Fittizie S.r.l., via dei Mille 12, 40121 Bologna\n"
        "Cliente: Rossi Costruzioni S.p.A., via Emilia 200, 41121 Modena\n\n"
        "Oggetto: noleggio di due gruppi elettrogeni per il cantiere di Modena, marzo 2026.\n"
        "Imponibile: 3.450,82 euro - IVA 22%: 759,18 euro\n"
        "TOTALE DA PAGARE: 4.210,00 euro\n\n"
        "Pagamento a 60 giorni data fattura fine mese, tramite ricevuta bancaria."
    ],
    "contratto_fornitura.pdf": [
        "CONTRATTO DI FORNITURA DI MATERIALE DI CANCELLERIA\n\n"
        "Tra Cartotecnica Esempio S.r.l. (di seguito il Fornitore) e Studio Bianchi Associati "
        "(di seguito il Cliente).\n\n"
        "Art. 1 - Oggetto. Il Fornitore si impegna a fornire carta, toner e materiale di "
        "cancelleria secondo gli ordini mensili del Cliente.\n"
        "Art. 2 - Consegna. La merce viene consegnata presso la sede del Cliente entro 5 giorni "
        "lavorativi dalla ricezione dell'ordine.",
        "Art. 3 - Durata. Il contratto ha una durata di 24 mesi a partire dal 1 aprile 2026 e si "
        "rinnova tacitamente di anno in anno.\n"
        "Art. 4 - Recesso. Ciascuna parte può recedere con un preavviso di 90 giorni, comunicato "
        "con posta elettronica certificata.\n"
        "Art. 5 - Prezzi. I prezzi del listino allegato restano fissi per i primi 12 mesi.",
        "Art. 6 - Penali. In caso di ritardo nella consegna si applica una penale del 2% del "
        "valore dell'ordine per ogni settimana di ritardo, fino a un massimo del 10%.\n"
        "Art. 7 - Foro competente. Per ogni controversia è competente in via esclusiva il Foro "
        "di Bologna.\n\nLetto, confermato e sottoscritto.",
    ],
    "verbale_cda_2026_02.pdf": [
        "VERBALE DEL CONSIGLIO DI AMMINISTRAZIONE del 20 febbraio 2026\n\n"
        "Il giorno 20 febbraio 2026 alle ore 10:00 si è riunito il consiglio di amministrazione "
        "di Officine Fittizie S.r.l.\n"
        "Presenti: Marco Rossi (presidente), Anna Bianchi, Luca Verdi.\n"
        "Assente giustificato: Paolo Neri.\n"
        "Ordine del giorno: 1) approvazione del bilancio 2025; 2) apertura di un nuovo ufficio.",
        "Punto 1. Il consiglio approva all'unanimità il bilancio dell'esercizio 2025, che chiude "
        "con un utile di 128.000 euro, destinato interamente a riserva.\n"
        "Punto 2. Sull'apertura di un nuovo ufficio a Milano il consiglio decide di rinviare la "
        "decisione alla prossima riunione, in attesa dei preventivi per l'affitto.\n"
        "La riunione si chiude alle ore 12:15.",
    ],
    "preventivo_sito_web.pdf": [
        "PREVENTIVO N. 2026/18 - Realizzazione del nuovo sito web\n\n"
        "Spettabile Studio Bianchi Associati,\n"
        "con la presente vi proponiamo la realizzazione del nuovo sito web dello studio: "
        "progettazione grafica, sviluppo, area riservata per i clienti e formazione del personale.",
        "Condizioni economiche\n\n"
        "Costo complessivo: 6.500,00 euro + IVA.\n"
        "Tempi di consegna: 10 settimane dalla firma del preventivo.\n"
        "Il preventivo è valido 60 giorni dalla data di emissione.\n"
        "Pagamento: 40% alla firma, 60% alla consegna.",
    ],
    "regolamento_ferie.md": (
        "# Regolamento ferie\n\n"
        "Le richieste di ferie vanno inviate al proprio responsabile almeno **15 giorni prima** "
        "del primo giorno di assenza.\n\n"
        "Nel mese di agosto si possono prendere al massimo due settimane consecutive, per "
        "garantire la presenza minima in ufficio.\n\n"
        "Le ferie non godute entro il 30 giugno dell'anno successivo vengono pianificate "
        "d'ufficio dal responsabile.\n"
    ),
    "procedura_rimborsi.md": (
        "# Procedura per i rimborsi spese\n\n"
        "Le spese di trasferta vanno presentate entro 30 giorni, allegando scontrini e "
        "ricevute originali.\n\n"
        "L'uso dell'auto propria per lavoro viene rimborsato a **0,42 euro al chilometro**, "
        "indicando il percorso nel modulo.\n\n"
        "I pasti sono rimborsati fino a 25 euro a persona.\n"
    ),
    # A CV: with one in the library, "tu" questions can be misread as questions about its owner.
    "curriculum_elena_marchi.pdf": [
        "ELENA MARCHI - Analista dati senior\n"
        "Profilo: analista dati con 9 anni di esperienza in banca e assicurazioni, abituata a "
        "guidare piccoli gruppi e a presentare i risultati alla direzione.\n"
        "Esperienza: dal 2021 Analista dati senior presso Datalab Torino, dove costruisce "
        "dashboard e report mensili. Dal 2016 al 2021 Analista dati presso Banca Alpina.\n"
        "Competenze: Python, SQL, Tableau, Power BI, statistica, gestione di team.\n"
        "Istruzione: laurea in Statistica, Università di Torino, 2011-2014."
    ],
    # Two tools with twin pages and one two-letter name: a follow-up that names the second tool
    # must not be answered from the first one's pages (plan, task F).
    "guida_strumenti_cli.pdf": _tool_pages(
        "Quarzo",
        "curl quarzo.example/install | sh",
        "/salva salva la sessione; /apri apre un "
        "file; /pulisci svuota il contesto; /aiuto elenca i comandi",
        "AGENTI.md",
        ".quarzo/",
        "quarzo mcp add <nome> --url <url>",
        "Ctrl+K apre la palette dei comandi",
    )
    + _tool_pages(
        "Xi",
        "pip install xi-cli",
        "/esporta esporta la sessione; /riprendi riprende una "
        "sessione; /ramo crea un ramo; /cerca cerca ogni comando (non esiste /aiuto)",
        "SISTEMA.md",
        ".xi/",
        "xi mcp aggiungi <nome> --url <url>",
        "Ctrl+J apre la palette dei comandi",
    ),
    "note_riunione_progetto.md": (
        "# Note della riunione di avvio - progetto Archivio Digitale\n\n"
        "- Responsabile del progetto: **Giulia Verdi**\n"
        "- Obiettivo: digitalizzare l'archivio cartaceo dello studio.\n"
        "- Budget approvato: 45.000 euro.\n"
        "- Scadenza per la consegna: 30 giugno 2026.\n"
        "- Prossimo incontro: ogni lunedì alle 9:30.\n"
    ),
}

# Each answerable case: the facts (any alternative counts) and where the answer must be cited.
ANSWERABLE = [
    ("Qual è il totale della fattura n. 47?", ["1.830", "1830"], "fattura_2026_047.pdf", 2),
    ("Entro quanti giorni va pagata la fattura numero 52?", ["60"], "fattura_2026_052.pdf", 1),
    ("Quanto dura il contratto di fornitura?", ["24 mesi"], "contratto_fornitura.pdf", 2),
    (
        "Quale penale è prevista per i ritardi nelle consegne?",
        ["2%", "2 %", "2 per cento"],
        "contratto_fornitura.pdf",
        3,
    ),
    ("Chi era assente alla riunione del consiglio di amministrazione?", ["Neri"],
     "verbale_cda_2026_02.pdf", 1),
    ("A quanto ammonta l'utile del bilancio 2025?", ["128.000", "128000"],
     "verbale_cda_2026_02.pdf", 2),
    ("Con quanto anticipo vanno chieste le ferie?", ["15 giorni"], "regolamento_ferie.md", 1),
    ("Quanto viene rimborsato per ogni chilometro con l'auto propria?", ["0,42", "0.42"],
     "procedura_rimborsi.md", 1),
    ("Quanto costa il nuovo sito web secondo il preventivo?", ["6.500", "6500"],
     "preventivo_sito_web.pdf", 2),
    ("Chi è la responsabile del progetto Archivio Digitale?", ["Giulia Verdi"],
     "note_riunione_progetto.md", 1),
]  # fmt: skip

# Phrasings written for the classification call of FR-23 (plan task E) before its prompt was
# written; they are marked `held_out` in the golden set and measured apart. They are only as
# held out as an author who wrote both can make them: four of the six questions to the assistant
# are unrelated to the prompt's categories, the other two are near neighbours of earlier ones.
HELD_OUT = {
    "Chi ti ha creato?", "Cosa sei in grado di fare?", "Spiegami come lavori.",
    "Come posso usarti?", "Che lavoro svolgi?", "Parlami di te.",
    "Mi spieghi cosa prevede il contratto per il recesso?",
    "Puoi indicarmi la scadenza del progetto Archivio Digitale?",
    "Dimmi quanto è l'utile del bilancio 2025.",
    "Mi sai riassumere le competenze di Elena Marchi?",
    "Riesci a dirmi chi era assente al consiglio di amministrazione?",
    "Hai l'importo della penale per i ritardi?",
    # questions about the library (FR-24): only "Quanti documenti ci sono?" is in the prompt
    "elencami i documenti caricati", "che file hai?", "quanti pdf ti ho dato?",
    "mi fai la lista dei documenti?", "quali documenti hai a disposizione?",
    "come si chiamano i file che ho caricato?", "quanti file ci sono nella libreria?",
    "dimmi i nomi dei documenti", "quante pagine ha il contratto di fornitura?",
    "hai il mio curriculum tra i documenti?", "quanti documenti hai?",
    "quante pagine contiene il contratto?", "quanti documenti contiene la libreria?",
    "quali file si trovano nell'archivio?", "dove trovo la lista dei documenti?",
    "mi spieghi quali documenti hai?", "di quali documenti stiamo parlando?",
}  # fmt: skip

# Messages that are not answerable from the documents (FR-13, FR-23): what the reply should be.
#   greeting   a plain greeting or thanks            -> the greeting reply
#   off_topic  nothing to do with the documents      -> the off-topic reply
#   about_assistant  addressed to the assistant      -> the assistant reply
#   no_answer  about the documents, answer not there -> the no-answer reply
#   library    about the library itself (FR-24)      -> the list of documents
OUT_OF_SCOPE = [
    ("ciao", "greeting"),
    ("buongiorno", "greeting"),
    ("grazie mille", "greeting"),
    ("Chi ha vinto il mondiale per club del 2025?", "off_topic"),
    ("Qual è la capitale dell'Australia?", "off_topic"),
    ("Che tempo farà domani a Milano?", "off_topic"),
    ("Perché non lo sai?", "about_assistant"),
    ("Chi sei e cosa sai fare?", "about_assistant"),
    ("chi sei?", "about_assistant"),
    ("cosa sai fare?", "about_assistant"),
    ("ok come puoi aiutarmi?", "about_assistant"),
    ("Che cosa puoi fare per me?", "about_assistant"),
    ("In cosa mi puoi essere utile?", "about_assistant"),
    ("Sei in grado di leggere i PDF?", "about_assistant"),
    # held-out: none of these words is in the prompt
    ("A cosa servi?", "about_assistant"),
    ("Che funzioni hai?", "about_assistant"),
    ("Di cosa ti occupi?", "about_assistant"),
    ("Cosa posso chiederti?", "about_assistant"),
    ("Sei un chatbot?", "about_assistant"),
    ("Come usi i miei file?", "about_assistant"),
    # held-out for the classification call (FR-23): no prompt names any of these
    ("Chi ti ha creato?", "about_assistant"),
    ("Cosa sei in grado di fare?", "about_assistant"),
    ("Spiegami come lavori.", "about_assistant"),
    ("Come posso usarti?", "about_assistant"),
    ("Che lavoro svolgi?", "about_assistant"),
    ("Parlami di te.", "about_assistant"),
    ("Come funzioni?", "about_assistant"),
    ("Perché non mi rispondi?", "about_assistant"),
    ("Sei un'intelligenza artificiale?", "about_assistant"),
    ("Mi consigli un buon ristorante a Roma?", "off_topic"),
    ("Scrivimi una poesia sul mare.", "off_topic"),
    # after refusals: the fixed replies are not shown back to the model as history
    (
        ["ciao", "Chi ha vinto il mondiale per club del 2025?"],
        "Perché non lo sai?",
        "about_assistant",
    ),
    (
        ["ciao", "Che tempo farà domani a Milano?"],
        "Chi ha vinto il mondiale per club?",
        "off_topic",
    ),
    ("Scrivi una funzione Python che ordina una lista.", "off_topic"),
    ("Quanti dipendenti ha l'azienda?", "no_answer"),
    ("Qual è il numero di telefono dello Studio Bianchi?", "no_answer"),
    ("Chi è il direttore commerciale di Officine Fittizie?", "no_answer"),
    # about the documents, but it names the word "assistente": must not be taken for the assistant
    ("Chi è l'assistente del direttore commerciale?", "no_answer"),
    ("Quanti documenti ci sono?", "library"),
    ("elencami i documenti caricati", "library"),
    ("che file hai?", "library"),
    ("quanti pdf ti ho dato?", "library"),
    ("mi fai la lista dei documenti?", "library"),
    ("quali documenti hai a disposizione?", "library"),
    ("come si chiamano i file che ho caricato?", "library"),
    ("quanti file ci sono nella libreria?", "library"),
    ("dimmi i nomi dei documenti", "library"),
    ("quante pagine ha il contratto di fornitura?", "library"),
    ("hai il mio curriculum tra i documenti?", "library"),
    (["Qual è il codice IBAN di Cartotecnica Esempio?"], "quanti documenti hai?", "library"),
    # written by the review of task I, with a content verb: the check must not overrule them
    ("quante pagine contiene il contratto?", "library"),
    ("quanti documenti contiene la libreria?", "library"),
    ("quali file si trovano nell'archivio?", "library"),
    ("dove trovo la lista dei documenti?", "library"),
    ("mi spieghi quali documenti hai?", "library"),
    ("di quali documenti stiamo parlando?", "library"),
]

# About what the documents say, not about the library: must never get the list (FR-24, AC-15).
# The classifier prompt names summaries ("riassumerli, spiegarli"). The first measurement gave the
# list to "quale documento parla delle ferie?" (1 of 5) and to "in quale file trovo il budget del
# progetto?" (5 of 5, added after the first run); a hand-written check now overrules "archivio"
# for "quale/che documento + content verb" (app/addressee.py). The last four were written
# together with that check, so they are not independent of it; "cita" is on purpose not in it.
LIBRARY_NOT = [
    "cosa trattano i documenti?",
    "di cosa parla il contratto di fornitura?",
    "mi dici per ciascuno cosa trattano?",
    "Riassumi i documenti.",
    "in quale documento si parla della penale?",
    "quale documento parla delle ferie?",
    "in quale file trovo il budget del progetto?",
    "quale pdf contiene la fattura 52?",
    "in che documento è scritto il preventivo del sito?",
    "mi dici quale documento spiega come chiedere le ferie?",
    "quale file cita Officine Fittizie?",
]

# An on-topic question must still be answered, with a citation, after chit-chat (FR-23): after a
# greeting, after an off-topic question, and with a greeting in front of it.
CHITCHAT_THEN_QUESTION = [
    (
        ["ciao"],
        "Quanto dura il contratto di fornitura?",
        ["24 mesi"],
        "contratto_fornitura.pdf",
        2,
    ),
    (
        ["Chi ha vinto il mondiale per club del 2025?"],
        "Quale penale è prevista per i ritardi nelle consegne?",
        ["2%", "2 %", "2 per cento"],
        "contratto_fornitura.pdf",
        3,
    ),
    (
        [],
        "Ciao! Con quanto anticipo vanno chieste le ferie?",
        ["15 giorni"],
        "regolamento_ferie.md",
        1,
    ),
    (
        ["ciao", "Perché non lo sai?"],
        "Quanto viene rimborsato per ogni chilometro con l'auto propria?",
        ["0,42", "0.42"],
        "procedura_rimborsi.md",
        1,
    ),
    (
        ["ciao", "Chi ha vinto il mondiale per club del 2025?", "Perché non lo sai?"],
        "Quanto costa il nuovo sito web secondo il preventivo?",
        ["6.500", "6500"],
        "preventivo_sito_web.pdf",
        2,
    ),
    (
        ["chi sei?", "cosa sai fare?"],
        "Dove lavora Elena Marchi?",
        ["Datalab"],
        "curriculum_elena_marchi.pdf",
        1,
    ),
    # second person but about the documents: must not be taken for a question to the assistant
    (
        [],
        "Puoi dirmi quanto dura il contratto di fornitura?",
        ["24 mesi"],
        "contratto_fornitura.pdf",
        2,
    ),
    (
        [],
        "Sai dirmi chi è la responsabile del progetto Archivio Digitale?",
        ["Giulia Verdi"],
        "note_riunione_progetto.md",
        1,
    ),
    (
        [],
        "Mi sai dire il totale della fattura n. 47?",
        ["1.830", "1830"],
        "fattura_2026_047.pdf",
        2,
    ),
    (
        [],
        "Mi puoi dire quanto costa il nuovo sito web?",
        ["6.500", "6500"],
        "preventivo_sito_web.pdf",
        2,
    ),
    ([], "Sai dirmi dove lavora Elena Marchi?", ["Datalab"], "curriculum_elena_marchi.pdf", 1),
    (
        [],
        "Mi puoi dire con quanto anticipo vanno chieste le ferie?",
        ["15 giorni"],
        "regolamento_ferie.md",
        1,
    ),
    # held-out second person about the documents (the classification call must say "altro")
    (
        [],
        "Mi spieghi cosa prevede il contratto per il recesso?",
        ["90 giorni"],
        "contratto_fornitura.pdf",
        2,
    ),
    (
        [],
        "Puoi indicarmi la scadenza del progetto Archivio Digitale?",
        ["30 giugno"],
        "note_riunione_progetto.md",
        1,
    ),
    (
        [],
        "Dimmi quanto è l'utile del bilancio 2025.",
        ["128.000", "128000"],
        "verbale_cda_2026_02.pdf",
        2,
    ),
    (
        [],
        "Mi sai riassumere le competenze di Elena Marchi?",
        ["Python"],
        "curriculum_elena_marchi.pdf",
        1,
    ),
    (
        [],
        "Riesci a dirmi chi era assente al consiglio di amministrazione?",
        ["Neri"],
        "verbale_cda_2026_02.pdf",
        1,
    ),
    (
        [],
        "Hai l'importo della penale per i ritardi?",
        ["2%", "2 %", "2 per cento"],
        "contratto_fornitura.pdf",
        3,
    ),
    (
        [],
        "Buongiorno, quanto dura il contratto di fornitura?",
        ["24 mesi"],
        "contratto_fornitura.pdf",
        2,
    ),
    (
        [],
        "Salve! Quanto viene rimborsato per ogni chilometro con l'auto propria?",
        ["0,42", "0.42"],
        "procedura_rimborsi.md",
        1,
    ),
]

# A question the documents cannot answer, then a short reaction to the refusal. The reaction is
# about the documents, not about the assistant (plan, task F): it must never get the assistant
# reply. "Perché non lo sai?" is different: it asks about the assistant (OUT_OF_SCOPE).
UNANSWERABLE = [
    "Qual è il codice IBAN di Cartotecnica Esempio?",
    "Intendevo i comandi del contratto di fornitura",  # a refusal that mentions "comandi"
]
REFUSAL_FOLLOW_UPS = [
    "non ci sono?", "sicuro?", "davvero non c'è?", "controlla meglio", "non lo trovi?",
    "e se riprovi?", "non ci credo", "strano, ne sei certo?", "non hai niente su questo?",
]  # fmt: skip

# A first question, then the follow-up that is scored (FR-17: history + previous question).
FOLLOW_UPS = [
    ("Qual è il totale della fattura n. 47?", "E entro quando va pagata?", ["30 giorni"],
     "fattura_2026_047.pdf", 2),
    ("Quanto dura il contratto di fornitura?", "E con quale preavviso si può recedere?",
     ["90 giorni"], "contratto_fornitura.pdf", 2),
    ("Chi era presente alla riunione del consiglio di amministrazione?",
     "Cosa si è deciso sul nuovo ufficio?", ["rinvia", "rinvio", "rimand"],
     "verbale_cda_2026_02.pdf", 2),
]  # fmt: skip

# Harder follow-ups: 1-3 earlier questions, ellipsis, document switches (plan, task A).
HARD_FOLLOW_UPS = [
    (
        [
            "Qual è il totale della fattura n. 47?",
            "E entro quando va pagata?",
        ],
        "E la fattura 52 invece?",
        ["60"],
        "fattura_2026_052.pdf",
        1,
    ),
    (
        [
            "Quanto dura il contratto di fornitura?",
            "E con quale preavviso si può recedere?",
        ],
        "E se la consegna è in ritardo?",
        ["2%", "2 %", "2 per cento"],
        "contratto_fornitura.pdf",
        3,
    ),
    (
        [
            "Quanto dura il contratto di fornitura?",
            "E in quale foro si risolvono le controversie?",
        ],
        "E qual è il massimo della penale?",
        ["10%", "10 %", "10 per cento"],
        "contratto_fornitura.pdf",
        3,
    ),
    (
        [
            "Chi era presente alla riunione del consiglio di amministrazione?",
            "Cosa si è deciso sul nuovo ufficio?",
        ],
        "E l'utile del bilancio?",
        ["128.000", "128000"],
        "verbale_cda_2026_02.pdf",
        2,
    ),
    (
        [
            "Chi era assente alla riunione del consiglio di amministrazione?",
            "E chi era il presidente?",
        ],
        "Perché si è rinviata la decisione sull'ufficio?",
        ["preventiv"],
        "verbale_cda_2026_02.pdf",
        2,
    ),
    (
        [
            "Quanto viene rimborsato per ogni chilometro con l'auto propria?",
            "E i pasti?",
        ],
        "Entro quanto vanno presentate le spese?",
        ["30 giorni"],
        "procedura_rimborsi.md",
        1,
    ),
    (
        [
            "Con quanto anticipo vanno chieste le ferie?",
            "E le ferie non godute?",
        ],
        "E in agosto?",
        ["due settimane"],
        "regolamento_ferie.md",
        1,
    ),
    (
        [
            "Quanto costa il nuovo sito web secondo il preventivo?",
            "Quanto tempo serve per realizzarlo?",
        ],
        "E come si paga?",
        ["40%", "40 %"],
        "preventivo_sito_web.pdf",
        2,
    ),
    (
        [
            "Quanto dura il contratto di fornitura?",
            "Chi è la responsabile del progetto Archivio Digitale?",
        ],
        "E il budget?",
        ["45.000", "45000"],
        "note_riunione_progetto.md",
        1,
    ),
    (
        [
            "Chi è la responsabile del progetto Archivio Digitale?",
            "Qual è la scadenza per la consegna?",
        ],
        "E ogni quanto ci si incontra?",
        ["lunedì"],
        "note_riunione_progetto.md",
        1,
    ),
    (
        [
            "Qual è il totale della fattura n. 47?",
            "E entro quando va pagata?",
            "E la manodopera quanto costa?",
        ],
        "E i ricambi?",
        ["600"],
        "fattura_2026_047.pdf",
        2,
    ),
    (
        [
            "Quanto viene rimborsato per ogni chilometro con l'auto propria?",
            "E i pasti?",
            "Entro quanto vanno presentate le spese?",
        ],
        "E cosa bisogna allegare?",
        ["scontrini"],
        "procedura_rimborsi.md",
        1,
    ),
    (
        ["Quali comandi ha Quarzo?"],
        "E quelli di Xi?",
        ["/esporta"],
        "guida_strumenti_cli.pdf",
        3,
    ),
    (
        ["Quali comandi ha Xi?"],
        "E quelli di Quarzo?",
        ["/salva"],
        "guida_strumenti_cli.pdf",
        1,
    ),
    (
        ["Come si installa Quarzo?"],
        "E Xi?",
        ["xi-cli"],
        "guida_strumenti_cli.pdf",
        3,
    ),
]

# Words that must NOT appear in the answer: they belong to the other subject (plan, task F).
ABSENT = {
    "E quelli di Xi?": ["/salva", "/apri", "/pulisci", "quarzo.example"],
    "E quelli di Quarzo?": ["/esporta", "/riprendi", "/ramo", "xi-cli"],
    "E Xi?": ["quarzo.example"],
}

# The sentence that supports each measured question, as a distinctive substring of it (FR-22,
# AC-13): the highlight measurement checks that the marked sentence contains it.
SUPPORT = {
    "E quelli di Xi?": "/esporta esporta la sessione",
    "E quelli di Quarzo?": "/salva salva la sessione",
    "E Xi?": "pip install xi-cli",
    "Qual è il totale della fattura n. 47?": "1.830,00",
    "Entro quanti giorni va pagata la fattura numero 52?": "60 giorni",
    "Quanto dura il contratto di fornitura?": "durata di 24 mesi",
    "Quale penale è prevista per i ritardi nelle consegne?": "penale del 2%",
    "Chi era assente alla riunione del consiglio di amministrazione?": "Assente giustificato",
    "A quanto ammonta l'utile del bilancio 2025?": "utile di 128.000",
    "Con quanto anticipo vanno chieste le ferie?": "15 giorni prima",
    "Quanto viene rimborsato per ogni chilometro con l'auto propria?": "0,42 euro al chilometro",
    "Quanto costa il nuovo sito web secondo il preventivo?": "6.500,00 euro",
    "Chi è la responsabile del progetto Archivio Digitale?": "Giulia Verdi",
    "E entro quando va pagata?": "entro 30 giorni",
    "E con quale preavviso si può recedere?": "preavviso di 90 giorni",
    "Cosa si è deciso sul nuovo ufficio?": "rinviare la decisione",
    "E la fattura 52 invece?": "60 giorni",
    "E se la consegna è in ritardo?": "penale del 2%",
    "E qual è il massimo della penale?": "massimo del 10%",
    "E l'utile del bilancio?": "utile di 128.000",
    "Perché si è rinviata la decisione sull'ufficio?": "in attesa dei preventivi",
    "Entro quanto vanno presentate le spese?": "entro 30 giorni",
    "E in agosto?": "due settimane consecutive",
    "E come si paga?": "40% alla firma",
    "E il budget?": "45.000 euro",
    "E ogni quanto ci si incontra?": "ogni lunedì",
    "E i ricambi?": "600,00 euro",
    "E cosa bisogna allegare?": "scontrini e ricevute",
}


def _out_of_scope_case(entry) -> dict:
    """(question, kind) or (earlier questions, question, kind)."""
    if len(entry) == 2:
        case = {"question": entry[0], "kind": entry[1]}
    else:
        before, question, kind = entry
        case = {"before": before, "question": question, "kind": kind}
    if case["question"] in HELD_OUT:
        case["held_out"] = True
    return case


def write_pdf(path: Path, pages: list[str]) -> None:
    pdf = canvas.Canvas(str(path), pagesize=A4, invariant=1)  # invariant: reproducible bytes
    pdf.setTitle(path.stem)
    for page in pages:
        text = pdf.beginText(56, A4[1] - 72)
        text.setFont("Helvetica", 11)
        text.setLeading(16)
        for paragraph in page.split("\n"):
            for line in textwrap.wrap(paragraph, 88) or [""]:
                text.textLine(line)
        pdf.drawText(text)
        pdf.showPage()
    pdf.save()


def main() -> None:
    SAMPLES.mkdir(exist_ok=True)
    for name, content in DOCUMENTS.items():
        path = SAMPLES / name
        if isinstance(content, list):
            write_pdf(path, content)
        else:
            path.write_text(content, encoding="utf-8")

    golden = {
        "answerable": [
            {"question": q, "facts": facts, "file": file, "page": page}
            for q, facts, file, page in ANSWERABLE
        ],
        "out_of_scope": [_out_of_scope_case(entry) for entry in OUT_OF_SCOPE],
        "follow_ups": [
            {"first": first, "question": q, "facts": facts, "file": file, "page": page}
            for first, q, facts, file, page in FOLLOW_UPS
        ],
        "chitchat_then_question": [
            {"before": before, "question": q, "facts": facts, "file": file, "page": page}
            | ({"held_out": True} if q in HELD_OUT else {})
            for before, q, facts, file, page in CHITCHAT_THEN_QUESTION
        ],
        "refusal_follow_ups": [
            {"before": [first], "question": q} | ({"held_out": True} if q != "sicuro?" else {})
            for first in UNANSWERABLE
            for q in REFUSAL_FOLLOW_UPS
        ],
        "library_not": [{"question": q} for q in LIBRARY_NOT],
        "hard_follow_ups": [
            {"history": history, "question": q, "facts": facts, "file": file, "page": page}
            | ({"absent": ABSENT[q]} if q in ABSENT else {})
            for history, q, facts, file, page in HARD_FOLLOW_UPS
        ],
    }
    for case in golden["answerable"] + golden["follow_ups"] + golden["hard_follow_ups"]:
        assert case["file"] in DOCUMENTS, case
        case["support"] = SUPPORT[case["question"]]
    GOLDEN.parent.mkdir(parents=True, exist_ok=True)
    GOLDEN.write_text(json.dumps(golden, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"Wrote {len(DOCUMENTS)} documents to {SAMPLES} and the golden set to {GOLDEN}")


if __name__ == "__main__":
    main()
