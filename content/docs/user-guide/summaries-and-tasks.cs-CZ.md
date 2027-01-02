---
title: Shrnutí a úkoly
description: Shrnutí, profily zpracování a úkoly sledované napříč nahrávkami a poštou.
---

## Shrnutí

Jakmile má nahrávka přepis a pracovní postup dospěje ke kroku **Shrnout**, objeví se pod přepisem prvek **Shrnutí**. Stejný prvek má i pošta. Když otevřete položku, jejíž pracovní postup ještě běží, ukáže se hotové shrnutí jako jeden řádek; rozbalíte ho šipkou. Dokud na položce zůstanete, shrnutí se samo nesbalí ani nerozbalí. Dokončené výsledky Učení najdete v panelu **Znalosti** otevřeném ze záhlaví.

![Karta shrnutí s profilem zpracování v zápatí](images/cs-CZ/summary.png)

1. **Profil** s názvem v zápatí pod úkoly ukazuje profil, kterým vzniklo zobrazené shrnutí. Tužka otevře výběr. U existujícího shrnutí volba jiného profilu spustí nové shrnutí, u ručně upraveného textu až po potvrzení; před prvním shrnutím jen nastaví profil pro příští spuštění. Čtenář bez práva úprav tužku nevidí. Pokud původní profil nelze dohledat, zobrazí se profil pro příští spuštění.
2. Před prvním shrnutím použijte tlačítko **Shrnout** v těle karty nebo ikonu jisker v záhlaví. Existující shrnutí nahradí kruhová šipka **Shrnout znovu**. Šipka vlevo od nadpisu kartu sbalí nebo rozbalí. Záhlaví vlastníkovi nabízí také **Upravit shrnutí** a **Připomínky ke shrnutí**, za nimi stažení a kopírování.

Ruční výběr může použít libovolný dostupný profil pro daný druh položky. Když shrnutí spustíte sami, karta zůstane na místě a přepne se do průběhového stavu. Profil dodává instrukce shrnutí, jazyk a formát výstupu, poskytovatele, hledání úkolů a nastavení funkce **Vícenásobné shrnování**. Viz [Zpracování a profily](processing-and-profiles.md).

![Výběr profilu zpracování pro ruční shrnutí](images/cs-CZ/summary-profile-picker.png)

Během zpracování karta ukazuje, jak dlouho už operace trvá a u funkce **Vícenásobné shrnování** také postup: `Probíhá shrnutí — 1/3 průchodů`, poté `Slučování 3 průchodů…`. Můžete stránku opustit; shrnutí se nezastaví a po návratu bude připravené.

Shrnutí jsou psána ve formátu Markdown, takže nadpisy, seznamy a tabulky se tak i zobrazují. **Klíčové body** jsou poslední částí uvnitř stejného rámečku jako text shrnutí. Stažený i zkopírovaný Markdown zachovává pořadí text, potom klíčové body. Zápatí pod úkoly ukazuje upozornění s akcemi ve žlutém pruhu a pod ním jeden řádek s profilem, poskytovatelem, modelem a označeními, například vícenásobným shrnováním nebo **Upraveno ručně**.

Pokud opravíte jména v přepisu po vytvoření shrnutí, u shrnutí se objeví upozornění **Může obsahovat zastaralá jména nebo pojmy** s odkazem **Vygenerovat znovu**. Pruh pracovního postupu označí práci vytvořenou ze starších vstupů jako **Zastaralé**.

<span id="edit-a-summary" />

### Ruční úprava shrnutí

Vlastník položky může u vygenerovaného shrnutí použít **Upravit shrnutí** (tužku v záhlaví karty), a to i u vlastní nahrávky sdílené s Organizací, z obou pohledů. U cizí položky tyto ovládací prvky oprav nemají kurátoři, ostatní členové ani příjemci. Účet Organizace ovládání oprav nemá. Importovaná shrnutí **Plaud** nelze ručně upravovat ani opravovat připomínkami.

![Úprava textu shrnutí a klíčových bodů](images/cs-CZ/summary-edit.png)

