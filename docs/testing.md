# Checklist di verifica

## Phase 2c: coda offline

1. Su iPhone e iPad, in Safari e nella PWA, accedi online, apri un EPUB e crea un’evidenziazione con nota. Attendi la sincronizzazione e verifica che libro, elenco e posizione siano disponibili.
2. Attiva la modalità aereo e riapri la PWA. Apri il libro già scaricato, verifica le evidenziazioni locali e riprendi la lettura. Per un libro non scaricato deve comparire un messaggio comprensibile.
3. Offline crea, modifica, rimuovi e ripristina evidenziazioni. Verifica il disegno immediato, il contatore della coda e il segno sulle voci in attesa. Chiudi completamente la PWA e riaprila ancora offline.
4. Crea e rimuovi la stessa evidenziazione prima di tornare online. Verifica che non arrivi al cloud. Prova anche Annulla dopo la rimozione e controlla che resti un solo elemento.
5. Sfoglia più pagine offline. Riapri il libro e verifica l’ultima posizione. Riattiva la rete e attendi **Modifiche sincronizzate**, poi controlla su iPad con **Aggiorna** evidenziazioni, note e progresso.
6. Modifica la stessa evidenziazione su due dispositivi, uno offline. Dopo la riconnessione deve restare la versione con `updated_at` più recente.
7. In **Diagnostica** controlla attese, fallite, ultimo svuotamento, errore e stato online. Prova **Svuota ora** e **Copia diagnostica**. Gli errori permanenti devono restare segnati come falliti.

## Phase 2b: indice laterale

1. Su iPhone e iPad, in Safari e nella PWA, scorri verso destra partendo dai primi 28 px a sinistra. Il pannello Indice deve aprirsi dopo uno swipe orizzontale di oltre 60 px.
2. Verifica che tap e swipe nel resto della pagina continuino a cambiare pagina. Selezione, pressione lunga e tocco sulle evidenziazioni devono restare disponibili.
3. Apri **Indice** dai controlli. Verifica rientri delle sottovoci, tema, dimensione del testo e percentuali quando le posizioni sono pronte. La voce corrente deve essere evidenziata e portata in vista.
4. Tocca una sottovoce con ancora. Il pannello deve chiudersi e il lettore deve raggiungere il brano. Riapri l’indice e verifica la voce corrente.
5. Chiudi con X, con un tocco sullo sfondo e con uno swipe a sinistra sul pannello. Verifica anche l’orientamento orizzontale e l’opzione di sistema per ridurre il movimento.
6. Apri un EPUB senza indice. Deve comparire **Indice non disponibile per questo libro**. In Diagnostica e in Copia diagnostica verifica numero di voci, capitolo corrente ed eventuale errore.

## Phase 2b: pallino Rimuovi

1. Su iPhone Safari e PWA installata, tocca direttamente il testo evidenziato, anche su righe diverse. Deve aprirsi la barra con i quattro colori e il pallino **Rimuovi evidenziazione** senza cambiare pagina.
2. Tocca il pallino. Il segno deve sparire e il toast deve offrire **Annulla** per sei secondi. Tocca **Annulla** e verifica che testo, colore e nota siano ripristinati.
3. Rimuovi un’altra evidenziazione con nota dal pannello Modifica o dall’elenco. Verifica il messaggio **Evidenziazione e nota rimosse** e l’assenza dall’elenco.
4. Su iPad apri lo stesso libro e premi **Aggiorna**. Verifica la rimozione e, ripetendo il test con Annulla, il ripristino dopo la sincronizzazione.
5. Seleziona testo nuovo e verifica che il pallino non compaia. Seleziona testo dentro un’evidenziazione esistente e verifica che il pallino agisca su quella voce.
6. Disattiva la rete e prova a rimuovere. Deve comparire **Sei offline: modifica non salvata** e il segno deve restare visibile.

## Phase 2b: elenco, modifica, cancellazione e sincronizzazione

