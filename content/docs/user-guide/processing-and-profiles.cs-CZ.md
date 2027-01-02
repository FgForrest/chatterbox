---
title: Zpracování a profily
description: Zařazení nových položek, volba receptu zpracování a čtení pracovního postupu.
---

Nové nahrávky a pošta čekají na zařazení, než Klepna spustí placený krok AI. Složka tak může zvolit správný recept zpracování a nevznikne nechtěný přepis ani shrnutí.

## Zařazení nové položky

Otevřete položku. Prvním krokem pracovního postupu je vložená karta **Zařadit nahrávku** nebo **Zařadit e-mail**. V poli **Složka** začněte psát název nebo libovolnou část cesty a vyberte jednu složku, nebo pomocí **Nová složka…** vytvořte složku první úrovně v části **Soukromé** či **Organizace**. V poli **Profil** zvolte **Výchozí profil Organizace**, konkrétní profil Organizace nebo osobní profil, případně **Bez automatického zpracování**.

![Zařazení nahrávky a výběr profilu zpracování](images/cs-CZ/categorize-card.png)

Karta ukazuje popis profilu a větu popisující, co se spustí samo, například přepis, Učení, shrnutí, název a témata. Při volbě **Bez automatického zpracování** uvádí **Nic se nespustí automaticky. Každý krok spustíte sami.** Volbu uložte tlačítkem **Zařadit nahrávku** nebo **Zařadit e-mail**. U zvuku je k dispozici také **Přepsat nyní**, pokud potřebujete přepis ještě před zařazením.

Volba **Přepsat nyní** použije poskytovatele přepisu z profilu přiřazeného k položce. Pokud položka ještě nemá profil, použije profil vybraný na kartě. Před zařazením při volbě **Bez automatického zpracování** nebo pokud na kartě není dostupný žádný profil použije Váš výchozí profil. Profil bez určeného poskytovatele přepisu použije Vašeho obvyklého poskytovatele. Pokud určený poskytovatel není dostupný, přepis se nezdaří. Jazyk přepisu se řídí nastavením Vašeho účtu. Při prvním zařazení Klepna hotový přepis zachová, pokud odpovídá zvuk, revize profilu, určený poskytovatel i jazyk přepisu.

Položku můžete také přetáhnout na složku ve stromu. Položky adresované nebo nahrané přímo do složky toto čekání přeskočí. Patří sem pošta poslaná na adresu složky a relace Nahrávání schůzek nebo nahrávání, u kterých jste vybrali složku.

Po zařazení se v řádku pod názvem zobrazí štítky složek, **Přidat do složky**, zamýšlené složky Organizace a vpravo štítek profilu. Jeho nabídka umožňuje změnit profil nebo zvolit **Bez automatického zpracování**.

Výběrem složky Organizace vytvoříte zamýšlené umístění. K prvnímu sdílení potřebuje nahrávka přepis s pojmenovanými nebo neznámými mluvčími, dokončené nebo přeskočené automatické Učení a vyřešené návrhy úkolů. Čeká také na plánované nebo probíhající automatické shrnutí. Krok **Sdílet** uvádí důvody a odkazuje na kontroly. Zamýšlené sdílení čeká i během posuzování ořezu, rozhodování vlastníka a samotného ořezávání. Odmítnutí, uplynutí čtyř hodin nebo dokončený ořez toto čekání uvolní. Již sdílené nahrávky zůstávají sdílené. Při volbě **Bez automatického zpracování** nabízí zamýšlená složka **Sdílet nyní** a tlačítko pro zrušení.

Pro poštu neplatí podmínky sdílení. Pokud Učení pozastaví zpracování, automatické zařazení čeká na jeho kontrolu až 72 hodin. Ruční zařazení pošty do otevřené složky Organizace ji nasdílí ihned. Sdílení s Organizací ukončí případný otevřený soukromý běh Učení. Návrhy úkolů může zkontrolovat pouze vlastník e-mailu.

