# EcoTurni Bot — Guida Utente (Italiano)

EcoTurni aiuta il tuo condominio a gestire **turni dei bidoni** e **raccolta differenziata** in automatico, sia su **Telegram** sia su **WhatsApp**, rispettando la privacy di ogni gruppo e di ogni utente.

---

## 1. Utilizzo nel Gruppo Condominiale

Nei gruppi EcoTurni interviene **solo quando chiamato** (con `@menzione`, rispondendo a un suo messaggio, o usando un comando `/`): le conversazioni normali restano private.

### Avvio e Censimento
- **Aggiungi il bot al gruppo** (oppure scrivi `/inizia`).
- Ogni membro indica se partecipa ai turni ed eventuali coinquilini/familiari (es. _"@EcoTurni io e Giulia stiamo nello stesso appartamento, facciamo un turno unico"_).
- Per aggiungere o rimuovere condomini non presenti nel gruppo:
  - `/nuclei` — elenco dei nuclei attivi e stato del censimento.
  - `/nuclei aggiungi <nome>` — aggiunge un nucleo esterno alla rotazione.
  - `/nuclei rimuovi <nome>` — esclude un nucleo dalla rotazione futura.

### Calendario, Turni e Promemoria
- Invia **foto o PDF** del calendario comunale (o descrivilo in testo) per configurare giorni, frazioni e regole bisettimanali.
- Se hai già un calendario condominiale dei turni, puoi importarlo con `/importa` (copia 1:1 senza alterare l'ordine).
- **Conferma obbligatoria:** ogni modifica al calendario, al comune o al regolamento chiede conferma (`/confermo` oppure `/annulla`). Le conferme scadono dopo **30 minuti**.
- `/oggi` — turno di oggi.
- `/prossimi` — prossimi 10 turni.
- `/mio` — il tuo prossimo turno.
- `/fatto` — segna il turno come completato (valido anche dalla sera prima, ore **16:00** locali).
- `/calendario` — link firmato alla pagina web stampabile PDF e al feed **iCal (`.ics`)** abbonabile su Google/Apple Calendar *(accessibile solo ai membri del gruppo)*.
- `/promemoria HH:MM` — imposta l'orario del promemoria giornaliero nel gruppo (es. `/promemoria 20:00`).

### Scambio Turni
- `/scambio [nome]` oppure linguaggio naturale (es. _"@EcoTurni la prossima settimana sono via, posso scambiare con Luca?"_).
- Lo scambio avviene tra **settimane diverse** ed è registrato in modo atomico solo quando l'altro nucleo accetta.

### Raccolta Differenziata & Regolamento
- `/dove <oggetto o via>` oppure **foto dell'oggetto** — indica in quale bidone conferirlo o i giorni di passaggio porta a porta nella via.
- `/regolamento` — mostra la versione **sintetica** del regolamento comunale.
- `/regolamento completo` — mostra il regolamento integrale.

---

## 2. Utilizzo in Chat Privata (DM)

Per proteggere la privacy, in chat diretta EcoTurni **non rivela mai** nomi di condomini, gruppi configurati, partecipanti o turni.

Puoi però usare la chat privata per:
- Chiedere **dove buttare un rifiuto** (testo o foto) o verificare lo **stradario porta a porta**.
- Impostare o cambiare il tuo comune personale con `/comune <Nome>` (es. `/comune Verona`) oppure `/comune reset`.
- Consultare `/regolamento` o `/regolamento completo` del tuo comune.
- Vedere il tuo `/riepilogo` (o `/riepilogo 2026`).

---

## 3. Comandi Amministratore (solo account autorizzati in DM)

- `/admin` — genera un **link monouso** per aprire la dashboard analytics anonima (`/admin/analytics`).
- `/wa` — genera un **link monouso** per gestire il pairing di **WhatsApp Bridge** (`/admin/whatsapp`, QR SVG isolato o codice 8 cifre, zero QR nei log).
