---
title: Pošta
description: Posílání pošty do vašich Klepů.
---

Když to váš správce nastaví, může se k nahrávkám přidat i pošta. Pošta poslaná na vaše adresy přistane zašifrovaná v sekci **Klepy** vedle nahrávek. Nabídka filtrování a řazení nad seznamem umožňuje zobrazit **Nahrávky**, **Pošta** nebo obojí.

Když máte otevřené **Klepy** a dorazí pošta, upozornění **Nový e-mail** ukáže předmět, odesílatele a čas. Výběr ani složka se nezmění. **Otevřít** otevře zprávu a tlačítko Zpět vás vrátí. Upozornění můžete zavřít a poštu si přečíst později v seznamu **Nedávné**. Novější příchozí položka upozornění nahradí. Pošta, kterou kolegové sdílejí do Organizace, ho nevyvolá.

Pošta vyžaduje jednotné přihlášení: adresy dostanete, jakmile se přihlásíte účtem své organizace. Když se tak dlouho nepřihlásíte, adresy se pozastaví a obnoví se při dalším přihlášení.

## Vaše adresy

Najdete je v **Nastavení** v sekci **Pošta**.

- Vaše **schránka** (`zorven@…`) ukládá poštu do Klepů bez složky. Pruh pracovního postupu začíná krokem **Přijato** ve stavu **Hotovo** a krokem **Zařazení** ve stavu **Další**. Vložená karta **Zařadit e-mail** zobrazuje pole **Složka** a **Profil**, případně volbu **Bez automatického zpracování**. Žádný placený krok AI se nespustí, dokud nekliknete na **Zařadit e-mail**.
- Každá složka má adresu (`zorven+weekly@…`), která poštu uloží rovnou do ní. Pošta přeskočí čekání a použije výchozí profil pošty dané složky.

Na tyto adresy se přijímá jen pošta, kterou posíláte sami z účtu, kterým se přihlašujete: přepošlete na ni e-mail, nebo ji při psaní dejte do **Komu**, **Kopie** nebo **Skrytá kopie**. Klepna kontroluje podpis e-mailu, takže nikdo nemůže psát vaším jménem.

## Adresy složek

Adresy složky zobrazíte v **Nastavení složky**, které otevřete u názvu složky nebo v nabídce **⋯**. Řádek **E-mail do složky** ukazuje adresu s tlačítkem kopírování a časem posledního e-mailu. Zkopírujte aktuální adresu, nebo složce dejte vlastní: stará dál funguje jako vedlejší adresa, dokud ji neodeberete. Adresa, která už jednou byla přidělena, se nikdy nepřidělí nikomu jinému. Pošta na kteroukoli z těchto adres se zařadí a může automaticky spustit profil.

Smazání složky natrvalo zastaví její adresy i adresy podsložek. Klepna před potvrzením ukáže, kdy na každou naposledy přišla pošta.

## Složky Organizace

Složky Organizace mají adresy začínající jménem organizace (`acme-weekly@…`). Psát na ně může kterýkoli kolega, v **Komu** nebo **Kopie** (ne ve **Skryté kopii**). E-mail zůstává nejprve soukromý a daná složka je jeho zamýšleným umístěním v Organizaci. Profil Organizace běží v soukromém pohledu. Pokud automatické Učení pozastaví zpracování, Klepna s automatickým zařazením čeká na kontrolu Učení až 72 hodin. Pro poštu neplatí podmínky sdílení. Ruční zařazení do otevřené složky Organizace nasdílí e-mail ihned a ukončí případnou otevřenou soukromou kontrolu Učení. Automatické sdílení také ukončí soukromou kontrolu, pokud je při sdílení ještě otevřená. Návrhy úkolů může zkontrolovat pouze vlastník e-mailu. Při volbě **Bez automatického zpracování** nabízí řádek složek místo toho **Sdílet nyní** a pruh pracovního postupu čeká na Vás.