1. Su iPhone e iPad, apri lo stesso libro online: il pulsante **Evidenziazioni** mostra il conteggio e apre un pannello a tutta altezza. Verifica pallino colore, testo massimo tre righe, nota e percentuale; le voci seguono la posizione nel libro.
2. Tocca una voce: il pannello si chiude, il lettore salta al brano e mostra brevemente testo e nota. Prova **Modifica** dal pannello e dall’etichetta nel testo; cambia nota e colore, salva e verifica che il nuovo colore si veda subito.
3. Elimina una voce. Deve sparire dall’elenco e dalla pagina; entro sei secondi tocca **Annulla** e verifica che venga ripristinata. Verifica anche l’eliminazione definitiva dopo la scadenza dell’annullamento.
4. Crea un’evidenziazione su iPhone e tocca **Aggiorna** su iPad: deve apparire. Modificala o cancellala sul secondo dispositivo, poi aggiorna il primo; testo, colore, nota e cancellazione devono convergere secondo `updated_at`.
5. Lascia aperto il pannello di modifica su un dispositivo e modifica la stessa riga dall’altro. L’aggiornamento remoto non deve sovrascrivere il testo digitato nel pannello; dopo Salva/Annulla deve applicarsi la versione più recente.
6. Verifica la sincronizzazione al rientro dell’app in primo piano, al focus e quando la rete torna online; ripeti rapidamente **Aggiorna** e controlla che non partano richieste parallele ravvicinate.
7. Offline, prova modifica, eliminazione e ripristino: compare **Sei offline: modifica non salvata** e lo stato locale resta invariato. Riattiva la rete e sincronizza.
8. In **Diagnostica**, controlla ultimo sync, conteggi nuove/modificate/cancellate e ultimo errore. Ripeti in Safari e nella PWA installata su entrambi i dispositivi.

La coda offline è prevista per Phase 2c.

## Phase 2a: creazione e visualizzazione evidenziazioni

1. Su iPhone Safari e PWA installata, apri un libro online e attiva selezione con pressione lunga. Verifica che parola, caret e maniglie native iOS restino invariati.
2. Seleziona un testo di più righe: la barra nel documento reader deve apparire sopra la selezione, o sotto quando manca spazio, entro lo schermo e i margini sicuri. Prova giallo, verde, azzurro e rosa. Toccare la barra non deve cambiare pagina.
3. Dopo ogni salvataggio, la selezione deve sparire e l’evidenziazione deve restare leggibile nei temi chiaro, seppia e scuro. Cambia sezione e torna al brano: il segno deve rimanere.
4. Seleziona testo e tocca **Nota**: verifica textarea italiana con dettatura iOS disponibile, selettore colore, **Salva** e **Annulla**. La nota deve apparire al tocco sull’evidenziazione.
5. In Supabase `highlights`, verifica `book_id`, `cfi_range`, `text_excerpt`, `color`, `note` e RLS. Chiudi e riapri il libro: le evidenziazioni non eliminate devono comparire.
6. Disattiva la rete e prova a salvare: deve apparire **Sei offline: evidenziazione non salvata** e la selezione deve restare. Riattiva la rete, riprova e verifica il salvataggio.
7. Dopo aver creato evidenziazioni, prova tap nel terzo sinistro, destro e al centro, oltre a swipe in entrambe le direzioni. Devono continuare a navigare normalmente; i tocchi sulla barra non devono attivare le zone pagina.
8. La modifica, cancellazione e coda offline sono fuori dalla fase 2a.

## Phase 2a: verifica CSS Custom Highlight su iPhone

1. Su iPhone Safari e PWA installata, apri un libro con evidenziazioni già salvate. Verifica che il testo evidenziato sia continuo anche su selezioni di più righe.
2. Usa A+ e A−, cambia tema tra chiaro, seppia e scuro, ruota il dispositivo e cambia pagina/sezione. Le evidenziazioni devono seguire il testo senza spostarsi.
3. Tieni premuto per selezionare una parola sia sopra sia accanto a evidenziazioni esistenti: selezione, caret e maniglie native devono continuare a funzionare.
4. Tocca un’evidenziazione: deve apparire l’etichetta con testo e nota, senza cambiare pagina o aprire/chiudere i controlli. Tocca invece il testo fuori da un’evidenziazione nei tre terzi per verificare la normale navigazione.
5. In **Diagnostica**, controlla la riga **Evidenziazioni**: API `CSS.highlights`, Range creati/falliti e gruppi registrati per colore devono essere coerenti con il libro e la sezione.