Během úprav je tlačítko **Upravit shrnutí** neaktivní. Úpravy dokončíte tlačítkem **Uložit** nebo **Zrušit** v editoru; zaměření se vrátí na tužku.

Upravte **Text shrnutí** ve formátu Markdown a **Klíčové body**, každý na samostatném řádku začínajícím `- `, a zvolte **Uložit** nebo **Zrušit**. Odkazy na mluvčí zobrazují aktuální jména, například `[Jitka Dvořáková](#speaker-1)`. Zachovejte odkaz `#speaker-N`, aby jméno sledovalo pozdější přejmenování mluvčího. Úprava shrnutí nemění úkoly; ty upravujte v seznamu pod ním.

Uložený text má v zápatí štítek **Upraveno ručně**; po najetí myší se zobrazí autor a čas úpravy. Automatické zpracování ho nikdy nepřepíše, ani po novém přepisu nebo opravách Učení. Může proto popisovat starší vstup. Ruční **Shrnout znovu**, změna profilu nebo **Vygenerovat znovu** vyžaduje před nahrazením ručních úprav potvrzení. Vlastník zde může místo toho zvolit **Napsat připomínku**. Potvrzené nahrazení štítek ruční úpravy odstraní.

<span id="correct-a-summary-with-remarks" />

### Oprava shrnutí pomocí připomínek

Otevřete **Připomínky ke shrnutí** (ikonu bubliny). Dialog uvádí **Uložené připomínky** s autorem a časem, u každé tlačítko **Smazat připomínku** a dále profil, poskytovatele a model, které se použijí.

![Uložené připomínky a model pro opravu](images/cs-CZ/summary-remarks.png)

Do pole **Nová připomínka** napište, co shrnutí zkreslilo, a klikněte na **Opravit shrnutí**. Připomínka se uloží a spustí se jeden běh opravy nad původním obsahem, současným shrnutím a všemi uloženými připomínkami. Opravu lze spustit i jen s dosavadními připomínkami. Oprava ručně upraveného textu zachová štítek **Upraveno ručně**. Pokud běh modelu selže, připomínka je uložená pro další pokus. Pokud se během otevřeného dialogu nepodaří znovu načíst shrnutí, dialog zůstane otevřený a akce oprav se dočasně vypnou.

Připomínky patří k položce a použijí se při každém dalším shrnutí, které spustíte Vy, včetně automatických běhů a běhů po výslovném novém vygenerování, v soukromém pohledu i v Organizaci. Ruční běh jiného uživatele, například kurátora, Vaše připomínky nepoužije. **Smazat připomínku** ovlivní příští běhy; nepřepíše současné shrnutí ani neodstraní jeho štítek původu.

![Ručně upravené shrnutí opravené podle uložené připomínky](images/cs-CZ/summary-edited.png)

Vlastník v zápatí vidí **Podle připomínek · 1** (počet použitých připomínek) a kliknutím znovu otevře dialog. Čtenáři vidí výsledný sdílený text, případný štítek **Upraveno ručně** s autorem a časem a **Opraveno podle připomínek**, bez soukromého textu připomínek a ovládání oprav. Běh jiného uživatele odstraní štítek připomínek u daného výsledku, ale uložené připomínky vlastníka zachová pro jeho příští běh.

<span id="summary-instructions-and-multi-pass" />

### Instrukce shrnutí a Vícenásobné shrnování

Klepna obsahuje instrukce shrnutí, například **Obecné shrnutí**, **Poznámky ze schůzky**, **Klíčové body** a **Úkoly**. Nyní jsou součástí profilů zpracování, nikoli výběru u shrnutí. V profilu můžete změnit zaměření, instrukce, jazyk nebo formát výstupu.

![Shrnutí vytvořené dvěma ze tří kroků](images/cs-CZ/summary-multi-pass.png)

Profil může shrnout přepis 2krát až 5krát a výsledky sloučit, takže i bod zachycený jen jedním během se objeví ve shrnutí. Cena procesu je přibližně tolikrát vyšší, kolik běhů nastavíte. Zápatí uvádí **více průchodů · 3**. Pokud některý běh selže a shrnutí vznikne z menšího počtu, údaj zežloutne, například **více průchodů · 2/3**; najeďte na něj kurzorem a zobrazí se důvod.

