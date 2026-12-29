# EcoTurni per AMIA Verona — Proposta Strategica e Commerciale

**L'assistente civico AI "Zero-App" su WhatsApp e Telegram per il nuovo Porta a Porta e la gestione dei bidoni condominiali.**

> *Documento destinato a Direzione Generale, Area Comunicazione & Marketing, Responsabili Servizi Territoriali / Porta a Porta e Ufficio Acquisti di AMIA Verona.*

---

## 1. Executive Summary

La transizione al nuovo modello di raccolta porta a porta e l'adozione dei bidoni condominiali nelle Circoscrizioni di Verona (1ª–8ª Circoscrizione attive sul servizio AMIA) rappresentano un salto di qualità ambientale per la città. La sfida più delicata non è logistica, ma di **ultimo miglio comunicativo**: accompagnare ogni giorno cittadini, famiglie e condomini nella corretta esposizione e separazione dei rifiuti, senza aumentare il carico sul Numero Verde e sull'Ecosportello.

**EcoTurni per AMIA** porta il servizio direttamente dove i cittadini sono già attivi ogni giorno — **WhatsApp e Telegram** — senza richiedere il download di nuove app, registrazioni o password. Grazie alla combinazione tra **Intelligenza Artificiale ancorata ai soli documenti ufficiali AMIA** e **motore di rotazione deterministico**, la piattaforma trasforma dubbi ripetitivi e attriti condominiali in un servizio digitale attivo 24/7, misurabile e nativamente rispettoso della privacy.

**Asset già operativi oggi nel prototipo:**
- Stradario e zone porta a porta indicizzati con **755 voci mappate** (**693 vie/HUB + 62 località/quartieri/frazioni**) su tutte le **8 Circoscrizioni** attive: **1ª (52), 2ª (3), 3ª (5), 4ª (128), 5ª (235, incl. ZAI), 6ª (174), 7ª (138) e 8ª (20)**.
- Regolamento differenziata strutturato e verificato (`is_verified = 1`), consultabile sia in modalità sintetica sia integrale.
- Motore multi-condominio, multi-scala e multi-comune già verificato da **120 test automatizzati** (104 test Worker + 16 test Go con race detector).

---

## 2. Il Problema Reale: Cittadini, Condomini e AMIA

| Stakeholder | Criticità quotidiane | Impatto operativo ed economico |
|---|---|---|
| **AMIA (Customer Care & Territorio)** | Picchi di richieste ripetitive su giorni di ritiro per singola via, orari delle Isole Ecologiche, Ecomobile, ritiro ingombranti, tessere e dotazioni. | Aumento del carico su Numero Verde ed Ecosportello; costi di contatto ripetuto elevati. |
| **Squadre di Raccolta** | Esposizione errata per frazione/giorno o sacchi non conformi nei bidoni condominiali. | Mancati ritiri, rientri aggiuntivi, peggioramento della qualità delle frazioni differenziate. |
| **Condomini & Amministratori** | Incertezza su "a chi tocca oggi esporre il bidone", assenze non coperte, scambi informali persi nelle chat, tensioni tra vicini. | Rischio di mancato conferimento, cattiva gestione dei bidoni comuni e possibili sanzioni condominiali. |
| **Cittadini** | Scarsa propensione a scaricare e aggiornare l'ennesima app comunale solo per consultare un calendario PDF o un dizionario rifiuti. | Abbandono rapido degli strumenti digitali tradizionali e ritorno alla telefonata o all'errore. |

---

## 3. La Soluzione: Cosa Fa EcoTurni per AMIA

### 3.1 Assistente AI "Dove lo butto?" 24/7 (Testo e Foto)
Il cittadino scrive in linguaggio naturale (o invia la **foto del rifiuto**) su WhatsApp o Telegram e riceve una risposta chiara, immediata e coerente con il **regolamento ufficiale verificato AMIA**: frazione corretta, errori comuni da evitare, indicazioni su Isole Ecologiche, Ecomobile, Ecosportello, conferimenti dedicati (RAEE, sfalci, ingombranti), tessera e modalità di esposizione.

### 3.2 Stradario & Località Porta a Porta Istantanei (755 Voci Già Mappate)
Chiedendo *"Quando passa la raccolta in via...?"* o *"a Montorio / San Massimo / Valpantena / Parona / ZAI?"* (anche con abbreviazioni come `v.le`, `c.so`, `l.go`), il bot interroga l'indice (**755 voci**: 693 vie/HUB + 62 località/quartieri/frazioni su **tutte le 8 Circoscrizioni**, inclusi i 5 calendari PaP integrale 2026 con turno estivo/ordinario, 5ª ZAI e 1ª Ansa Adige/Piazza Erbe UND) e restituisce subito circoscrizione, zona e calendario esatto.

