---
title: Exporty, zálohy a uchovávání dat
description: Exporty složek na disk nebo Google Drive, zálohy a automatické mazání starých dat.
---

<span id="folder-exports" />

## Exporty složek

Export složky uchovává kopii nahrávek složky mimo Klepnu, na disku nebo v Google Drive, a udržuje ji aktuální. Váš administrátor rozhoduje, kterou z těchto dvou možností vaše instance nabízí.

Otevřete složku (viz [Složky](recordings.md#folders)) a v části **Nastavení složky** najděte **Export**.

![Nastavení exportu složek](images/cs-CZ/folder-export.png)

<span id="to-a-disk" />

### Na disk

Klikněte na **Přidat export do souborového systému**, zadejte název složky v exportním adresáři instance a zvolte, co exportovat:

![Export do souborového systému](images/cs-CZ/folder-export-filesystem.png)

- **Zvuk**: originální nahrávka.
- **Přepis**: přepis, ve všech jeho formách.
- **Shrnutí**: shrnutí ve všech dostupných podobách. [Snímky ze schůzky](transcripts.md#meeting-screenshots), které zmiňuje, se uloží do složky `screenshots` vedle něj a shrnutí je odtud zobrazuje.
- **Pošta** (kde vaše instance přijímá poštu): každý e-mail tak, jak přišel (`message.eml` i s přílohami), a jako čitelný `mail.md` se souhrnem a úkoly. Je vypnutá, dokud ji nezapnete; export jen pošty je v pořádku.

Klikněte na **Uložit export**. Export zahrnuje složku a všechny složky uvnitř ní. Soubory jsou pojmenovány podle názvů nahrávek.

<span id="to-google-drive" />

### Do Google Drive

Nejprve propojte svůj Google účet v **Nastavení → Účet Google**. Poté klikněte na **Přidat export na Google Disk**, vyberte složku na Disku Google a u přepisů i souhrnů si zvolte, zda má být exportován soubor ve formátu Markdown, Google Docs, nebo oba. Klepna má přístup právě jen k této složce a k souborům, které v ní sama vytvoří. Dokumenty Google jsou přepsány vždy, když se nahrávka změní, takže vaše úpravy budou přepsány. Dokument Google snímek nezobrazí, jen uvede jeho číslo a čas; obrázek najdete vedle něj ve složce `screenshots`.

<span id="how-an-export-stays-up-to-date" />

### Jak se export udržuje aktuální

- Nahrávka, kterou zařadíte do složky, je zapsána; pokud ji odstraníte, soubor se vymaže.
- Nahrávka, kterou přesunete nebo přejmenujete, způsobí přesun/přejmenování jejích souborů místo nového vytvoření.
- Soubory smazaných nahrávek, odstraněných přepisů, souhrnů nebo snímků a druhů, které jste vypnuli, se z exportu na disk vymažou. V Google Drive zůstanou, dokud je tam nesmažete.
- Nahrávka zařazená do více složek má kopii v každé z nich.
- Klepna se nikdy nedotýká souborů, které sama nevytvořila. Audio, které [uchovávání](#deleting-old-data-automatically) odstranilo z Klepny, zůstává v exportu.
- Export účtu organizace zapisuje u sdíleného e-mailu jen `mail.md` se skrytými tajnými adresami: zpráva tak, jak přišla, zůstává jejímu odesílateli.
- **Synchronizovat** zkontroluje export a znovu zapíše to, co chybí.

<span id="backups" />

## Zálohy

![Export a záloha](images/cs-CZ/settings-export.png)

V **Nastavení → Export/Záloha** si můžete vzít svá data s sebou:

- **Exportovat text** vám okamžitě stáhne přepisy a souhrny ve formátu zvoleném v poli **Výchozí formát exportu** (JSON, TXT, SRT nebo VTT).
- **Vytvořit plnou zálohu** vytvoří jeden archiv obsahující vše: audio, přepisy, snímky obrazovky ze schůzek, souhrny, váš Almanach, kontroly poznatků z Učení a úkoly. Velké knihovny mohou zabrat pár minut; jakmile je záloha připravena, přijde vám e-mail a objeví se tlačítko **Stáhnout**.
- **Frekvence záloh** vytváří archiv denně, týdně nebo měsíčně – bez nutnosti si na to vzpomenout.

Mezipaměti odvozené z obsahu, včetně vektorů obsahu úkolů, jsou odvozená data a do záloh se nezahrnují.

Každý archiv zůstává ke stažení po dobu sedmi dnů. Osobní záloha obsahuje vaše vlastní nahrávky včetně sdílených, bez příspěvků kolegů.

Kurátoři mohou přejít do zobrazení Organizace a zvolit **Nastavení → Export/Záloha → Vytvořit zálohu Organizace**. Všichni aktuální kurátoři vidí nedávné zálohy Organizace vyžádané kurátory, mohou sledovat jejich průběh a stáhnout je. Odkaz v e-mailu o dokončení otevře zálohu po přihlášení v nastavení.

Záloha Organizace obsahuje zveřejněné položky Organizace s jejich vlastníky, přijaté úkoly a Almanach Organizace. Zahrnuje nesmazané profily Organizace, jejich aktuální verze a verze použité u zahrnutých položek. Soubor `manifest.json` uvádí, co v archivu chybí, mimo jiné složky s omezeným přístupem, nezveřejněná umístění a položky, návrhy úkolů a historii jejich kontrol, kontroly Učení, evidenci využití AI účtu a sazby poskytovatelů, původní e-mailové zprávy a soubory příloh. Tajné adresy jsou v zahrnuté poště skryté i v citacích, shrnutích a podkladech k úkolům.

Archiv uchovává údaje o přílohách, například jejich názvy. Nezahrnuje zvuk ani obsah nahrávek odstraněný ručně nebo podle pravidel uchovávání.

Účet organizace může vytvářet a stahovat úplné zálohy, které obsahují i jeho vlastní obsah. Plánované zálohy se řídí stávajícím nastavením daného účtu.

Úplný osobní archiv obsahuje i návrh ořezu, který stále čeká na vaše rozhodnutí, s původní lhůtou. Archivy Organizace, stažené přijaté položky a exporty složek ho neobsahují.

<span id="deleting-old-data-automatically" />

## Automatické mazání starých dat

![Automatické mazání starých dat](images/cs-CZ/settings-retention.png)

**Nastavení → Úložiště → Automatické mazání starých dat** maže staré kopie podle plánu. Každý druh má vlastní období, od 1 do 365 dní, a dokud jej nezapnete, je funkce vypnuta:

- **Vzdálený originál**: přesune originální soubor v cloudu vašeho rekordéru do Koše, ale až poté, co má Klepna vlastní kopii.
- **Lokální audio**: kopie zvuku uložená v Klepně.
- **Lokální přepis** a **Lokální shrnutí**: lze je vytvořit znovu, pokud zůstává zvuk.

Lhůta uchování přepisů platí i pro snímky obrazovky ze schůzek, a to i u
nahrávek bez přepisu. Ruční smazání přepisů odstraní také snímky nahrávky.
Při automatickém smazání lokálního zvuku snímky zůstávají dostupné.

Nahrávka zůstává ve vaší knihovně s poznámkou o tom, co bylo odstraněno, a Klepna ji sama znovu nestáhne. V horní části stránky Úložiště vidíte, kolik místa vaše nahrávky zabírají a které jsou největší.

Kde vaše instance přijímá poštu, dělá totéž pro e-maily **Automatické mazání staré pošty** pod tím, počítáno od chvíle, kdy e-mail přišel:

- **E-mail tak, jak přišel**: uložená zpráva i s přílohami.
- **Text e-mailu**: text, který Klepna přečetla. Fakta naučená jen z něj se smažou s ním.
- **Shrnutí e-mailu**: souhrn a úkoly z něj navržené.

E-mail zůstává ve vaší hromádce s odesílatelem, adresáty a předmětem a říká, co bylo odstraněno. Dokud je e-mail sdílený do Organizace, platí pro něj místo vašich pravidel pravidla Organizace.

Pokračujte na: [Nastavení](settings.md)