## Phase 1d: selezione parola con pressione lunga

1. In modalità pagine, senza premere **Selezione testo**, tieni premuto al centro di una parola. La parola sotto il dito deve essere selezionata e deve comparire la piccola etichetta **Selezione attiva**, non il banner rosso.
2. Tieni premuto su spaziatura, margini o controlli: non deve attivarsi una selezione.
3. Tocca fuori dalla parola selezionata: la selezione deve svuotarsi e la modalità automatica deve terminare. Il pulsante manuale **Selezione testo** deve continuare a funzionare.
4. In Diagnostica controlla coordinate schermo/iframe, parola ed esito della pressione lunga. Verifica la riga **Pressione lunga**; le maniglie native iOS vanno verificate a mano.
5. Ripeti in verticale e in orizzontale, poi verifica che i normali tap di zona e swipe continuino a navigare come prima.

## Phase 1d: percentuale di avanzamento

1. Apri un libro che ha già un progresso salvato maggiore di zero. Prima che il calcolo delle locations finisca, la percentuale remota deve apparire subito e non deve mai mostrare `0%`.
2. Apri Diagnostica durante il caricamento e verifica **Locations pronte**, percentuale mostrata e origine (`remota` o `calcolata`). Dopo la generazione, la percentuale deve riflettere il CFI corrente.
3. Chiudi il lettore prima che le locations siano pronte: il CFI può aggiornarsi, ma la percentuale remota esistente deve restare invariata.

## Correzione urgente del lettore (Phase 1c)

1. Apri un EPUB: deve apparire la prima pagina anche mentre la percentuale viene calcolata in background.
2. Attendi più di 8 secondi in un caricamento lento: deve apparire il pannello diagnostico con fasi e tempi; prova **Copia diagnostica**.
3. Se una fase resta bloccata per 15 secondi, il pannello deve indicare il nome della fase, offrire **Riprova** e permettere di copiare la diagnostica.
4. Ripristina un progresso valido da altro dispositivo; poi, se possibile, prova un CFI non valido: il libro deve partire dall’inizio senza bloccarsi.
5. Durante la lettura attendi oltre un minuto: il lettore deve restare aperto. Prova zone di tocco, swipe, barre, temi e pinch zoom.

## Navigazione e diagnostica del lettore

1. Apri un EPUB e usa il pulsante **•••** in basso a destra: barra e intestazione devono comparire. Aprilo e chiudilo più volte.
2. Prova **Indice**, A−, A+, **Tema**, **Diagnostica** e **Chiudi**. Le opzioni devono rispondere e i temi devono cambiare.
3. Tocca il terzo sinistro/destra e il centro della pagina; ripeti con swipe orizzontale. Tieni premuto sul testo: la selezione non deve diventare un cambio pagina.
4. Con la pagina del libro attiva, prova freccia destra/sinistra, Spazio e Pagina su/giù. I tasti devono cambiare pagina.
5. In **Diagnostica**, controlla le dimensioni dello stage e dell’iframe, CFI/sezione/percentuale, locations, esito next/prev e contatori pointer/tastiera. **Copia diagnostica** deve copiare il riepilogo.
6. Con un EPUB che inizia con una copertina immagine, verifica che l’immagine resti contenuta e che la pagina successiva sia raggiungibile con tutti i metodi sopra.
7. Ripeti pinch zoom e doppio tocco: lo zoom deve restare bloccato.

## Versione build, aggiornamento PWA e gesti iOS

