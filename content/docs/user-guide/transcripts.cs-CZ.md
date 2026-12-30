---
title: Přepisy
description: Mluvčí, témata, přehrávání věty, opravená slova, kopírování a stahování.
---

<span id="getting-a-transcript" />

## Získání přepisu

Nahrávka bez přepisu nabízí dvě tlačítka:

- **Přepsat** odešle zvuk k poskytovateli přepisů Vašeho účtu (Nastavení → Přepis). Funguje i tehdy, když nahrávka ještě čeká na zařazení.
- **Přepsat v prohlížeči** spustí Whisper ve vašem prohlížeči. Je to zdarma a nic neopustí váš počítač, ale je to pomalejší.

**Znovu přepsat** u nahrávky, která už má přepis, nejprve požádá o potvrzení a pak spustí přepis s vaším aktuálním poskytovatelem. Jde o placené volání poskytovatele. Nahradí přepis a obnoví vygenerované výsledky podle profilu zpracování. Ručně upravené shrnutí zůstane zachováno a existující název se automaticky nenahradí. Viz [Úpravy shrnutí](summaries-and-tasks.md#edit-a-summary). Jména mluvčích, která jste zadali, jsou předána do nového přepisu jako návrhy, které potvrdíte jedním kliknutím.

Nahrávka se přepíše automaticky až po zařazení a pouze tehdy, když má její [profil zpracování](processing-and-profiles.md) u přepisu zapnuté **Spouštět automaticky**. Profil může zvolit jiného poskytovatele a jazyk než výchozí hodnoty účtu používané tlačítkem **Přepsat**.

<span id="which-provider-to-choose" />

### Jakého poskytovatele zvolit

Funguje jakákoli služba, která podporuje OpenAI API, a další tři jsou zabudované. Vaše volba určuje, co získáte:

| Poskytovatel | Rozlišení mluvčích | Časování | Poznámky |
| --- | --- | --- | --- |
| ElevenLabs Scribe (**označení mluvčích**) | Ano | Ano | Rozpoznává jména z vašeho Almanachu. |
| Speechmatics (**označení mluvčích**) | Ano | Ano | Rozpoznává jména z vašeho Almanachu. `melia-1` zvládne více jazyků v jedné nahrávce. |
| OpenAI `gpt-4o-transcribe-diarize` | Ano | Ano | |
| OpenAI `whisper-1`, Groq, místní Whisper | Ne | Ano | Dlouhé projevy se dělí do odstavců. |
| OpenAI `gpt-4o-transcribe`, Google Gemini | Dle případu | Ne | |

**Na časování záleží.** Témata, Učení, přehrávání jedné věty a navigace v přepisu vyžadují informaci o tom, kdy byla která replika řečena. Přepis bez časování se zobrazí jako prostý text.

**Jména z Almanachu.** ElevenLabs Scribe v3, v2, v2 Medical a Speechmatics dostanou s každou nahrávkou až 500 jmen z vašeho [Almanachu](almanac.md): nejprve vaše, pak účastníky schůzky z připojeného Kalendáře a Meet a potom nedávno zmíněné osoby a věci. Jména pak napíšou správně mnohem častěji. Jména jsou odesílána u každé nahrávky, včetně osob, jež se v ní nevyskytují.

**Přepisy z diktafonu.** Pokud služba vašeho diktafonu vytvořila vlastní přepis a shrnutí, Klepna je dokáže importovat (Nastavení → Přepis → **Importovat přepisy a shrnutí z Plaud**). U nahrávky s oběma přepisy můžete přepínat mezi **Plaud** a **Vlastní**. Pokud má profil nastavené **Upřednostnit přepis Plaud s označenými mluvčími** a povolený automatický přepis, u nově zařazené soukromé nahrávky s časovaným přepisem Plaud bez označených mluvčích se spustí přepis Vaším poskytovatelem.

<span id="reading-a-transcript" />

## Čtení přepisu

![Přepis s mluvčími, tématy a poznatky z Učení](images/cs-CZ/transcript-speakers.png)

Přepis s mluvčími se čte jako rozhovor, každý příspěvek je barevně odlišený blok se jménem mluvčího a časem začátku. Šipka vlevo od nadpisu **Přepis** kartu sbalí nebo rozbalí. Vpravo kruhová šipka **Přepsat znovu** požádá o potvrzení, za ní následují ikony stažení a kopírování. Popisek ikony se zobrazí po najetí myší nebo zaměření klávesnicí. V zápatí vidíte poskytovatele, model, jazyk a délku přepisu.

<span id="recording-language" />

### Jazyk nahrávky

Zápatí ukazuje použitý jazyk, například **čeština (rozpoznaný)**, dokud jej nepotvrdíte, potom jen **čeština**. Tužka vedle jazyka otevře seznam. Výběr uloží změnu; Escape nebo zavření seznamu nic nemění. Jazyk může měnit vlastník nebo kurátor v pohledu Organizace. Ostatní čtenáři vidí jen text. Volba patří nahrávce a zůstane zachována i po novém přepisu. **Automaticky** potvrzení smaže.

Výslovně zvolený jazyk výstupu v profilu nebo nastavení účtu má přednost. Jinak potvrzený jazyk určuje jazyk shrnutí, názvu a témat a poskytuje jazykový kontext Učení, opravám a pravopisu. Bez potvrzení automatický výstup následuje převládající jazyk přepisu.

Změna jazyka sama nic znovu nespouští. Pokud se existující výstup jazykově liší, ovládací prvek nabídne **Shrnout znovu** se stávající akcí shrnutí. Pokud se odhad poskytovatele liší od potvrzeného jazyka, zobrazí se tlačítko s potvrzeným jazykem, například **Znovu přepsat (čeština)**. Po potvrzení nahrazení se tento jazyk použije pro jediný přepis. Běžný přepis si ponechá dosavadní volbu jazyka z profilu nebo účtu. Exporty a zálohy uchovávají potvrzený jazyk odděleně od odhadu poskytovatele.

<span id="naming-speakers" />

### Pojmenování mluvčích

Štítky nad přepisem představují mluvčí.

- Klikněte na jméno ve štítku, například **Mluvčí 2**, a vyberte, kdo to je, ze svého [Almanachu](almanac.md), vytvořte novou osobu nebo označte mluvčího jako **Neznámý**.
- Ve výběru mluvčího hledejte podle jména nebo e-mailu. Pokud je v seznamu dostupný Váš záznam z Almanachu, objeví se mimo skupinu **Pravděpodobně** jako první se štítkem **Vy**. Ostatní lidé jsou seřazeni podle příjmení.
- Přerušovaný štítek končící na **?**, například **Tereza Šimková?**, je návrh. Klikněte na **✓** pro potvrzení nebo **×** pro odmítnutí; odmítnuté jméno již nebude tomuto mluvčímu nabídnuto. **▶** přehraje okamžik, na jehož základě návrh vznikl. Pokud návrh nemá ukázku, přehraje další promluvu tohoto mluvčího.
- Barevné **▶** má každý štítek, i ten, u kterého jste mluvčího ještě neurčili. Přehraje další promluvu tohoto mluvčího. Pravé tlačítko myši zůstává zkratkou. Kliknutím na potvrzené jméno vyberete jinou osobu nebo zvolíte **Otevřít v Almanachu**, **×** jméno odpojíte. Kliknutí na jméno neznámého mluvčího otevře stejný výběr.

Zadaná jména se zobrazují všude tam, kde vystupuje přepis: ve shrnutí, exportech, zkopírovaném Markdown i v API.

Když pojmenujete kolegu, jehož záznam osoby obsahuje jeho hlavní e-mail, jeho AI klient může pro vykazování času vypsat název, začátek a délku této nahrávky i bez přístupu k ní, ale jen pokud začala v okamžiku jeho prvního jednotného přihlášení nebo později. Pozdější doplnění e-mailu zpřístupní i nahrávky, kde je osoba už pojmenovaná, nikdy však ty z doby před jejím prvním přihlášením.

Návrhy mluvčích ukazují původ a u odhadu také vysvětlení modelu v nápovědě. Kalendář a Meet se používají při automatickém i ručním běhu. Návrh s **?** potvrdíte jedním kliknutím; nezaškrtnutý návrh mluvčího nikdy nepojmenuje. Identita vychází z pozvánek, účasti a vodítek v přepisu, nikdy z hlasových dat.

<span id="topics" />

### Témata

![Menu témat](images/cs-CZ/topics-menu.png)

**Témata** rozdělí dlouhý přepis do kapitol s názvem. Kliknutím na **Rozpoznat témata** se témata vytvoří; pak klikněte na lištu kapitol připnutou nad textem. Při posouvání i během přehrávání ukazuje pořadí aktuálního tématu, celkový počet a název. Výběr tématu posune přepis na jeho nadpis těsně pod připnutou lištou a přehrávač na začátek tématu. Profil zpracování se zapnutou volbou **Spouštět automaticky** u témat je rozpozná po každém novém přepisu. Pokud je můžete spustit, v seznamu najdete i **Rozpoznat témata znovu**. Lišta zůstane dostupná i ve sbaleném přepisu; výběrem tématu přepis rozbalíte. Dokud Učení čeká na kontrolu, lišta zobrazuje **Témata počkají na kontrolu učení**.

<span id="long-talks" />

### Dlouhé projevy

![Přednáška čtená po odstavcích](images/cs-CZ/transcript-lecture.png)

Přednáška nebo dlouhý monolog se rozdělí do odstavců zhruba po půl minutě – na konci věty a vždy, když začíná nové téma. Každý odstavec ukazuje čas začátku.

<span id="meeting-screenshots"></span>

### Snímky obrazovky ze schůzky

Pokud nahrávka obsahuje snímky obrazovky, zobrazí se v odpovídajících místech
časovaného přepisu. U přepisu bez časových údajů nebo u nahrávky bez přepisu
jsou snímky v samostatném pásu. Galerii otevřete kliknutím na náhled nebo na
počet snímků. Mezi snímky se pohybujete šipkami, volbou **Stáhnout** uložíte
originál a volbou **Přehrát odsud** spustíte zvuk od času snímku, pokud je dostupný.

Snímky můžete prohlížet a stahovat u všech nahrávek, ke kterým máte přístup.
Smazat snímek může pouze vlastník nahrávky. Po volbě **Smazat snímek** máte pět
sekund na vrácení změny.

Ve shrnutí nahrávky zápis `![Schéma](#screenshot-3)` zobrazí snímek 3, pokud
je stále připojený. Stažený soubor Markdown odkazuje na snímek v Klepně, takže
k jeho otevření potřebujete přístup k nahrávce.
[Export složky](exports-backups-retention.md#folder-exports) ukládá samotný
snímek vedle shrnutí. Po odebrání snímku zůstane čitelný jeho popis.

Pokud má poskytovatel shrnutí zapnuto [**Model čte obrázky**](settings.md#ai-providers),
model snímky dostane a může jich tímto způsobem vložit do shrnutí až pět. Ostatní
modely se dozví jen to, kdy snímek vznikl, a žádný nevloží. Snímky ve
shrnutí vidí každý, kdo může shrnutí číst.

<span id="playing-from-the-transcript" />

## Přehrávání z přepisu

![Zvýrazněná věta s tlačítkem přehrání](images/cs-CZ/sentence-playback.png)

- **Klikněte na větu** a nahrávka se od ní přehraje. Opětovným kliknutím přehrávání pozastavíte.
- **Klikněte na časový údaj,** čímž přesunete přehrávač na danou pozici bez spuštění přehrávání.
- **Při přehrávání** je právě mluvená věta zvýrazněna a přepis se automaticky posouvá. Pokud přepis posouváte sami, přehrávání se přesune na větu, na které se nacházíte.

<span id="cutting-the-start-and-end" />

## Oříznutí začátku a konce

Nahrávku může oříznout jen její vlastník. Nůžky vedle opětovného přepisu otevřou panel ořezu. Zadejte čas začátku nebo konce, který se posune na nejbližší začátek věty, nebo najeďte na mezeru mezi odstavci či ji zaměřte klávesnicí a zvolte **Začít tady** nebo **Skončit tady**.

Vybledlé přeškrtnuté promluvy a vyšrafované okraje přehrávače ukazují, co se smaže. **×** vrátí příslušnou hranici, **Zrušit** ponechá vše beze změny. **Oříznout…** otevře potvrzení smazání. Sdílená nahrávka zůstane ve svých složkách Organizace. Kolegové uvidí oříznutou verzi a její shrnutí v Organizaci se vytvoří znovu. Plánované sdílení počká na dokončení oříznutí a nové shrnutí. Pokud se oříznutí odmítne nebo selže, lišta zachová vybraný rozsah a zobrazí důvod.

Oříznutí je nevratné: smaže zvuk i promluvy přepisu a zbývající nahrávka začne v čase 0:00. Snímky mimo ponechaný úsek se smažou. Zachované snímky se posunou spolu s časovou osou a ponechají si původní čísla. Pokud už pravidla uchovávání odstranila zvuk, ořez se stále použije na přepisy a snímky. Shrnutí, vygenerovaný název, témata, návrhy úkolů a výsledky Učení se obnoví podle profilu zpracování, bez nového přepisu. Přijaté úkoly, potvrzené znalosti v Almanachu, připomínky ke shrnutí, ručně zadaný název a opravy zachovaných promluv zůstanou. Oříznutí není dostupné během přepisu ani jiného oříznutí a také tehdy, když některý přepis nemá časování promluv.

Původní nahrávka zůstává v aplikaci Plaud a ve starších exportech a zálohách. Klepna po oříznutí už z Plaudu nepřevezme původní zvuk, přepis ani shrnutí, a to ani přes obnovení zvuku.

<span id="ai-trim-proposal" />

### Návrh ořezu od AI

Před Učením přečte zvukový profil se zapnutým ořezem celý přepis a může nabídnout **Oříznout řeči mimo téma?** Oranžové značky ukazují navržená odstranění, i když je běžný režim ořezu zavřený; text stále existuje a lze jej přehrát. Zrušením zaškrtnutí okraj zachováte. **Oříznout vybrané…** otevře stejné potvrzení nevratného smazání s prohlédnutými revizemi přepisu. **Upravit v přepisu** otevře panel s těmito hranicemi; **Neořezávat** pokračuje bez ořezu. Zrušení panelu ponechá původní čtyřhodinovou lhůtu. Změna přepisu návrh zneplatní. Dokončený ruční i navržený ořez uzavře posouzení na zachovaném vstupu a další ořez stejného výřezu už nenavrhne.

<span id="corrected-words" />

## Opravená slova

Pokud Učení opravilo špatně rozpoznané jméno, přepis jej zobrazuje již opravené. Opravená slova mají tečkované podtržení.

| Opraveno | Původní |
| --- | --- |
| ![Opravený přepis](images/cs-CZ/transcript-corrected.png) | ![Původní přepis](images/cs-CZ/transcript-original.png) |

- Přepínač **Původní znění** na konci lišty kapitol ukáže, co slyšel poskytovatel. Vypnutím se vrátíte k opravenému textu. Zobrazí se jen tehdy, když Učení něco opravilo, i bez témat. V úzké kartě se popisek zkrátí na **Původní** a záhlaví používá ikony. Stažení i kopírování zůstávají přímo dostupné jako ikony v záhlaví.
- Klikněte na opravené slovo a zrušíte tuto jednu opravu. Zrušenou automatickou opravu (podtrženou jantarově) už Klepna v této nahrávce znovu neudělá.
- Shrnutí, témata, vyhledávání, exporty i API vždy využívají opravený text.

Viz [Učení](learn.md), kde vznikají opravy.

<span id="copying-and-downloading" />

## Kopírování a stahování

Dvě ikony v záhlaví přepisu umožní přepis zkopírovat do schránky nebo stáhnout jako Markdown soubor, se jmény mluvčích a zapracovanými opravami. Shrnutí obsahuje stejné dvě ikony.

Další: [Shrnutí a úkoly](summaries-and-tasks.md)