<span id="tasks-from-a-summary" />
<span id="tasks-across-items" />

## Úkoly napříč položkami

### Úkoly ze shrnutí

Z nahrávky Klepna navrhne úkol, když se někdo zaváže ke konkrétnímu výsledku. Návrh zachytí, kdo se k čemu zavázal, a také pro koho a dokdy, pokud to zaznělo. Průběžná práce, drobnosti vyřízené na místě a témata odložená na příští schůzku se do návrhů nedostanou.

Úkol již nepatří jednomu shrnutí: shromažďuje zmínky z nahrávek a pošty zařazených do jeho rozsahu složek. **Kde to zaznělo** otevře zvukovou pasáž nebo zvýrazní odpovídající text pošty. **Dřívější zmínka** ukazuje starší důkaz bez změny úkolu.

Návrhy úkolů z nahrávek a e-mailů může kontrolovat pouze jejich vlastník, i po sdílení s Organizací. Před prvním sdílením nahrávky vlastník její kontrolu dokončí nebo přeskočí. Poštu lze sdílet bez dokončené kontroly.

Jakmile jsou změny úkolů připravené, otevře se za shrnutím vložený prvek **Kontrola úkolů**. Pruh pracovního postupu uvádí **Ke kontrole** a akce **Zkontrolovat úkoly** k němu přeskočí. Pokud úkoly vznikly ze shrnutí, které jste po pracovním postupu spustili sami, kompaktní řádek **Kontrola úkolů** nabídne akci **Kontrola**; teprve toto výslovné kliknutí otevře kontrolu v okně.

![Kontrola navržených úkolů](images/cs-CZ/task-review.png)

Část **Mluvili jste o úkolech, které už máte** ukazuje dřívější otevřené úkoly ze stejného rozsahu složek, o kterých byla znovu řeč. Každý má kartu s názvem úkolu, řešitelem, termínem a citátem, ve kterém zazněl. Karta se ptá vždy na totéž a nabízí stejné volby:

| Volba | Co se stane |
|---|---|
| **Nechat otevřený** | Citát se uloží k dřívějšímu úkolu a ten zůstane otevřený. Na kartě můžete změnit řešitele i termín; hodnota navržená shrnutím je už vyplněná a označená **(nově)**. |
| **Dokončit** | Citát se uloží k dřívějšímu úkolu a ten se označí jako hotový. |
| **Zrušit úkol** | Citát se uloží k dřívějšímu úkolu a ten se zruší. |
| **Založit nový** | Z citátu vznikne nový úkol v části **Nové úkoly**. Dřívější úkol se nezmění. |
| **Nic nedělat** | Nic nevznikne a nic se nezmění. |