### 3.3 Gestione Automatica dei Turni dei Bidoni Condominiali
Aggiunto al gruppo WhatsApp o Telegram di una scala/condominio, EcoTurni azzera l'onere gestionale:
- **Censimento guidato per nuclei familiari:** coppie e famiglie condividono **1 solo turno a rotazione**; proprietari non residenti o esentati vengono esclusi; i condomini non presenti in chat possono essere inseriti manualmente (`/nuclei aggiungi`).
- **Rotazione equa deterministica:** le date e le assegnazioni non sono mai "inventate" dall'AI ma generate da un motore algoritmico (supporto settimane ISO pari/dispari, festività e importazione 1:1 di calendari condominiali esistenti).
- **Scambi turno atomici:** gestione naturale delle sostituzioni tra settimane diverse con conferma esplicita e storico tracciato.
- **Promemoria e conferma (`/fatto`):** avvisi automatici all'orario scelto dal condominio e chiusura del turno già dalla sera precedente (dalle 16:00).
- **Bacheca digitale e stampa PDF + iCal (`.ics`):** pagina web firmata (riservata al solo gruppo) pronta per la stampa in androne e feed standard abbonabile su Google Calendar / Apple Calendar con promemoria serale automatico.

### 3.4 Educazione Civica e Gamification (`/riepilogo`)
A fine anno (e su richiesta), ogni utente può visualizzare il proprio **riepilogo personalizzato** (*"Com'è andato il tuo anno nella differenziata"*): turni svolti, frazione più gestita, scambi conclusi e badge civico, rafforzando il senso di appartenenza e la partecipazione attiva.

### 3.5 Osservatorio Analytics Anonimo (Zero-PII) per AMIA
La dashboard direzionale separata consente di monitorare in modo **aggregato e pseudo-anonimizzato** (senza nomi, numeri di telefono o contenuti di chat):
- **Dubbi più frequenti dei cittadini** e picchi stagionali (utili per mirare campagne informative).
- **Tasso di completamento dei turni** condominiali e ricorso agli scambi.
- **Volumi e tempi di risposta** per canale (WhatsApp / Telegram) e stato del servizio.
- **Esportazione CSV/JSON** dei rollup mensili permanenti e degli snapshot annuali.

---

## 4. Confronto: App Comunale Tradizionale vs EcoTurni per AMIA

| Criterio | App Comunale Tradizionale | EcoTurni per AMIA |
|---|---|---|
| **Adozione da parte del cittadino** | Bassa frizione solo per utenti motivati; richiede download, spazio su smartphone e login. | **Zero-App:** vive su WhatsApp e Telegram, già installati e usati quotidianamente. |
| **Aggiornamento regolamenti e stradario** | Rilascio nuove versioni app o revisione PDF statici che restano obsoleti sui telefoni. | **Immediato lato server:** una sola modifica nella base conoscenza aggiorna tutti i cittadini in tempo reale. |
| **Coordinamento tra condomini** | Assente (solo informazione individuale, nessun turno o scambio). | **Nativo:** nuclei familiari, turni condivisi, scambi atomici, calendario stampabile e `.ics`. |
| **Interazione su rifiuti ambigui** | Ricerca manuale per parola chiave esatta nel dizionario. | **Linguaggio naturale + foto:** l'AI riconosce anche immagini di imballaggi e domande colloquiali. |
| **Privacy e trasparenza** | Spesso richiede profilazione o email/telefono per l'account. | **Privacy-by-Design:** isolamento multi-tenant, chat private cieche ai dati condominiali, analytics Zero-PII. |
| **Scalabilità e costi di esercizio** | Costi fissi elevati per manutenzione iOS/Android e store review. | **Serverless Edge:** unica codebase per tutti i canali, costi marginali contenuti ed estensibile multi-comune. |

---

## 5. Valore Misurabile e KPI da Validare nel Pilota

> *Per trasparenza commerciale, i KPI riportati di seguito non rappresentano stime garantite né dati storici consuntivati, ma le metriche oggettive proposte per misurare il successo durante il pilota controllato.*

| Obiettivo | KPI di Misurazione nel Pilota | Fonte Dato |
|---|---|---|
| **Alleggerimento Customer Care** | Variazione percentuale delle richieste ripetitive (calendari vie, orari Isole, dubbi frazioni) gestite in self-service dal bot rispetto al baseline Numero Verde / Ecosportello. | Dashboard analytics anonima EcoTurni + report periodico AMIA |
| **Qualità della Raccolta** | Variazione delle non conformità / mancate esposizioni nei condomini aderenti rispetto al trimestre precedente e rispetto a un campione di controllo. | Rilevazioni territoriali AMIA |
| **Adozione Condominiale** | % di condomini pilota attivi a 30/60/90 giorni, numero medio di nuclei familiari censiti per gruppo e % di interazioni in linguaggio naturale andate a buon fine. | Rollup mensili anonimi EcoTurni |
| **Affidabilità Operativa** | % di turni confermati con `/fatto`, tempo mediano/p95 di risposta AI e uptime del servizio. | Telemetria `/health` e analytics sistema |
| **Soddisfazione Cittadini** | Indice di gradimento post-pilota (survey anonima inviata al termine dei 90 giorni ai referenti condominiali). | Questionario di chiusura pilota |