1. In fondo alla libreria e nel pannello **Diagnostica** confronta la versione build mostrata.
2. Pubblica un nuovo commit e riapri l’app. Se disponibile, deve apparire **Aggiornamento disponibile** con il pulsante **Ricarica**; dopo averlo premuto la nuova build deve apparire.
3. Su iPhone, controlla la versione nella PWA installata, chiudila del tutto e riaprila dopo il deploy; verifica la versione aggiornata.
4. In Diagnostica confronta separatamente i contatori touch/pointer del documento padre e dell’iframe epub.js; prova tap, swipe e cancellazione del gesto.
5. Verifica che l’ultimo evento riporti tipo e coordinate; touchend deve poter cambiare pagina anche quando pointerup viene cancellato.
6. Su desktop prova frecce, Spazio e Pagina su/giù. Il cambio pagina deve avvenire con next/prev senza scorrimento orizzontale nativo.
7. Attiva **Selezione testo** e verifica che il banner mostri **Tieni premuto su una parola.** Tieni premuto su una parola nell’EPUB: deve comparire la selezione nativa iOS. Esci dalla modalità e verifica che il foglio `mundaneum-reader-selection` venga rimosso; cambia sezione mentre è attiva e verifica che la nuova sezione abbia il foglio.
8. Fuori dalla modalità selezione, tieni premuto sul paragrafo di stato e sul lettore: non deve apparire selezione o menu iOS. Verifica che i campi di testo siano ancora modificabili e il menu tema si apra.
9. Nel pannello **Diagnostica**, controlla la riga **Selezione** dopo una pressione lunga: deve riportare contatore per sezione e del documento padre, lunghezza, stato collassato, ora e stili calcolati dell’elemento sotto il tocco. **Copia diagnostica** deve includere la stessa riga.
10. Premi **Test selezione**: il pannello deve selezionare la prima parola visibile via Range e mostrare testo iframe, `isCollapsed`, `rangeCount`, selezione del documento padre e conteggio `selectionchange` dopo 700 ms. È riuscito se il testo iframe non è vuoto anche quando l’evento non scatta.
11. Mentre la modalità selezione è attiva, verifica che la riga **Ultimo testo selezionato nell’iframe** si aggiorni ogni mezzo secondo e riporti al massimo 60 caratteri.

## Diagnostica navigazione iPhone

1. Apri il libro aggiornato e **Diagnostica**, poi chiudi il pannello prima di toccare il testo.
2. Tocca al centro, nei due terzi laterali e fai swipe in entrambe le direzioni. Riapri Diagnostica e verifica che la cronologia riporti sorgente, coordinate, zona, elemento colpito, chiamata next/prev, esito e CFI/sezione prima e dopo.
3. L'elemento del touchstart dovrebbe essere il frame o il contenuto EPUB. Se riporta un altro elemento, annotalo: potrebbe intercettare il gesto.
4. Premi **Test pagina avanti** e **Test pagina indietro**. Se la promise si risolve ma CFI/sezione non cambiano, il problema è nel motore/layout EPUB; se i test funzionano ma i tap non compaiono o non chiamano next/prev, è nel percorso del gesto.
5. Verifica che le ultime 15 azioni siano conservate e prova la pressione lunga sul testo per assicurarti che la selezione resti possibile.

## Eventi touch per sezione EPUB

1. Chiudi il pannello Diagnostica e tocca il testo in una pagina, poi fai uno swipe a sinistra e uno a destra. Per due secondi appare il punto con la classificazione del gesto.
2. Riapri Diagnostica. Per ogni `iframe sezione N` verifica `hook`, `listener agganciati`, contatori DOM ed eventi touch riemessi dalla rendition. Al touchstart, `Elemento al touchstart` deve identificare l'elemento sotto il dito nel documento che ha ricevuto l'evento.
3. Controlla che ogni tap o swipe compaia una sola volta nella cronologia, con verso, decisione, next/prev, esito e posizione prima/dopo.
4. Prova un tap e uno swipe mentre il pannello è chiuso: il pannello rimosso non deve lasciare strati sopra il libro. Verifica pressione lunga e selezione del testo.
5. Ripeti su più capitoli: ogni nuovo documento di sezione deve avere un hook e listener; i contatori sono distinti per sezione.

## Navigazione padre e modalità selezione