- U úkolu, který byl jen zmíněn, je předvybráno **Nechat otevřený**. Pokud shrnutí navrhuje úkol dokončit, zrušit, posunout nebo předat někomu jinému, karta to napíše a příslušnou volbu zvýrazní, nic ale nevybere za vás. Bez volby se nic nezmění.
- Když je podobných dřívějších úkolů více, nejdřív vyberte ten, o kterém byla řeč. Do té doby jsou dostupné jen volby **Založit nový** a **Nic nedělat**. Úkoly, které nevyberete, se nezmění.
- Pokud dřívější úkol patří Organizaci a tato položka ještě není sdílená, změní se úkol až po jejím sdílení. Karta to napíše a navržená hodnota je označená **(návrh)**. Stejná značka se objeví, když o úkolu [rozhoduje někdo jiný](#routed-proposals).
- Výrok starší než poslední úprava úkolu se zobrazí v části **Dřívější zmínka** a nevyžaduje rozhodnutí.

Část **Nové úkoly** ukazuje, co shrnutí našlo poprvé:

- Odškrtněte úkol, který není skutečný. Před přijetím opravte jeho text, řešitele nebo termín. Pod seznamem **Přidat úkol** doplní a zaměří úkol, který shrnutí opomenulo.
- **Sloučit do dřívějšího úkolu** otevře stejný výběr jako při [slučování úkolů](#merging-tasks). Nabídne i úkoly Organizace v cílové složce nahrávky, která ještě nebyla sdílena.

Přichycené zápatí shrnuje, co se stane. **Uložit** to použije; **Uložit a pokračovat později** zachová kontrolu bez použití změn.

Nadpis Nové úkoly obsahuje zaškrtávátko celé skupiny a počet vybraných položek. Když nezakládáte žádný úkol ani neměníte dřívější, hlavní akce uvádí **Dokončit bez úkolů**. Dokončení je konečné: všechny nezaškrtnuté návrhy se zamítnou, i když není vybraný žádný.

Dokud jste nic nezměnili, **Přeskočit** v záhlaví kontroly znamená „teď ne“ a nic nezamítá. Po první volbě, zaškrtnutí, úpravě, sloučení nebo přidání úkolu tlačítko zmizí a nevrátí se ani po obnovení stránky. Přeskočení skryje kartu a přibližně osm sekund nabídne **Vrátit**; opuštění stránky akci potvrdí ihned. Po dokončené ani přeskočené kontrole nezůstává další řádek.

Vlastník může znovu otevřít **Přeskočené návrhy (n)** pod shrnutím vedle **Přidat úkol** nebo v záhlaví seznamu úkolů. Zavření okna je ponechá přeskočené; dokončení v něm je konečné. I pozdější shrnutí ponechají kontrolu této položky přeskočenou, dokud ji nedokončíte. Vlastník může následnou kontrolu úkolů přeskočit také volbou **Jen mluvčí a shrnutí** v Učení.

Tlačítko **Kde to zaznělo** ukazuje čas a během přehrávání pasáže se změní na pozastavení. Přehrávání začne 15 sekund před citací, abyste slyšeli, k čemu se vztahuje; stejně je tomu v části **Návrhy pro vás**. Kontrola označí citace, které se v přepisu nepodařilo najít.

![Změny úkolu v kontrole](images/cs-CZ/task-review-changes.png)

![Výběr dřívějšího úkolu ke sloučení](images/cs-CZ/task-merge-earlier.png)

Přijatou shodu může v seznamu úkolů zrušit pouze vlastník zdrojové položky. Zrušením se tato zmínka oddělí do vlastního úkolu. Změny polí již použité na dřívější úkol zůstanou použité.

Přijaté úkoly jsou uvedené u položky. Zaškrtněte je po dokončení, nebo použijte **Přidat úkol** pro ruční doplnění. Úkol žije, dokud existuje alespoň jedna zmínka, i když nahradíte shrnutí, které jej původně našlo.

<span id="routed-proposals" />

## Směrované návrhy

Pokud zkontrolujete navrženou změnu, ale nemáte právo ji použít, Klepna ji předá někomu, kdo toto právo má. **Návrhy pro vás** na stránce Úkoly jsou schránkou těchto rozhodnutí a odznak v navigaci uvádí jejich počet. Při použití návrhu se oprávnění zkontroluje znovu.

![Směrovaný návrh úkolu ve schránce na stránce Úkoly](images/cs-CZ/tasks-routed.png)

U sdíleného úkolu mohou vlastník jeho domovské položky a kurátoři Organizace upravovat text, termín a řešitele, úkol zahodit, sloučit a uzavřít. Řešitel jej může také uzavřít nebo znovu otevřít, napsat poznámku a sloučit s jiným úkolem přiřazeným jemu. U soukromého úkolu může tyto úkony provádět pouze jeho vlastník. Tato práva úkolů jsou výjimkou z ostatních pravidel úprav sdílených položek.

Po smazání domovské položky se domovem stane nejnovější přeživší zmínka ve stejném rozsahu. Pokud žádná nezůstane, úkol zmizí. Po odebrání sdílené domovské položky z Organizace se domovem stane nejnovější zbývající sdílená zmínka. Pokud žádná nezůstane, úkol se stane soukromým spolu s odebranou položkou. Odebraná zmínka již není v Organizaci viditelná. Retence, která odstraní zvuk nebo vytvořený obsah, domov nepřesouvá.

<span id="the-tasks-page" />

## Stránka Úkoly

**Úkoly** v horní liště zobrazují úkoly z nahrávek i pošty, vlastní úkoly a úkoly přiřazené přímo.

![Úkoly přiřazené Vám](images/cs-CZ/tasks-mine.png)

- **Moje**: úkoly přiřazené Vám a Vaše vlastní soukromé úkoly. Klepna určí Váš záznam v Almanachu podle e-mailové adresy; otevřete svůj záznam v Almanachu a zvolte **To jsem já**, pokud se Vám zde úkoly nezobrazují.
- **Sledované**: úkoly, které výslovně sledujete, a úkoly z Vašich položek přiřazené jiným osobám nebo nikomu a úkoly, které jste přiřadili přímo. **Přestat sledovat** odebere oba druhy. Kurátoři mohou přepnout na **Všechny úkoly Organizace**; účet Organizace nadále vidí všechny sdílené úkoly. Staré odkazy `tab=tracked` otevírají tuto záložku.
- **Všechny**: každý úkol, který smíte vidět: Vaše vlastní soukromé úkoly, přímo zadané i přijaté úkoly a úkoly z Vašich položek, z položek Organizace i z položek, které s Vámi někdo sdílí. Filtr složky zahrnuje i podsložky a filtr řešitele funguje jako ve Sledovaných. Účet Organizace má Sledované a Všechny, bez Moje.

![Úkoly, které sledujete](images/cs-CZ/tasks-tracked.png)

Filtry zobrazí otevřené, hotové nebo zahozené úkoly, úkoly ve složce i úkoly po termínu, splatné tento týden nebo bez termínu. Výběr složky nabízí složky s úkoly na aktuální kartě a jejich nadřazené složky. Na kartách **Sledované** a **Všechny** výběr řešitele nabízí osoby s úkoly ve zvolené složce a jejích podsložkách podle příjmení. Upravený úkol může zůstat viditelný až do změny filtru nebo obnovení stránky, i když už filtru neodpovídá. Řazení změníte volbou **Nejnovější nejdříve** nebo **Podle termínu**. U každého úkolu najdete akce, ke kterým máte oprávnění, a **Kde to zaznělo** pro každou zmínku.

V knihovně otevřou **Úkoly ve složce** (seznam úkolů pod názvem složky) stejný seznam v pravém panelu, seskupený podle složek, s výchozím **Všechny**. **Otevřít v Úkolech** zachová složku i seznam. Viz [Úkoly ve složce](recordings.md#folder-tasks).

### Vlastní úkoly a úkoly přiřazené přímo

V seznamech **Moje**, **Sledované** a **Všechny** najdete **Přidat úkol** vpravo nahoře vedle řazení. Formulář se otevře jako první řádek seznamu. Dokud je otevřený, tlačítko **Přidat úkol** je neaktivní. Ve formuláři zvolte **Přidat** nebo **Zrušit**.

Zadejte nejvýše 2 000 znaků a případně termín. S volbou **Já** vznikne vlastní úkol, který vidíte jen Vy. Výběrem člověka z Organizace mu úkol přiřadíte přímo. Vy ho najdete na kartě **Sledované**, řešitel v seznamu **Moje** uvidí i Vaše jméno. Jeho přihlašovací e-mail musí odpovídat e-mailu v Almanachu. Pokud v Almanachu e-mail chybí, formulář Vás upozorní a úkol uvidíte jen Vy. Vlastní úkol nezvyšuje odznak přiřazených úkolů. Přímé přiřazení zvýší odznak řešitele stejně jako přiřazení z nahrávky. Váš odznak se nezvýší.

![Přiřazení úkolu kolegovi bez nahrávky](images/cs-CZ/task-direct.png)

Chcete-li přiřadit vlastní úkol nebo změnit řešitele přímo přiřazeného úkolu, vyberte v jeho řádku kolegu. Potvrďte, že uvidí text, termín a poznámku. Volbou **Já** převezmete přímo přiřazený úkol zpět jako vlastní. Vy i řešitel můžete úkol dokončit, znovu otevřít a napsat či smazat poznámku. Text, termín a řešitele měníte Vy, stejně jako rozhodujete o zahození a obnovení. Vlastní i přímo přiřazené úkoly přežijí retenci a smazání položek.

Při kontrole pozdější nahrávky nebo e-mailu může Klepna rozpoznat zařazený úkol ve stejném rozsahu složek a navrhnout například dokončení. Návrh změny, kterou smí udělat jen autor, dostane autor úkolu. Tyto úkoly může použít také agenda nebo její návrh, pokud je čtenář smí vidět.

Vlastní a přímo přiřazené úkoly můžete zařadit do soukromé podsložky nebo do složky Organizace, kam smíte ukládat položky. Výchozí je složka vybraná ve filtru, jinak **Bez složky**. Zařazení změníte kliknutím na název složky nebo na **Zařadit do složky** v řádku úkolu. U nezařazeného úkolu se akce při použití myši zobrazí po najetí nebo zaměření klávesnicí. Na dotykovém zařízení je stále viditelná. Soukromou složku vidíte jen Vy. Řešitel vidí název a cestu složky Organizace, pokud do ní má přístup. Zařazení Vám pomáhá uspořádat seznam a nikomu neuděluje přístup. Úkoly nemění počty položek ve složkách knihovny. Úkoly z nahrávek a pošty používají složky své zdrojové položky.

Filtr soukromé složky zahrnuje i podsložky. Kořen **Soukromé** i **Všechny složky** zahrnují nezařazené vlastní i přímo přiřazené úkoly. Smazání složky nebo její přesun mimo soukromý strom zařazení zruší. Filtr složky Organizace i panel jejích úkolů zahrnují vlastní a přímo přiřazené úkoly, které smíte vidět. Přesun v rámci Organizace zařazení zachová.

Pravé tlačítko na **Úkoly** v navigaci, klávesa místní nabídky, Shift+F10 nebo dlouhý dotyk otevřou Moje se zaměřeným formulářem. Ctrl+kliknutí a prostřední tlačítko nadále otevřou novou záložku prohlížeče. Pro nabídku prohlížeče podržte při kliknutí pravým tlačítkem Shift, Ctrl, Alt nebo Meta.

<span id="notes-and-follows" />

### Poznámky a sledování

Zaškrtnutí úkolu otevře nepovinnou poznámku. Zvolte **Přeskočit** nebo **Uložit poznámku**. Akce **Poznámka** ji po zavření editoru znovu otevře. Během úprav je její tlačítko neaktivní; použijte **Přeskočit** nebo **Uložit poznámku**. Zaměření se pak vrátí na tlačítko **Poznámka**. Úkol má jednu šifrovanou poznámku do 2 000 znaků; uložení nahradí předchozí text. Všichni čtenáři úkolu ji vidí spolu s autorem a časem. Psát ji může každý, kdo smí úkol označit jako hotový. Poznámky se prohledávají a zálohují, do instrukcí pro shrnutí se neposílají.

**Sledovat** je dostupné u viditelných úkolů pod nahrávkou i poštou a na stránce Úkoly. Stav **Sledujete** zůstává viditelný. Sledování přežije odebrání sdílení: úkol se skryje a po obnovení viditelnosti se vrátí. Sledující může otevřít detail úkolu. Sledování i jeho výslovné zrušení patří do osobní zálohy sledujícího. Změny sledovaných úkolů nezvyšují odznak přiřazených úkolů.

Na stránce Úkoly je zdroj malé tlačítko pod textem. Pod nahrávkou nebo poštou je **Kde to zaznělo** v řádku řešitele a termínu. Akce se při použití myši zobrazují po najetí nebo zaměření klávesnicí, na dotykovém zařízení jsou stále viditelné.

<span id="merging-tasks" />

### Slučování úkolů

**Sloučit do jiného úkolu** spojí dva otevřené úkoly. Výběr nabízí slučitelné otevřené úkoly z nahrávek a pošty i vlastní a přímo přiřazené úkoly. Okno ukáže náhled vypočtený serverem: text ponechaného úkolu a za ním druhý text na novém řádku, poznámky ve stejném pořadí a dřívější termín. Odkazy na obě položky i sledující zůstanou, čekající návrhy se přesunou. Pokud se náhled nenačte, zvolte **Zkusit znovu**. Výsledek přes 2 000 znaků je odmítnut, aby se text neztratil.

Výběr zobrazí nejdřív otevřené úkoly v rozsahu složek položky. V části **Mimo složku** hledá mezi naposledy upravenými otevřenými úkoly, do kterých můžete úkol sloučit. U nezařazeného úkolu nebo položky se shody zobrazí v jednom seznamu. Po zadání dotazu se nejdřív zobrazí úkoly obsahující hledaná slova. Pokud jsou dostupné i podobné výsledky, najdete je pod shodami v části **Podobné úkoly**.

Nejvyšší přednost má úkol z položky sdílené s celou Organizací, po něm přímo přiřazený úkol. Ostatní úkoly z položek i vlastní úkoly mají stejnou přednost. To platí i pro položky sdílené s konkrétními lidmi nebo zpřístupněné v omezené složce Organizace. Při stejné přednosti zůstane zvolený cíl. Vlastní nebo přímo přiřazený úkol smí sloučením odstranit jen jeho autor. Pokud odstraňujete úkol bez položky, může zůstat váš vlastní úkol, přímo přiřazený úkol, jehož jste autorem či řešitelem, nebo úkol z položky, kterou vlastníte, který řešíte nebo který můžete upravit jako správce Organizace. Samotné sdílení s konkrétní osobou právo ke sloučení nedává. Pokud má zůstat přímo přiřazený úkol, musíte být jeho autorem či řešitelem a mít právo sloučením odstranit původní úkol z položky. Náhled ukáže, kdo nově uvidí přesunutý text a poznámku a kteří lidé přijdou o přístup k úkolu. Web při každé takové změně vyžádá potvrzení. Sloučením návrhu při kontrole úkolů připojíte zmínku a zachováte údaje cílového úkolu. Při sloučení soukromého návrhu do úkolu Organizace si Klepna vyžádá potvrzení, pokud návrh pochází z pošty nebo z položky, která byla sdílena samostatně, zůstává soukromá ve složce Organizace nebo je v omezené složce.

Sloučení nelze vrátit. Při různých vlastnících dostane vlastník ponechaného úkolu oznámení do stávající schránky návrhů.

### Záloha a obnova úkolů

Osobní záloha obsahuje `tasks/personal.json`, `tasks/follows.json` a poznámky ve stávajících souborech úkolů položek. Záloha Organizace neobsahuje vlastní úkoly ani sledování členů. Po obnově odkazovaných položek a lidí lze přihlášenou relací poslat POST na `/api/tasks/restore` s `{personal, items, follows}`: `personal` je pole vlastních úkolů, `items` obsahuje `{itemId, tasks}` ze souboru `tasks.json` nahrávky nebo pole úkolů pošty a `follows` je pole sledování. Existující úkoly se nemění; ID jiného vlastníka jsou odmítnuta. Odkazy sledování na chybějící úkoly se přeskočí. Tímto se obnovují úkoly; Klepna nemá obecnou obrazovku obnovy celého archivu. Vlastní i přímo přiřazené úkoly jsou v osobní záloze autora. Přímo přiřazený úkol obsahuje odkaz na řešitele v Almanachu.

Přeskočené kontroly a značky jejich úprav jsou v `tasks/reviews.json`, po položce a pohledu. Po obnově odkazovaných položek předejte toto pole jako `reviews` do `/api/tasks/restore`. Starší zálohy bez něj se obnoví bez značky přeskočení.

Vlastní i přímo přiřazené úkoly nesou `folderId`. Po obnově odkazovaných složek přidejte do požadavku `folders: [{id, restoredId}]`, kde `id` je ID složky v archivu a `restoredId` je ID obnovené složky. Odkaz bez mapování se nastaví na null, včetně složek vynechaných ze zálohy. Cílem smí být Vaše soukromá podsložka nebo složka Organizace, kam smíte ukládat položky. Zálohy Organizace se nemění. Pokud řešitel při obnově chybí nebo je mimo Organizaci, úkol se obnoví jako vlastní a přiřazení se započítá mezi přeskočené položky.

Dále: [Schůzky a agendy](meetings.md)
