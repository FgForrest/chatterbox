---
title: Učení
description: Nechte Klepnu navrhnout jména mluvčích, opravy a fakta a poté je zkontrolujte.
---

Funkce Učení porovnává přepis s vaším [Almanachem](almanac.md) a navrhuje nalezené položky:

- **jazyk přepisu**, pokud Učení s vysokou jistotou rozpozná jiný jazyk než poskytovatel přepisu,
- **jména mluvčích** pro ty, kteří zatím nebyli pojmenováni,
- **opravy** jmen, která přepis nesprávně rozpoznal („Trávník“ místo Trasník),
- **nové osoby a věci**, které stojí za to přidat do Almanachu,
- **fakta**, která byla řečena („Marek pracuje na Trasníku“).

Známá fakta zmíněná znovu se použijí automaticky při dokončení běhu. Ostatní návrhy čekají na Vaši kontrolu.

Učení je dostupné u přepisů s časovými údaji na instancích s vlastním hostingem a poskytovatelem AI, který umí vytvářet souhrny (viz [Jakého poskytovatele zvolit](transcripts.md#which-provider-to-choose)).

<span id="running-learn" />

## Spuštění Učení

U ručního kroku prvek Učení uvádí, že je připravený, a nabízí tlačítko **Učení**. Po spuštění se bez otevření okna přepne na stav **Učení čte přepis**. Během zpracování můžete stránku opustit. Po dokončení prvek nabídne akci **Kontrola**.

Pokud má profil zpracování položky u Učení zapnuté **Spouštět automaticky**, Učení se spustí po novém přepisu. Když najde návrhy, jeho kontrola se zobrazí vložená přímo v pracovním postupu. Pruh uvádí **Ke kontrole** a akce **Zkontrolovat poznatky** kontrolu rozbalí a posune se k ní. Název, shrnutí a témata čekají na Vaši kontrolu až 72 hodin, aby používaly opravený přepis. První sdílení nahrávky s Organizací čeká i po uplynutí této lhůty, dokud vlastník Učení nedokončí nebo nepřeskočí. Pokud Učení nad upřednostněným přepisem selže, vlastník ho může zkusit znovu nebo zvolit **Přeskočit**. Nový upřednostněný přepis nebo jeho nová revize vyžaduje vlastní běh Učení.

Pokud Učení nenajde nic ke kontrole a je zapnutá volba **Opravný průchod**, krok Učení zůstane ve stavu **Běží**, zatímco přepis znovu čte a opravuje špatně rozpoznaná slova. Automatické shrnutí čeká na opravy nejvýše 20 minut od jejich zařazení do fronty. Opravy mohou proběhnout i po uplynutí této doby. Kliknutím na **Shrnout** můžete shrnutí spustit ihned.

<span id="calendar-meet-and-speaker-guesses" />

## Kalendář, Meet a odhady mluvčích

Po připojení Kalendáře používá každý běh Učení nad zvukovou nahrávkou, ruční i automatický, jména pozvaných z kalendáře vlastníka nahrávky. Po udělení přístupu k Meet přidá také jména připojených účastníků. Funguje to i po sdílení s Organizací. Klepna vybere schůzku s největším časovým překryvem; při podobných shodách nechá výběr nerozhodnutý. Při ručním spuštění si můžete vybrat z nabízených událostí.

Učení porovná tato jména s přepisem a známými rolemi a fakty v Almanachu a navrhne pravděpodobné mluvčí. Návrhy mají **?** a uvedený původ: **Zazněl v přepisu**, **Pozván v Kalendáři**, **Připojen v Google Meet** nebo **Odhad** s krátkým vysvětlením. Odhady začínají nezaškrtnuté. Správný odhad přijmete jedním zaškrtnutím; dokončení bez zaškrtnutí nechá mluvčího nepotvrzeného. Nového účastníka lze současně přidat do Almanachu.

Jména účastníků také pomáhají podporovaným poskytovatelům přepisu a následné opravě správně psát jména. Tím se mluvčí nepojmenuje. Nepotvrzené odhady se jako jména nikdy nedostanou do textu přepisu, shrnutí, exportů ani API. K určování identity se nepoužívají hlasová data, hlasové otisky ani biometrie. Pokud e-mail účastníka odpovídá hlavní nebo další adrese osoby v Almanachu daného běhu, návrhy i pravopis používají její jméno z Almanachu a uvádějí **Spárováno podle e-mailu**; nejednoznačné nebo rozporné shody se vracejí k porovnání jmen. Adresy účastníků se nepředávají do zadání AI ani kontroly a u pošty se Kalendář ani Meet nikdy nepoužívají.

Opakovaným potvrzením mluvčího v různých hovorech Meet může Učení propojit účet Meet s osobou ve stejném rozsahu Almanachu. Tato vazba pomáhá navrhovat osobu u dalších nahrávek. Každého mluvčího dál potvrzujete Vy. Postup zrušení propojení najdete v části [Lidé](almanac.md#people).

<span id="reviewing" />

## Kontrola návrhů

Obsah kontroly je stejný, ať je vložený v položce, nebo otevřený v okně. Akce **Kontrola** u prvku a **Zkontrolovat poznatky** v pruhu pracovního postupu toto okno výslovně otevřou:

![Přehled návrhů Učení](images/cs-CZ/learn-review.png)

- **Jazyk přepisu**: jazyk rozpoznaný Učením je předvybraný. Můžete jej ponechat, zachovat jazyk rozpoznaný poskytovatelem nebo vybrat jiný ze seznamu. **Dokončit kontrolu** potvrdí volbu pro tuto nahrávku v soukromém pohledu i v pohledu Organizace. Při shodě nebo nejistotě se jazyk nenabízí ani neukládá. Kontrola platí pro zvukové nahrávky; zacházení s jazykem pošty se nemění.
- **Mluvčí**: všechny dosud nezodpovězené štítky, od nejdelšího mluvení, včetně mluvčích, které Učení nepoznalo. Každý řádek uvádí celkovou délku mluvení a počet replik. **Vybrat osobu…** pojmenuje mluvčího bez návrhu, **Někdo jiný…** nahradí navržené jméno. **Neznámé** výslovně potvrdí, že osobu neznáte. Zaškrtávací políčko je neaktivní, dokud nevyberete osobu nebo neznámou odpověď. Už pojmenovaní jsou uvedeni pod řádky; změníte je v přepisu. Návrh, kdo nahrávku pořídil, je předem zaškrtnutý a před dokončením kontroly ho můžete odškrtnout. Obě nabídky zobrazí při dostupných návrzích nejprve skupinu **Pravděpodobně** s krátkým zdůvodněním u každé osoby a lidi můžete hledat podle jména nebo e-mailu. Mimo tuto skupinu je na začátku Váš záznam z Almanachu, pokud je ve výběru dostupný, se štítkem **Vy**. Ostatní lidé jsou seřazeni podle příjmení.

  **▷** na čipu přehraje další repliku mluvčího popořadě. **Ukázky řeči** nabídnou až tři reprezentativní úseky, každý nejvýše na 12 sekund, s citací během přehrávání. Pokud delší souvislá řeč chybí, nabídnou nejdelší krátké repliky a upozorní na to. **Kde zaznělo jméno** přehraje důkazní repliku, nejvýše 15 sekund, s jejím textem. Často tam mluví někdo jiný, kdo jméno vyslovil. Žádné přehrávání v kontrole nerozbalí sbalený přepis ani neposune stránku. Rozbalený přepis se smí posouvat uvnitř svého rámečku.
- **Nové v Almanachu** ukazuje méně jmen, abyste se mohli soustředit na záznamy, které pomáhají rozpoznat osoby nebo opravit špatně přepsaná jména. Učení navrhne osobu s příjmením nebo jméno, jehož opravu nabízí ke kontrole. Na základě četnosti navrhne až tři nejčastěji zmiňované věci, každou s nejméně třemi zmínkami. Věrohodná jména si Učení také pamatuje. Neobvyklé jméno navrhne, až se znovu objeví v jiné nahrávce nebo e-mailu ve stejném soukromém prostoru nebo v prostoru Organizace. Opakované Učení nad stejnou položkou se jako další výskyt nepočítá. Střih nahrávky vymaže výskyty, které si z ní Učení zapamatovalo. Při dalším běhu Učení přečte přepis zachované části.

  Osobu označenou jediným slovem může Učení navrhnout při opravě jejího jména. Pokud jméno jednoznačně označuje osobu z Almanachu, Učení použije její stávající záznam.

  Nové záznamy začínají nezaškrtnuté. Před zaškrtnutím upravte jméno nebo typ, případně zvolte **Je to něco známého…** a propojte návrh se záznamem pod jiným jménem. Nezaškrtnutý záznam se může u jiné položky objevit znovu. Volba **Už nenavrhovat** jej vyřadí z návrhů v celém prostoru.
- **Opravy**: špatně rozpoznaná jména osob, jména nových záznamů a přezdívky, s četností a výskytem. Na špatně rozpoznaný název věci, kterou už Almanach zná, se Klepna neptá: Učení ho v přepisu rovnou opraví. Viz [Po kontrole](#after-the-review).
- **Nová fakta**. Známá fakta zmíněná znovu se použijí automaticky a nejsou součástí kontroly ani jejích počtů. Platí to i pro fakta o mluvčích: jakmile kontrola uvádí osobu, u které Almanach fakt už zná, fakt z kontroly zmizí a dokončení ho propojí s nahrávkou. Vyberete-li jinou osobu, nabídne se znovu. Pokud běh najde jen známá fakta, dokončí se bez otevření kontroly. Shrnutí může dál čekat na opravy svého přepisu nebo na dokončení jiné otevřené kontroly. Vztahy se zobrazují česky, například „Jan Novák — pracuje pro — Parma Rozvoz“ nebo „Jan Novák — má roli — provozní ředitel“. Základní typy v nabídce jsou například **Pojem**, **Místo** a **Produkt nebo systém**. Vlastní typy a vztahy si ponechávají Vámi zadaný název.

  Učení používá osm vestavěných vztahů, jmenovitě **má roli**, **pracuje pro**, **je členem**, **pracuje na**, **vede**, **je kontaktem pro**, **podléhá** a **znamená**. Může použít také vztahy, které určil kurátor Organizace a které jsou dostupné v aktuálním pohledu. Pokud vztah propojuje dva záznamy, alespoň jeden musí označovat osobu. Výjimkou jsou definice se vztahem **znamená**. Fakta všech typů můžete dál číst a upravovat v Almanachu. Dostupná zůstávají i klientům MCP s příslušným přístupem.

Zaškrtněte, co je správně, a klikněte na **Dokončit kontrolu**. **Uložit a pokračovat později** zachová Vaše zaškrtnutí bez použití změn. Dokončením použijete vybrané návrhy a ostatní u této položky vyřadíte. Pokud necháte mluvčího bez jména, Učení jeho štítek příště nabídne znovu. Takové řádky se nepočítají do výběru ani do **Zaškrtnout vše**, dokud nevyberete osobu nebo **Neznámé**. Řádky doplněné za mluvčí, které Učení nezmínilo, nikdy nepozdrží kontrolu, shrnutí ani další automatické zpracování. Běh obsahující jen tyto řádky a známá fakta se dokončí automaticky. Platí to i v pohledu Organizace.

Pro rychlé dokončení použijte **Jen mluvčí a shrnutí** v pruhu nad sekcemi. Klepna použije Vaše volby mluvčích. Pokud návrh ponecháte zaškrtnutý a stejná osoba ještě není přiřazena k jinému štítku mluvčího, potvrdí také, kdo nahrávku pořídil. Použije i vybraný jazyk přepisu. Odhad označený **?** musíte potvrdit. Ostatní návrhy se přeskočí bez zamítnutí a mohou se vrátit při volbě **Učit se znovu**.

Pokud je zapnutá volba **Opravný průchod**, Klepna i při rychlém dokončení spustí opravu přepisu. Automatické shrnutí na ni může čekat až 20 minut. Pokud už vypršela lhůta pro kontrolu, shrnutí může vzniknout během oprav. Pokud rychlé dokončení použije vlastník a profil vytvoří automatické shrnutí se zapnutým hledáním úkolů, kontrola úkolů pro toto shrnutí se přeskočí. Pošta nabízí **Jen shrnutí**, bez mluvčích. Při ručním shrnování pruh nabízí **Jen mluvčí** nebo **Přeskočit Učení** a shrnutí nespouští.

Po první změně mimo sekci Mluvčí pruh zmizí a nevrátí se ani po obnovení stránky. Potvrzení nebo odmítnutí mluvčího jej neskryje. Zápatí vložené kontroly zůstává při posouvání viditelné. Po rychlém dokončení kontrola zmizí; volba **Vrátit** v oznámení ji přibližně osm sekund obnoví. Opuštění stránky akci potvrdí ihned. Volba platí jen pro tuto položku.

Přehled nemusíte otevírat: návrhy se zobrazují i přímo v přepisu. Návrh opravy je zvýrazněn, navržený mluvčí je zobrazen jako jméno s **?**, každý s fajfkou k přijetí.

<span id="after-the-review" />

## Po kontrole

![Panel Znalosti položky po kontrole](images/cs-CZ/item-knowledge.png)

Dokončené stavy Učení z detailu zmizí. Výsledky otevřete ikonou knihy **Znalosti** v záhlaví položky. Panel nahradí obsah detailu, **Zpět** jej vrátí. Je stejný jako Znalosti složky, omezený na tuto položku: **Mluvčí** (jen nahrávky), **Lidé**, **Věci**, **Opravy**, **Fakta** a **Co dostanou modely**, s počty. Nové záznamy jsou označené, opravy uvádějí počet výskytů a fakta z poslední kontroly rozlišují nové a znovu zmíněné poznatky. Kontrolující v příslušných záložkách vidí použité, zamítnuté i přeskočené návrhy. Podnadpis ukazuje čas dokončení a známý počet použitých změn. **Učit se znovu** spustí další běh; volba **Znovu navrhnout odmítnuté položky** nejprve smaže odmítnutí této položky. Průběh, čekající kontrola, chyba a zastavení zůstávají v detailu.

Přijaté opravy jsou uchovány vedle původního textu, nikdy ne místo něj, takže je lze vždy vrátit zpět. Viz [Opravená slova](transcripts.md#corrected-words).

Po běžném i rychlém dokončení Učení ještě jednou přečte celý přepis s údaji z Almanachu a opraví další nesprávně rozpoznaná slova, pokud je v profilu zpracování zapnutá volba **Opravný průchod**.

Co Učení opraví bez ptaní, je podtržené jantarovou barvou. Kliknutím na slovo opravu vrátíte. Klepna si to zapamatuje a stejnou opravu v této nahrávce už neudělá, dokud nezvolíte **Znovu navrhnout odmítnuté položky**.

Když sdílíte nahrávku nebo e-mail, u kterých jste dokončili kontrolu Učení pro aktuální obsah, Klepna předá potvrzené poznatky Organizaci bez dalšího potvrzení. Dokončení a dostupné počty najdete v panelu **Znalosti** položky. Pracovní postup pokračuje bez další kontroly Učení. Kurátoři mohou spustit **Učit se znovu** a osoby i věci Organizace slučovat nebo mazat. Pokud je při sdílení s Organizací soukromý běh Učení ještě otevřený, sdílení ho ukončí a jeho poznatky zůstanou soukromé.

<span id="where-reviews-wait" />

## Kde čekají kontroly

- Ikona **Znalosti** v záhlaví položky má odznak s počtem návrhů čekajících na Vaši kontrolu. Volba **Kontrola** pod názvem panelu otevře stávající kontrolu.
- Filtr **Potřebuje zkontrolovat** nad seznamem nahrávek.
- Odznak na **Almanach** a karta **Kontrola** tamtéž.
- Seznamy a odznaky čekajících kontrol ukazují jen Vaše vlastní položky. Kurátor může otevřít sdílenou nahrávku a dokončit Učení v pohledu Organizace, například po opakovaném běhu.

<span id="good-to-know" />

## Důležité vědět

- Jména jsou rozpoznávána v jejich ohýbaných tvarech v jazyce přepisu, s diakritikou i bez: „Dvořákem“ najde Dvořáka.
- Mluvčí označený pouze křestním jménem je podle toho označen. Shodné křestní jméno vyžaduje rozlišující důkaz nebo výslovně označený odhad.
- Zařazení nového záznamu jako toho, který už máte, naučí Klepna nerozpoznané jméno jako přezdívku, takže příští běh jej rozpozná správně.
- Profil zpracování může Učení přiřadit vlastního poskytovatele a model, například výkonnější než pro shrnutí. Viz [Zpracování a profily](processing-and-profiles.md).

Pokračujte zde: [Organizace](organization.md)