1. In lettura normale verifica che iframe e contenitori EPUB non prendano i tocchi: terzo sinistro indietro, terzo destro avanti, centro mostra/nasconde i controlli; swipe sinistra avanza e swipe destra torna indietro.
2. Prova uno swipe iniziando sul pulsante •••: un movimento orizzontale oltre 20 px deve cambiare pagina, mentre un tap breve deve mostrare/nascondere i controlli.
3. In Diagnostica confronta posizione/relocated prima e dopo una navigazione. La cronologia aspetta fino a un secondo l'evento `relocated` prima di riportare CFI, sezione e risultato.
4. Mostra i controlli, attiva **Selezione testo** e verifica l'indicatore evidente. I tocchi e swipe sul testo non devono navigare e la pressione lunga deve permettere selezione/copia del testo. Premi **Esci da selezione** per ripristinare la navigazione a zone.
5. In Diagnostica annota sandbox iframe, srcdoc, `allowScriptedContent` e contatori touch. La configurazione corrente usa la navigazione a zone del documento padre; `snap` resta disattivato finché la prova iPhone non mostra che il fallback serve.

## Controllo pagina bianca e memoria EPUB

1. Su iPhone sfoglia almeno 20 pagine, includendo più cambi di sezione. La pagina deve restare visibile e le gesture ravvicinate devono essere serializzate senza sovrapporre `next`, `prev` o `display`.
2. In Diagnostica, dopo `rendered` e `relocated`, controlla gli eventi a +300 ms: sezione, larghezza iframe, colonne, viste DOM/rendition, immagine più grande ed esito visibile/vuota.
3. Se una pagina risulta vuota, verifica che parta un solo recupero automatico via CFI. Se resta vuota, deve comparire un avviso con **Ricarica pagina** senza chiudere il lettore; prova anche il pulsante **Ricarica pagina** nei controlli.
4. Usa **Copia diagnostica** e verifica che includa gli ultimi 30 eventi rendering/recupero.
5. Il manager deve risultare `default`, flow `paginated`; dopo ogni cambio sezione deve esserci una sola vista corrente e quelle precedenti devono sparire dal DOM e da `rendition.views()`.

## Diagnostica colonna pagina bianca

1. In Chrome DevTools imposta un viewport mobile largo 390 CSS px, apri un EPUB e naviga fino al CFI ripetibile segnalato. Confronta `rendition.manager.layout.width` con il rettangolo reale di `#epub-stage`, `clientWidth`, padding e `box-sizing`.
2. Nel pannello **Diagnostica** controlla columnWidth/gap/delta/divisor, larghezza iframe, scrollLeft/translateX, colonna e rettangolo del primo testo visibile rispetto al viewport.
3. Premi **Segna pagina bianca** mentre la pagina è vuota; la riga deve essere inclusa in **Copia diagnostica**.
4. Verifica che il controllo dichiari vuota una pagina senza rettangoli di testo nell’area visibile (e senza immagini effettivamente visibili); una copertina composta solo da immagine valida è considerata contenuto visibile.
5. Se width epub.js e stage non coincidono con stage senza padding, annota i valori prima di provare width/height espliciti e `resize` (correzione B).

## Diagnostica colore testo e modalità scorrimento

1. Raggiungi una pagina segnalata come bianca. Dopo `rendered`/`relocated`, verifica il numero di rettangoli di testo visibili, rettangoli leggibili, contrasti quasi nulli, colore, sfondo effettivo, `background-image`, immagini complete e catena di opacity/visibility.
2. Controlla se il tema scelto rende testo e sfondo leggibili; le immagini EPUB devono rimanere visibili in tutti e tre i temi.
3. Premi **Segna pagina bianca** e poi **Copia diagnostica**. La voce deve contenere orario, build, sezione, CFI, percentuale e i dettagli di stile/layout.
4. Dai controlli scegli **Modo di lettura → Scorrimento** e verifica se il brano precedentemente bianco è leggibile scorrendo verticalmente. In questa modalità gli swipe orizzontali non cambiano pagina; torna a **Pagine** per ripristinare il comportamento normale.
5. In Chrome DevTools emula un viewport da 390 CSS px e ripeti sullo stesso titolo/CFI; annota esito e diagnostica. La verifica su desktop non sostituisce quella su iPhone.

## Phase 1c: correzioni lettore su iPhone