Sdílet můžete i jakýkoli jiný svůj e-mail, když ho zařadíte do složky Organizace. Kolegové sdílený e-mail čtou i s přílohami a formátovanou podobou; smazat ho nebo stáhnout původní zprávu můžete jen vy.

## Tajné adresy

Pro poštu, kterou neposíláte sami, si v **Nastavení** v sekci **Pošta** vytvořte **tajnou adresu**. Rozšiřuje Vaši schránku nebo adresu složky o náhodnou část (`zorven.k3x9…@…`) a ukládá poštu stejně, od kohokoli. Tajná adresa rozšiřující schránku nechá poštu čekat na zařazení; adresa rozšiřující složku čekání přeskočí. Psát na ni může každý, kdo ji zná: pojmenujte ji, ať ji poznáte, a pokud unikne, použijte **Nahradit** nebo **Zastavit adresu**.

### Filtry Gmailu a automatické přeposílání

Automatické přeposílání zachovává původního odesílatele, proto potřebuje tajnou adresu.

1. Vytvořte tajnou adresu a zkopírujte ji.
2. V Gmailu otevřete **Nastavení → Přeposílání a POP/IMAP → Přidat adresu pro přeposílání** a zadejte ji.
3. Gmail na adresu pošle potvrzovací kód. Přijde do vašich Klepů jako e-mail od Googlu: otevřete ho a kód zadejte v Gmailu.
4. Vytvořte filtr Gmailu, který přeposílá na tuto adresu.

## Čtení pošty

E-mail ukazuje odesílatele, s označením **Ověřeno**, když ho podepsala doména odesílatele, dále příjemce a datum. Citované a přeposlané zprávy jsou sbalené pod svým autorem. Šipka vedle názvu **Zpráva** sbalí a rozbalí její text. Ikona formátovaného zobrazení (**Zobrazit formátovaně** / **Zobrazit text**) přepíná mezi prostým textem a e-mailem tak, jak byl navržen, aniž by se cokoli načítalo z internetu. Ikony stažení a kopírování poskytují každému čtenáři zprávu jako Markdown (předmět, odesílatel, příjemci, datum a text včetně citovaných zpráv), i při formátovaném zobrazení. V úzkém zobrazení jsou tyto dvě akce v nabídce **Akce zprávy** (⋯). Samostatná ikona **Stáhnout původní zprávu** stáhne původní soubor `.eml` a je dostupná jen vám, vlastníkovi. Přílohy jdou jen stáhnout.

Vyhledávání v Klepech najde slova i v přeposlaných a citovaných zprávách. Pokud je původní zpráva v prohledávané knihovně, může se podle citovaného textu najít ona místo odpovědi. Podpisy a doložky o důvěrnosti se neprohledávají.

S postupem zpracování se v tomto pořadí zobrazují vložené prvky kontroly Učení, **Shrnutí** a **Kontrola úkolů**. Probíhající kroky a kontroly zůstávají na místě. Dokončené výsledky Učení najdete v panelu **Znalosti**, pod ikonou knihy v záhlaví položky. Otevře stejný panel jako u nahrávek a složek, s údaji z pošty a bez záložky Mluvčí. **Zpět** vrátí zprávu. Shrnutí má stejné ikony záhlaví, tužku u profilu v zápatí a klíčové body jako shrnutí nahrávky.

![E-mail se shrnutím a úkoly, které v něm Klepna našla](images/cs-CZ/mail-item.png)

Pracovní postup u automaticky odeslané pošty (automatické odpovědi, konference, oznámení) uvádí, že ji Klepna uchová bez zpracování. Nespustí se pro ni žádný krok AI.

## Záznam doručení

V **Nastavení** v sekci **Pošta** najdete **Záznam doručení**. Ukazuje, co se za posledních 30 dní stalo s poštou poslanou na vaše adresy: přijato, už přijato, nebo odmítnuto a proč. Odmítnutá pošta se neuchovává.

Další: [Exporty, zálohy a retence](exports-backups-retention.md)