---

## 6. Modelli di Adozione e Proposta Commerciale

| Opzione | Target e Perimetro | Cosa Include | Tempistiche Indicative |
|---|---|---|---|
| **Opzione A — Pilota Controllato (90 giorni)** | 20–50 condomini volontari in 1–2 Circoscrizioni coinvolte nel nuovo Porta a Porta. | Attivazione assistita gruppi, base conoscenza AMIA + 755 voci (1ª–8ª Circoscrizione), supporto diretto agli amministratori, dashboard KPI anonima e report finale esecutivo. | Go-live in ~2 settimane |
| **Opzione B — White-Label "Assistente AMIA"** | Intera città di Verona (tutte le Circoscrizioni). | Brandizzazione AMIA, integrazione **WhatsApp Business Cloud API ufficiali di Meta**, canale Telegram, portale web/iCal personalizzato, sync programmato calendari/stradario e SLA operativo chiavi in mano. | 6–10 settimane post-pilota |
| **Opzione C — Piattaforma Multi-Comune / Provincia** | AMIA + Comuni serviti dal gruppo / bacino provinciale. | Architettura nativamente multi-tenant e multi-comune, regolamenti e stradari isolati per singolo Comune, reporting aggregato per ente e governance centralizzata. | Pianificazione a lotti |

*La quotazione economica puntuale (setup, canone annuo per fascia di utenze/condomini e SLA) viene definita congiuntamente al termine del dimensionamento del pilota (volumi stimati Meta WhatsApp Business API, hosting UE e integrazioni richieste).*

---

## 7. Roadmap di Adozione

```mermaid
flowchart LR
  P1["Fase 1: Pilota 90gg (20-50 condomini, KPI & feedback)"] --> P2["Fase 2: Estensione PaP (1a-8a Circoscrizione, tuning contenuti)"]
  P2 --> P3["Fase 3: Rollout Cittadino (Brand AMIA + Meta Cloud API)"]
  P3 --> P4["Fase 4: Integrazione & Scalabilita (Sync stradario, portale, multi-comune)"]
```

---

## 8. FAQ per Direzione, DPO e Amministratori di Condominio

**Il bot può "inventare" date di ritiro o regole non conformi al regolamento AMIA?**  
No sulle date: il calendario dei turni e il feed `.ics` sono generati al 100% da un motore deterministico. Per le domande sulla differenziata, l'AI riceve in contesto i soli documenti ufficiali contrassegnati come verificati (`is_verified = 1`) e lo stradario AMIA, con separazione crittografica e logica tra istruzioni di sistema e testo utente (anti prompt injection).

**In produzione userà un bridge non ufficiale o le API ufficiali di WhatsApp?**  
Il prototipo dimostrativo gira oggi a costo zero tramite un adapter Go (`whatsmeow`) utile per validazioni rapide e gruppi pilota interni. Grazie al disaccoppiamento totale dei canali (`ChannelAdapter`), la messa in produzione enterprise per AMIA prevede il passaggio trasparente alle **WhatsApp Business Cloud API ufficiali di Meta**, mantenendo invariata l'intera logica applicativa, i dati e la sicurezza.

**Come viene gestita la privacy (GDPR) dei cittadini e dei condomini?**  
I gruppi sono strettamente isolati tra loro (nessun condominio vede dati di un altro). In chat privata il bot non espone mai nomi di gruppi, nuclei o turni altrui. Le statistiche sono pseudo-anonimizzate con salt crittografico dedicato e non archiviano testo dei messaggi, numeri di telefono né nomi. I dettagli tecnici sono documentati in [ARCHITECTURE_EXECUTIVE.md](ARCHITECTURE_EXECUTIVE.md).

**È facile per un amministratore di condominio aderire senza formazione tecnica?**  
Sì: basta inserire il bot nel gruppo esistente (o condividere il link di invito), inviare il calendario del proprio condominio e confermare. Una guida rapida in italiano per i residenti è già pronta in [USER_GUIDE.md](USER_GUIDE.md).

**C'è rischio di lock-in tecnologico?**  
No: la soluzione adotta standard aperti (SQL standard, JSON, RFC 5545 iCalendar `.ics`, REST/webhook firmati HMAC-SHA256, OpenTofu/Terraform per infrastruttura come codice) ed è pienamente documentata.

---

*Presentazione esecutiva interattiva offline (10 slide, esportabile in PDF 16:9): [amia-presentation-deck.html](amia-presentation-deck.html).*  
*Per l'approfondimento tecnico, architetturale e di conformità GDPR/Sicurezza rivolto a IT e DPO: [ARCHITECTURE_EXECUTIVE.md](ARCHITECTURE_EXECUTIVE.md).*