1. Apri un libro, torna alla libreria e verifica che titolo e autore EPUB compaiano. Tocca **Aggiorna libreria**: titolo, autore e `metadata_read` devono restare invariati; possono cambiare categoria, nome file e dimensione.
2. Se possibile, verifica anche una riga con `metadata_read = true` e titolo vuoto: aprire il libro deve riempire titolo/autore, poi la libreria deve mostrarli al ritorno.
3. Apri il libro: il lettore deve occupare tutto lo schermo senza card, cornici o pulsanti di cambio pagina visibili. La percentuale resta discreta in basso.
4. Tocca il terzo sinistro per tornare indietro e il terzo destro per avanzare; prova anche swipe verso destra e verso sinistra. La pagina deve scorrere con un breve movimento.
5. Tocca al centro per mostrare/nascondere le barre. Da quelle barre prova **Libreria**, **Indice**, A−/A+ e i tre temi. Le preferenze devono restare salvate dopo aver riaperto il libro.
6. Prova lo scroll verticale e la selezione del testo con pressione lunga: la selezione deve continuare a funzionare e non deve cambiare pagina.
7. Prova pinch zoom e doppio tocco nel testo e nell’interfaccia: l’app non deve ingrandirsi. Cambia carattere con A−/A+.
8. Verifica che **Aggiorna libreria** non azzeri i metadati, che il ritorno dal lettore aggiorni la lista, e che gli errori Supabase dei metadati appaiano nel lettore.
9. Ripeti il test di progresso Phase 1b, il ripristino su secondo dispositivo, la cache offline, i due orientamenti e le aree sicure descritti sotto.

## Phase 1b: lettore EPUB e progresso

1. Dalla libreria, tocca un libro EPUB: si apre il lettore senza scaricare nuovamente un file già in cache.
2. Usa zone di tocco e swipe per cambiare pagina.
3. Apri **Indice** e salta a un capitolo.
4. Riduci e aumenta il carattere; cambia tra **Chiaro**, **Seppia** e **Scuro**. Chiudi e riapri il libro: tema e dimensione devono restare salvati su quel dispositivo.
5. Leggi alcune pagine, attendi almeno 2 secondi e manda l’app in background. In Supabase `progress` controlla che siano valorizzati CFI, percentuale, `device_id` e `updated_at`.
6. Chiudi e riapri il libro sullo stesso dispositivo: deve riprendere senza prompt. La percentuale in libreria deve aggiornarsi.
7. Su un secondo dispositivo, apri lo stesso libro: deve comparire **Continua da dove eri su un altro dispositivo?** con **Sì** e **No**. Prova **Sì** per riprendere il CFI remoto. Per verificare **No**, torna sul primo dispositivo, salva un’altra posizione e riapri il libro sul secondo: il prompt deve riapparire e **No** deve iniziare dall’inizio.
8. Con il libro già scaricato e la libreria ancora aperta, disattiva la rete e riapri il libro: l’EPUB deve arrivare dalla cache IndexedDB. Il progresso non viene salvato offline; riattiva la rete per continuare la sincronizzazione.
9. Prova il lettore in verticale e in orizzontale; contenuto e controlli non devono finire sotto le aree sicure dell’iPhone.

Il CFI e il progresso non sono salvati localmente. In modalità offline resta disponibile la copia EPUB già scaricata; il progresso cloud non viene messo in coda sul dispositivo.

## Phase 1a: libreria EPUB e funzione Drive

1. Dalla dashboard Supabase, chiama la funzione `drive-proxy` con `GET /list` senza header `Authorization`: deve restituire **401**.
2. Accedi alla PWA con l’utente esistente e tocca **Aggiorna libreria**.
3. Verifica che compaia solo la categoria **Società** e che la lista contenga soltanto file `.epub`.
4. Tocca **Aggiorna libreria** una seconda volta. Non devono apparire duplicati; il conteggio deve restare stabile.
5. In Supabase **Table Editor → books**, verifica che le righe abbiano categoria `Società`, nome file, `drive_file_id` e `user_id` dell’utente.
6. Controlla che documenti e cartelle esterni alla cartella Drive configurata non vengano elencati o scaricati.