<span id="profiles-are-processing-recipes" />

## Profily jsou recepty zpracování

Profil zpracování je recept pro jeden druh položky. Profily zobrazíte a upravíte v **Nastavení → Profily**. Nový účet bez přístupu k Organizaci začíná se dvěma osobními profily: **Nahrávky** pro zvuk a **Pošta** pro poštu. Nový člen Organizace místo toho používá výchozí profily Organizace a začíná bez osobních profilů. Aktualizovaný účet si zachová stávající osobní výchozí profily a může mít další profily zkopírované z dřívějších šablon.

![Seznam profilů zpracování](images/cs-CZ/profiles.png)

Každý profil obsahuje kroky pro daný druh položky. Profily nahrávek mohou přepisovat, navrhovat ořez okrajů, spouštět Učení, vytvářet název, psát shrnutí, hledat témata a úkoly. Profily pošty začínají Učením a kroky shrnutí. Kroky zpracování můžete spustit ručně nebo u nich zapnout volbu **Spouštět automaticky**, pokud ji nabízejí. Automatický název se vytvoří jen jednou, z prvního dokončeného shrnutí. Opakované shrnutí či přepis, oprava pomocí Učení, změna profilu ani volba **Zpracovat znovu** jej nenahradí.

Krok **Agenda** v pokročilém nastavení profilu nahrávek se spustí kliknutím na **Navrhnout agendu**. Připněte poskytovatele nebo použijte [výchozí volbu pro agendu](settings.md#agenda). Na kartě **Základní** nastavíte volbou **AI pro textové kroky** poskytovatele pro agendu i ostatní textové kroky. Předem připravené zadání se otevře v jazyce aplikace. Můžete ho upravit nebo obnovit výchozí znění pro každý jazyk zvlášť, případně zadat úplné zadání pro oba jazyky. Klepna vždy doplní formát odpovědi a pravidla pro práci se zdroji.

Profil obsahuje také volby pro danou práci: poskytovatele a model, jazyk přepisu, instrukce shrnutí, jazyk a formát výstupu a nastavení funkce **Vícenásobné shrnování**. **Automaticky (podle obsahu)** zachová jazyk položky. Úprava profilu vytvoří novou revizi; rozpracované položky si ponechají revizi, se kterou začaly.

![Úprava profilu Nahrávky](images/cs-CZ/profile-editor.png)

V horní části seznamu zvolíte samostatné výchozí profily pro nahrávky a poštu. Každý může sledovat aktuální výchozí profil Organizace, použít konkrétní profil Organizace nebo jeden z Vašich profilů. Osobní profily můžete vytvářet, duplikovat, mazat, archivovat a obnovovat. Smazání nepoužitého profilu jej odstraní natrvalo; pokud na něj odkazuje historie zpracování nebo úloha ve frontě, Klepna jej odebere ze seznamů, ale ponechá jej pod **Archivované**, aby mohla práce skončit a historie zůstala zachována. Ruční shrnutí může použít libovolný dostupný profil pro stejný druh položky. Pokud profil položky určila složka nebo jste jej vybrali ručně, nabídka profilu shrnutí jej předvybere. Jiná volba platí pro jedno spuštění. V ostatních případech si nabídka v tomto prohlížeči pamatuje Vaši poslední volbu pro daný profil.

**Profily Organizace** jsou sdílené recepty. Členové je mohou používat na soukromé položky a duplikovat do osobního profilu. Štítek **Vaše výchozí** označuje profil, který právě používáte; **Výchozí profil Organizace** označuje volbu Organizace. Když sledujete výchozí profil Organizace, tento profil má oba štítky. Kurátoři mohou vytvářet a upravovat verze Organizace.

Pokud je konkrétní profil Organizace, který jste zvolili, archivován nebo k němu ztratíte přístup, Klepna Vaši volbu zachová a v Profilech, nastavení složky i kartě Zařazení ji označí jako nedostupnou. Nové zpracování se zastaví, dokud nezvolíte jiný výchozí profil. Před archivací profilu Organizace kurátor uvidí počet členů, kteří jej zvolili, a stejné upozornění.

<span id="trim-before-learn" />

## Ořez před Učením

**Návrh ořezu** je zapnutý v každém zvukovém profilu, včetně starších revizí bez přepínače ořezu. Vypnete jej uložením nové revize. Volba **Bez automatického zpracování** jej potlačí a pošta jej nikdy nepoužívá. Aktualizace se nevrací ke starým nahrávkám: posuzují se nové příchozí položky, nové přepisy a výslovné **Zpracovat znovu**.

Jediný požadavek AI přečte celý přednostní přepis včetně oprav a smí navrhnout jen začátek, konec nebo oba okraje. Nic se automaticky neořízne. Na místě Učení se zobrazí **Posuzuje ořez…** a potom **Čeká na ořez**, pokud oranžová karta potřebuje Vaše rozhodnutí. Další kroužek nepřibývá. Prázdný výsledek pokračuje ihned; nepodporované časování, limit kontextu nebo nepoužitelná odpověď zobrazí neblokující přeskočení. Volba modelu s delším kontextem a výslovné nové zpracování zopakují celý vstup.

Návrh čeká čtyři hodiny od vytvoření. **Neořezávat** nebo vypršení lhůty pokračuje bez ořezu. **Oříznout vybrané…** otevře stávající potvrzení nevratného smazání; **Upravit v přepisu** předvyplní panel ořezu, aniž cokoli přijme. Otevření, úpravy ani zrušení lhůtu neobnovují. Ruční spuštění Učení nebo shrnutí vlastníkem přeskočí čekání bez ořezu. Ruční práce kurátora nerozhoduje za vlastníka.

<span id="folder-default-profiles" />

## Výchozí profily složky

U názvu složky nebo v nabídce **⋯** otevřete **Nastavení složky** a u řádku **Výchozí profil zpracování** zvolte **Změnit**. Řádek ukazuje aktuální názvy profilů nebo zděděné nastavení. Nahrávky a pošta mají samostatné výchozí hodnoty:

![Výběr výchozích profilů složky](images/cs-CZ/folder-default-profiles.png)

- **Dědit** použije nejbližšího předka s nastavenou volbou. Pokud ji nemá žádný, Klepna použije Váš výchozí profil pro daný druh položky.
- Výběrem profilu přiřadíte položkám zařazeným do složky tento recept.
- **Bez automatického zpracování** ponechá kroky k ručnímu spuštění. Použije běžný výchozí profil, případně jediný dostupný profil, pokud žádný výchozí profil nemáte.

Pokud smažete osobní profil zvolený jako výchozí pro složku, složka se vrátí k volbě **Dědit**.

Pokud složky položky navrhují rozdílné výchozí profily, vložená karta **Zařazení** Vás požádá o výběr profilu. Pokud máte přístup do omezené složky Organizace, použije se i v ní její vlastní nebo zděděná volba. Dokud je položka zadržena, zůstává ve Vašem soukromém zobrazení. Omezené složky používají profily Organizace. Volba **Bez automatického zpracování** použije výchozí profil Organizace, případně jediný dostupný profil Organizace, a vypne automatické kroky.

Když položku nasdílíte nebo přesunete do složky Organizace, pro další kroky se použije vlastní nebo zděděná volba cílové složky. Pokud cílová složka žádnou volbu nemá, položka si ponechá profil Organizace i nastavení automatického zpracování z předchozí složky. Osobní profil z předchozí složky nahradí profil Organizace. Profil, který jste vybrali ručně, položce zůstane. Ručně zvolený profil Organizace platí i tehdy, když zpracování sdílené položky spustí kurátor.

Změna výchozího profilu složky platí pro další zařazení. Omezení složky ani zrušení omezení nezmění profil, který už složka položce přiřadila. Pokud je položka stále v omezené složce, ke které už nemáte přístup, ponechá si svůj dosavadní profil. Po odebrání posledního zadrženého umístění se profil určí podle zbývajících složek a Vašeho výchozího nastavení.

Při změně přiřazení použijí automatické úlohy ve frontě novou revizi profilu, pokud je nový profil stále spouští automaticky. Volba **Bez automatického zpracování** zruší všechny automatické úlohy ve frontě. Po zrušení Učení ve frontě už shrnutí na tento běh nečeká. Běžící úlohy se dokončí s původní revizí a ručně spuštěné úlohy zůstanou ve frontě.

<span id="the-workflow-indicator" />

## Pruh pracovního postupu

Pruh pod názvem položky zobrazuje všechny kroky v jednom řádku a potřebné zásahy:

![Pruh pracovního postupu u položky čekající na kontrolu](images/cs-CZ/workflow-strip.png)

| Fáze | Co dělá |
| --- | --- |
| **Nahrávka** nebo **Přijato** | Ukazuje, že nahrávka nebo e-mail dorazily. |
| **Zařazení** | Čeká na složky a určí profil. |
| **Přepis** | Vytvoří přepis nahrávky. U pošty se tato fáze nezobrazuje. |
| **Učení** | U zvuku nejprve posoudí návrh ořezu, potom najde jména, opravy a fakta ke kontrole. |
| **Shrnout** | Vytvoří shrnutí a témata zvolená profilem. První dokončené shrnutí může vytvořit jediný automatický název položky. |
| **Kontrola úkolů** | Čeká na kontrolu navržených úkolů a jejich změn. |
| **Sdílet** | Po splnění kontrol nasdílí zamýšlené umístění v Organizaci. |

U každého kroku je stav **Hotovo**, **Další**, **Ke kontrole**, **Běží**, **Ve frontě**, **Čeká**, **Selhalo**, **Zastaralé**, **Ručně** nebo **Přeskočeno**. **Ručně** znamená, že profil tento krok nespouští automaticky. **Zastaralé** znamená, že se po vytvoření výsledku změnil vstup. Na úzké obrazovce zůstane jeden řádek kroužků a pod ním se pojmenuje jen aktuální krok.

Věta pod kroky začíná **Na vás.**, **Pracuje se.**, **Ve frontě.**, **Problém.** nebo **Čeká na ostatní.** Vysvětluje, co bude následovat, a nabízí jedinou očekávanou akci, například **Zkontrolovat poznatky**, **Zkontrolovat úkoly** nebo **Sdílet nyní**.

S postupem práce se v tomto pořadí otevírají prvky **Přepis**, kontroly Učení, **Shrnutí** a **Kontrola úkolů**. Dokončené výsledky Učení se přesunou do panelu **Znalosti** pod ikonou knihy v záhlaví položky; hotový přepis a shrnutí jsou sbalené, když otevřete položku, jejíž zpracování ještě běží, a pak zůstanou tak, dokud je sami nesbalíte nebo nerozbalíte. Průběh, čekající kontrola, chyba nebo zastavení Učení zůstávají v detailu. Ručně spuštěný krok ukazuje svůj průběh na místě. **Kontrola** nebo kontrolní akce v pruhu otevřou stávající kontrolu až na Vaše kliknutí. Přepis a shrnutí sbalíte šipkou vlevo od nadpisu.

U položky s volbou **Bez automatického zpracování** končí pracovní postup po kroku **Zařazení** a pruh zmizí. Výjimkou je zamýšlené umístění v Organizaci: pruh zůstane, dokud nepoužijete **Sdílet nyní** nebo umístění nezrušíte.

Pokud novější revize profilu nebo změněný vstup vyžaduje opakování automatické práce, tlačítko **Zpracovat znovu** spustí čekající kroky. Staré položky z doby před profily uvádějí **Zpracováno před zavedením profilů**, místo aby předstíraly použití receptu. Znovu se nespustí, dokud nezměníte jejich obsah nebo o to nepožádáte.

Dále: [Nahrávky](recordings.md)