## Verifica manuale Phase 1a su iPhone reale

Non impostare overflow su html o body dentro l'iframe di epub.js: ritaglia le colonne e produce pagine bianche.

1. Apri la PWA installata e accedi con email e password.
2. Tocca **Aggiorna libreria** e verifica che la categoria Società e i suoi EPUB siano leggibili sullo schermo senza overflow orizzontale.
3. Ripeti l’aggiornamento e verifica che la lista non duplichi i libri.
4. Esci e accedi nuovamente; i libri salvati devono ricomparire prima di un nuovo aggiornamento Drive.

## Phase 0: checklist di verifica

## Verifiche automatiche

- `npm run typecheck`
- `npm run lint`
- `npm run build`
- Query RLS anonima in Supabase SQL Editor: i tre conteggi devono essere zero.

## Verifiche manuali su iPhone reale

1. Apri il sito HTTPS in Safari e verifica che compaiano la pagina di accesso e il campo email.
2. Inserisci email e password dell’utente già esistente in Supabase e tocca **Accedi**.
3. Verifica che appaia la libreria vuota con il tuo indirizzo email. In alternativa, prova **Invia un link di accesso** e aprilo dall’email.
4. In Safari, usa **Condividi → Aggiungi alla schermata Home**; avvia l’icona dalla schermata Home e verifica la modalità a schermo intero.
5. Tocca **Esci**; la schermata di accesso deve riapparire.
6. Dopo un nuovo deploy, verifica l’avviso **Aggiornamento disponibile** e che **Aggiorna** carichi la nuova versione.

## Verifica RLS senza utente

Apri il progetto Supabase → **SQL Editor**, incolla il contenuto di `supabase/tests/anonymous_rls.sql` ed eseguilo. I conteggi di `books`, `progress` e `highlights` devono essere zero.
## Phase 2c — cursore server delle evidenziazioni

1. Su iPhone e iPad apri lo stesso libro online e attendi la sincronizzazione.
2. Metti l’iPhone in modalità aereo e crea un’evidenziazione con nota.
3. Lascia sincronizzare l’iPad prima di riattivare la rete sull’iPhone.
4. Riattiva la rete sull’iPhone, attendi lo svuotamento della coda e aggiorna le evidenziazioni sull’iPad. La nuova voce deve comparire anche se il suo `updated_at` precede il cursore dell’iPad.
5. Ripeti più volte con modifiche concorrenti della stessa nota. Dopo la sincronizzazione deve vincere il valore con `updated_at` più recente su entrambi i dispositivi.
6. Ripeti con eliminazione e ripristino. Verifica che le voci eliminate scompaiano e quelle ripristinate ricompaiano su entrambi.
7. Ripeti Aggiorna più volte e controlla che non compaiano duplicati. Nella diagnostica verifica cursore e numero di righe ricevute.
## Fase 3a — Export Markdown su iPhone e iPad

Ripetere le verifiche in Safari e nella PWA installata su entrambi i dispositivi.

1. Aprire un libro senza evidenziazioni. Verificare che **Esporta** sia disabilitato e compaia **Nessuna evidenziazione da esportare**.
2. Aprire un libro con evidenziazioni in capitoli diversi, con e senza note. Eliminare una voce e verificare che sia assente dall’export.
3. Toccare **Esporta → Copia Markdown**, poi incollare in Note. Controllare titolo, autore, data, conteggio, ordine, capitoli, citazioni, note, posizione e colore.
4. Verificare testi su più righe, caratteri accentati e simboli Markdown.
5. Usare **Condividi** verso File o Drive. Aprire il file salvato e verificare contenuto e caratteri accentati. Se viene condiviso solo il testo, verificarne il contenuto nell’app di destinazione.
6. Provare **Scarica file .md**. Verificare nome e apertura del file oppure il messaggio che invita a usare **Condividi** nella PWA iOS.
7. Con il libro già aperto e in cache, attivare la modalità aereo. Esportare e verificare che le note locali siano presenti.
8. Aprire **Diagnostica** e **Copia diagnostica**. Verificare formato, conteggio ed eventuale errore nella riga Export.
