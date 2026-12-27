---
title: Almanach
description: Lidé a věci, které Klepna zná, jejich přezdívky a fakta.
---

Almanach obsahuje vše, co Klepna ví o lidech a věcech, o kterých Vaše nahrávky hovoří: kdo je kdo, na čem kdo pracuje, jak se jmenuje projekt a jak bývá často špatně rozuměn. Přepis, Učení, souhrny a úkoly z něj vycházejí.

Obsahuje karty **Lidé**, **Věci**, **Slovník** a **Kontrola**. Kurátoři Organizace navíc vidí kartu **Péče o Organizaci**.

<span id="people" />

## Lidé

![Lidé](images/cs-CZ/almanac-people.png)

Každý, koho jste pojmenovali jako řečníka, je zde, včetně počtu nahrávek, ve kterých je slyšet. **Přidat osobu** umožní přidat někoho ještě před tím, než promluví. Dokud je formulář otevřený, spouštěcí tlačítko je neaktivní; použijte **Přidat osobu** nebo **Zrušit** uvnitř formuláře. Lidé označení jako **Organizace** pocházejí z nahrávek sdílených s Organizací (viz [Organizace](organization.md)).

Klepna kontroluje jména při přidání nebo přejmenování osoby i při vytvoření osoby ve výběru mluvčího. Pokud se zobrazí upozornění, můžete jméno upravit, potvrdit jako osobu nebo vybrat nabídnutý typ věci.

Kliknutím na osobu otevřete její stránku:

![Osoba](images/cs-CZ/almanac-person.png)

- **Jiná jména**: přezdívky a jiné varianty jmen. Dokud je editor **Přidat přezdívku** otevřený, spouštěcí tlačítko je neaktivní; použijte **Přidat** nebo **Zrušit** ve formuláři. Vyhledávání podle nich osobu najde a Učení je rozpoznává v přepisech.
- **Poznámky**: cokoli si chcete zapamatovat. U organizačních osob jsou poznámky Vaše vlastní.
- **Co je známo**: fakta jako *pracuje pro firmu Parma Rozvoz* nebo *má roli provozního ředitele*. **Přidat fakt** umožní zvolit vztah a druhou stranu z Almanachu, nebo použít prostý text. Klepna odmítá fakta o zdraví, rodině, osobnosti, výkonnosti nebo demografii.
- **Nahrávky**: kde tato osoba mluví.
- **To jsem já** určuje aplikaci Klepna, která osoba jste Vy. Učení pak ví, kdo nahrávku vytvořil, a Vaše úkoly se zobrazují pod záložkou **Moje**.
- **Přejmenovat**, **Sloučit do…** (pokud dvě položky představují tutéž osobu) a **Smazat**. Před smazáním osoby uvidíte, u kolika úkolů se zruší její přiřazení, z kolika čekajících změn úkolů zmizí jako navržený řešitel, z kolika nahrávek zmizí její jméno u mluvčího (do těchto počtů se nezahrnují smazané položky) a kolik aktuálních faktů se smaže.

Pokud můžete osobu spravovat a Učení s ní propojilo účet Meet, na stránce uvidíte **Účet Google Meet je propojen**. Volbou **Zrušit propojení** odeberete vazbu z budoucích návrhů. Volba **Vrátit zrušení propojení** ji znovu povolí.

<span id="things" />

## Věci

![Věci](images/cs-CZ/almanac-things.png)

Almanach používá základní typy **Osoba**, **Organizace**, **Tým**, **Projekt**, **Produkt nebo systém**, **Pojem**, **Místo** a **Dokument**. Věci můžete vyhledat, filtrovat podle typu, nebo kliknout na **Přidat věc**. Dokud je formulář otevřený, spouštěcí tlačítko je neaktivní; použijte **Přidat věc** nebo **Zrušit** uvnitř formuláře.

![Věc](images/cs-CZ/almanac-thing.png)

Stránka věci má stejné části jako stránka osoby: přezdívky, popis, fakta a nahrávky, s možnostmi **Upravit**, **Změnit typ**, **Sloučit do…** a **Smazat**.

<span id="importing-a-list" />

### Import seznamu

Volba **Importovat seznam** na kartě Věci umožňuje přidat více názvů najednou. Napište každý typ na samostatný řádek: typ, dvojtečka a názvy oddělené čárkou, přičemž přezdívky uveďte v závorkách:

```
projekt: Druhá etapa Přístavu
produkt: Trasník Lite (T Lite)
místo: depo Rotterdam, depo Antverpy
```

Typ můžete napsat česky (`projekt`, `produkt`, `místo`) i anglicky (`project`, `product`, `location`), v jednotném i množném čísle. V náhledu se typy zobrazí jako **Projekt**, **Produkt nebo systém** a **Místo**.

Kliknutím na **Náhled** zjistíte, co se přidá.

![Náhled importu](images/cs-CZ/almanac-import.png)

U každé nové osoby s upozorněním můžete upravit seznam, potvrdit osobu nebo vybrat nabídnutý typ věci. Řádky s e-mailovou adresou místo jména nebo s nepotvrzeným upozorněním se přeskočí.

<span id="vocabulary" />

## Slovník

Na kartě **Slovník** si vytváříte vlastní druhy věcí a vztahy nad rámec vestavěných a také je přejmenováváte, slučujete nebo mažete.

- **Přidat druh věci** vytvoří druh, například *Dodavatel*. Pak ho můžete vybrat ve formuláři **Přidat věc**.
- **Přidat vztah** vytvoří vztah, například *mentoruje*. Pojmenujte ho tak, jak se čte mezi oběma stranami, a vyberte, o kom nebo o čem je, k čemu se vztahuje (k osobě, druhu věci nebo textu) a jestli může mít více hodnot, nebo vždy jen jednu. Formulář ukáže, jak se vztah bude číst. Později půjde změnit jen název. Vztah se pak nabízí přes **Přidat fakt** na stránce osoby nebo věci, o které je. Fakt, který kurátor přidá k osobě nebo věci Organizace, patří Organizaci, proto se tam nabízejí jen vestavěné vztahy a vztahy Organizace.

Co tu vytvoříte, je jen Vaše. Když sdílíte nahrávku, která to používá, dostane Organizace vlastní kopii. Učení může navrhovat nové věci Vašich druhů, ale fakta navrhuje jen s některými vestavěnými vztahy a se vztahy Organizace. Fakta s Vašimi vlastními vztahy přidáváte sami.

Kurátoři Organizace přepínají mezi **slovníkem Organizace**, který může používat celá Organizace, a **svým slovníkem**. Druhy a vztahy označené **Ze sdílení** přišly s nahrávkou nebo e-mailem některého člena: ponechte je, přejmenujte, slučte nebo smažte.

Když sloučíte jeden vztah do druhého, přesunutý fakt si ponechá název dřívějšího vztahu jako **Původní znění**; fakta, která druhý vztah nepřipouští, se smažou, na což upozorní potvrzení.

<span id="review" />

## Kontrola

![Co čeká na kontrolu](images/cs-CZ/almanac-review.png)

**Kontrola** shromažďuje běhy [Učení](learn.md) a návrhy úkolů pouze z Vašich vlastních nahrávek a e-mailů, v soukromém pohledu i v pohledu Organizace. Co se týká Organizace, čeká na její kurátory v **Péči o Organizaci**. Odznak u položky **Almanach** počítá tyto kontroly položek, fakta k ověření popsaná níže i změny, které navrhl Váš agent. Změny úkolů předané Vám proto, že je můžete použít pouze Vy, čekají pod **Úkoly → Návrhy pro vás** a mají vlastní odznak v navigaci. Viz [Směrované návrhy](summaries-and-tasks.md#routed-proposals).

**Fakta k ověření** jsou fakta, jejichž zdroj se změnil až poté, co je někdo potvrdil: nahrávka se přepsala znovu a na daném místě jsou teď jiná slova, nebo byl jako mluvčí pojmenován někdo jiný. Dokud nerozhodnete, takový fakt se nikde nezobrazuje ani nepoužívá. Fakt, který dál potvrzuje jiná nahrávka nebo který někdo zadal ručně, zůstává beze změny a tady se neobjeví.

U každého faktu vidíte slova, podle kterých byl potvrzen, slova, která jsou na tom místě teď, a odkaz, který nahrávku v tom čase otevře.

- **Ponechat** přijme současná slova jako zdroj faktu a fakt se začne znovu zobrazovat. Nabízí se jen tehdy, když na tom místě někdo mluví a u faktů, které lidé říkají sami o sobě, když je mluvčím osoba z daného faktu.
- **Zahodit** tento zdroj odebere, a když fakt žádný jiný nemá, smaže i fakt.

Pokud fakt platí o člověku, který tam mluví teď, zahoďte ho a přidejte na stránce této osoby. Seznam ukazuje 50 nejnovějších, další se objeví, jak budete rozhodovat. Fakta Organizace z cizích nahrávek vidí kurátoři v [Péči o Organizaci](#care-sharing-and-other-problems).

<span id="changes-your-agent-proposed" />

### Změny, které navrhl Váš agent

Svého AI klienta připojeného přes [MCP](../self-hosting/mcp#proposing-changes-to-your-own-almanac) můžete požádat, aby uklidil Váš vlastní Almanach: sloučil dvakrát zapsané lidi nebo věci, opravil jména, popisy a typy, smazal nebo přidal věci, přejmenoval, smazal nebo vytvořil Vaše vlastní vztahy nebo změnil, co spojují, přejmenoval nebo vytvořil Vaše vlastní typy, přidal, opravil nebo smazal Vaše vlastní fakta, smazal osoby nebo změnil záznamy, které osobami nejsou, na věci, nastavil e-maily, přidal nebo odebral Vaše vlastní přezdívky a vrátil Vaše opravy v přepisech. Kurátorem být nemusíte. Klient změny nejdřív jen navrhne. Rozhodnout můžete přímo v konverzaci a klient provede nebo zamítne, na čem jste se dohodli (viz [Rozhodování přes klienta](../self-hosting/mcp#deciding-through-the-client)), nebo v aplikaci: změny čekají v **Kontrola → Váš Almanach: návrhy Vašeho agenta** a vidíte je jen Vy. Vyberte ty, které chcete, a zvolte **Provést vybrané** nebo **Zamítnout vybrané**. Sloučení, smazání a změny faktů nejsou na začátku vybrané a uvádějí, co přesunou, nahradí nebo smažou. Sloučené ani smazané nejde vrátit.

Fakt, který agent přidá nebo opraví, platí jako zapsaný ručně: neopírá se o žádnou nahrávku ani e-mail, takže ho vyberte, jen když víte, že je pravdivý.

Při provedení se každá změna znovu ověří. Pokud se mezitím změnilo to, čeho se týká, nebo záznam přešel k Organizaci, neprovede se a uvede proč. Věci smazané tímto způsobem může Učení navrhnout znovu. Návrhy obsahuje i Vaše vlastní úplná záloha a obnova je vrátí jako historii.

<span id="your-recordings-proposed-by-your-agent" />

### Vaše nahrávky a složky: návrhy Vašeho agenta

AI klient může také projít Vaše vlastní nahrávky a navrhnout, kam je zařadit, jak je pojmenovat a jak uspořádat Vaše soukromé složky (viz [Péče o nahrávky](../self-hosting/mcp#looking-after-recordings)). Požádejte ho třeba, aby zařadil, co není v žádné složce, nebo spojil dvě složky do jedné. Smazat může jen složku, ve které nic není a kterou nic nepoužívá. Umí také říct, kdo je v nahrávce mluvčím, pokud to z něčeho řečeného vyplývá: uvidíte citát, kdo ho říká, a odkaz, kterým si to místo přehrajete. Může navrhnout i zařazení nahrávky do složky Organizace: takové změny jsou vždy poslední, nikdy nejsou předem vybrané a uvádějí, kdo bude moci nahrávku otevřít. Návrhy čekají v **Kontrola → Vaše nahrávky a složky: návrhy Vašeho agenta**, seskupené podle složky, do které nahrávky míří, a vidíte je jen Vy. Rozhodnout můžete i v konverzaci: klient Vám řekne, co která změna udělá, a provede to, s čím souhlasíte.

Než zvolíte **Provést vybrané**, podívejte se, co je u změny uvedeno:

- **Zařazením se může spustit její zpracování**: nová nahrávka čeká se zpracováním na zařazení do složky.
- **Nahrávky z této složky se exportují mimo aplikaci**: kopie opustí aplikaci. Taková změna není na začátku vybraná.
- **Složka se vytvoří**: složka toho jména zatím neexistuje.
- **Smazat složku**: na začátku není nikdy vybrané a e-mailová adresa složky přestane natrvalo fungovat. Pokud stejný návrh ze složky nejdřív něco přesouvá, proveďte nejdřív to.
- **Složka se exportuje**: přejmenováním nebo přesunem takové složky se změní i její kopie mimo aplikaci, proto změna není na začátku vybraná. Stejně tak přejmenování složky, kterou sdílíte, protože nový název mohou vidět ostatní.
- Nový název není na začátku vybraný, když jste ten současný zadali sami nebo když název nahrávky vidí Organizace či lidé, se kterými ji sdílíte.
- Jméno mluvčího není na začátku vybrané, když nahrazuje odpověď člověka, když ho uvidí ostatní nebo když nahrávka čeká na sdílení.

Pokud jste nahrávku mezitím přejmenovali, nový název nedostane. Pokud jste ji zařadili jinam nebo jste složku s někým sdíleli, nezařadí se ani nepřesune. U změny je pak uvedeno proč. Mluvčí se nepojmenuje, pokud jste o něm mezitím odpověděli nebo vznikl nový přepis. Agent takto nemůže nahrávku smazat, změnit její zvuk ani ji sdílet. Jedna výjimka je označená a nikdy není předem vybraná: nahrávka, která už čeká na sdílení s Organizací, dokud nebudou pojmenovaní mluvčí, se po pojmenování posledního může nasdílet.

### Vaše vlastní záznamy, které má i Organizace

Jakmile má Organizace stejnou osobu nebo věc jako Vy, Váš vlastní záznam se s jejím během několika minut sám sloučí. Stejná je osoba se stejným hlavním e-mailem nebo věc se stejným názvem a typem. Vaše přezdívky, fakta a odkazy z přepisů se přesunou k záznamu Organizace. Vaše fakta zůstanou soukromá a z Vašich poznámek nebo popisu se tam stanou Vaše soukromé poznámky. Sloučení nejde vrátit.

**Možná totéž v Organizaci** v **Kontrole** ukazuje Vaše vlastní záznamy, jejichž název se tomu v Organizaci jen podobá: jiný pád, zdrobnělina nebo překlep. Tento seznam vidíte jen Vy a odznak ho nepočítá.

- **Sloučit** udělá totéž co výše a Váš název zůstane u záznamu jako Vaše přezdívka.
- **Nejsou stejní** ponechá oba záznamy a dvojici už nenabídne. Osobní záloha toto rozhodnutí obsahuje v `knowledge/duplicate-dismissals.json`, žádný import ho ale zatím neobnovuje.

Osoby pojmenované jediným slovem, Vaše vlastní osoby s e-mailem a věci různých typů se tu neukazují. Záznam můžete sloučit i sami na jeho stránce volbou **Sloučit do…**; dvě věci musí mít stejný typ.

<span id="care-agent-proposals" />

## Péče o Organizaci: návrhy od agenta

Změny ve vlastním Almanachu popisuje část [Změny, které navrhl Váš agent](#changes-your-agent-proposed).

Kurátor může požádat svého AI klienta připojeného přes [MCP](../self-hosting/mcp#proposing-changes), aby uklidil Almanach Organizace. Může navrhnout sloučení, smazání, ponechání nebo přejmenování vztahů, sloučení, ponechání nebo přejmenování typů věcí, sloučení dvakrát zapsaných lidí nebo věcí, označení dvojice, že nejde o duplicity, opravu jména osoby nebo názvu, popisu či typu věci a odmítnutí věcí, které do Almanachu nepatří. Umí také přidat, opravit nebo smazat fakta, vyřešit rozporná fakta a opravy, rozhodnout o vztazích navržených členy, smazat osoby, změnit záznam, který nikdy osobou nebyl, na věc, nastavit e-maily, přidat a odebrat další jména a vrátit opravy v přepisech. A umí vytvořit chybějící vztahy, typy a věci, změnit, co vztah spojuje nebo zda drží jedinou hodnotu, znovu povolit odmítnutý název a vzít zpět, co přidalo sdílení nahrávky nebo e-mailu. Zeptejte se ho, co je potřeba uklidit: čte stejné seznamy, jaké tam vidíte. Klient změny nejdřív jen navrhne a provede je, až když s nimi v konverzaci výslovně souhlasíte. Rozhodnout můžete i v aplikaci: návrhy čekají pod **Almanach → Péče o Organizaci → Návrhy od agenta**; sekce se objeví s prvním návrhem a otevře se jako první, dokud nějaké změny čekají. Co navrhl váš klient, vidíte jen vy, protože může opakovat, co si přečetl ve vašich soukromých nahrávkách. Ostatní kurátoři uvidí změnu, její důvod a název návrhu, až ji provedete; zbytek nevidí a nemohou o něm rozhodnout.

Každý návrh vypisuje změny podle druhu, s důvodem agenta a s tím, co změna udělá s fakty Organizace. **Zobrazit fakta** je ukáže i s nahrávkami a e-maily, ze kterých pocházejí, pokud je smíte otevřít. Drobné opravy (nová jména, popisy, co zůstává) a nové vztahy, typy a věci jsou na začátku vybrané. Sloučení, smazání a změny faktů, rozporů a navržených vztahů ne: vyberte ty, které chcete, nebo zvolte **Vybrat vše**, a pak **Provést vybrané** nebo **Zamítnout vybrané**. Smazání vztahu smaže i jeho fakta, včetně faktů členů, proto se Klepna před provedením zeptá.

Při provedení se každá změna znovu ověří. Pokud se od návrhu změnilo to, čeho se týká, nebo fakta Organizace, která by smazání vzalo, nebo změna už do Almanachu nezapadá (název mezitím někdo použil), neprovede se a uvede proč. Sloučení vztahů nic neztratí: fakta všech účtů se přesunou do cílového vztahu a staré jméno si ponechají jako původní znění. Soukromá fakta členů se nikdy nepočítají ani nezobrazují. Rozhodnuté změny zůstávají jako historie, kterou čte i agent.

Změny faktů uvádějí, co dalšího se s fakty stane:

- Přidaný nebo opravený fakt platí jako zapsaný ručně. Neopírá se o žádnou nahrávku ani e-mail.
- Kde vztah drží jednu hodnotu, stane se z dosavadní hodnoty dřívější, když přibude nová, a po smazání platné hodnoty začne znovu platit ta předchozí. Návrh vypisuje obojí.
- Opravený nebo smazaný fakt zmizí i s citacemi.
- U rozporu je označená hodnota, která zůstane. Z ostatních se stanou dřívější hodnoty; opravy, které ukazují jinam, se smažou.
- U navrženého vztahu vidíte, co se z něj stane a kolik členů ho navrhlo.

Sloučení lidí nebo věcí dělá totéž co **Sloučit…** níže, a to až pro deset záznamů najednou, a nejde vrátit. Když se záznamy neshodují v něčem, co má jednu hodnotu, změna to uvede a **Zobrazit fakta** označí fakt, který zůstane. Přesunou se i úkoly přiřazené slučovaným lidem a s nimi přístup k přímo zadaným úkolům, proto sloučení proveďte jen u záznamů téhož člověka.

Odmítnutí je pro věci, které v Almanachu nemají být vůbec, například přeslechnuté slovo. Smaže věc se všemi fakty, poznámkami, přezdívkami a opravami, které se jí týkají, včetně těch od členů, proto se Klepna před provedením zeptá. Její název si pak zapamatuje: Učení ji pro Organizaci znovu nenavrhne a sdílení nahrávky nebo e-mailu ji nepřidá. Věci, které si členové vedou jen pro sebe, zůstanou, a co o odmítnuté věci říká sdílená položka, zůstane soukromé.

Smazání osoby vezme všechno, co se jí týká, včetně faktů, poznámek a přezdívek od členů. Změna uvádí, kolika faktů, nahrávek, úkolů, dalších jmen a oprav Organizace se dotkne. Jméno si Klepna nezapamatuje. Z ostatních návrhů zmizí, co o osobě říkaly.

Záznam, který nikdy osobou nebyl, například tým nebo firma, se může stát věcí stejného jména. Fakta, přezdívky, poznámky a opravy na ni přejdou, i ty od členů. Fakta, která taková věc mít nemůže, změna vypíše a smaže. Záznam přestane být mluvčím a nemá úkoly ani e-mail.

Když vztah dostane jinou podobu, fakta, která se do něj už nehodí, se smažou. Změna vypíše ta, která patří Organizaci; zmizet mohou i vlastní fakta členů a změna řekne jen to, že se to může stát. Vrácení toho, co přidalo sdílení, odebere jen to, co od té doby nikdo neupravil ani nepoužil, a změna uvádí, co zmizí a kolik toho zůstane.

Osobu, která má v Klepně účet, návrh agenta nesmaže, nezmění na věc ani jí nedá jiný e-mail. Udělejte to na její stránce. Pokud nový e-mail patří členovi, změna uvede, že úkoly přiřazené dané osobě budou jeho.

Rozhodnutí kurátora platí i pro to, co si o lidech a věcech Organizace vedou členové pro sebe: přejde to, kam se to hodí, a smaže se, kam ne. Změna říká, že se to může stát, ale nikdy ne co a komu.

**Almanach → Péče o Organizaci → Odmítnuté věci** vypisuje odmítnuté věci. **Znovu povolit** dovolí Učení a sdílení věc vrátit; co se smazalo, tím neobnovíte. Věc povolíte i tím, že ručně přejmenujete na tento název jinou věc Organizace. Agent může navrhnout, aby se název povolil, ale ne věc s tímto názvem dřív, než to potvrdíte.

<span id="care-possible-duplicates" />

## Péče o Organizaci: možné duplicity

Kurátoři Organizace najdou pod **Almanach → Péče o Organizaci → Možné duplicity** osoby a věci, které mohou být zapsané dvakrát. Fronta obsahuje pouze záznamy Organizace. U dvojice je vysoká, střední nebo nízká shoda a její důvody: podobná jména, přezdívky, české tvary příjmení, přeslechy nebo právní forma firmy. Důvody proti shodě jsou jantarové, například oba potvrzení mluvčí v jednom přepisu nebo různé e-maily na různých doménách. Chybějící e-mail je pouze informace, nikoli problém k nápravě.

Jednoslovné jméno nebo přihlašovací jméno psané malými písmeny, které odpovídá příjmení, může odkazovat na osobu, pokud vyhovuje jen jedno celé jméno. U věcí stejného typu může Péče o Organizaci rozpoznat zkratku z velkých počátečních písmen všech slov druhého názvu nebo záměnu dvou sousedních písmen.

**Sloučit…** otevře oba záznamy vedle sebe. Klepna navrhne ponechat záznam s hlavním e-mailem, poté ten s více doklady. Můžete vybrat jiný, zvolit jméno a u rozporných jednohodnotových faktů určit, která hodnota zůstane aktuální. E-maily, přezdívky, přeslechy a fakta obou záznamů se zachovají; druhé jméno se uloží jako přezdívka. Nahrazené hodnoty faktů zůstanou v historii s doklady. Mluvčí, úkoly a odkazy přejdou na ponechaný záznam, druhý na něj bude přesměrovávat. U věcí různých typů zůstane typ ponechaného záznamu; fakta, která by mu neodpovídala, je třeba nejprve opravit.

**Nejsou stejní** uloží rozhodnutí pro danou dvojici v Organizaci, takže se už nenabídne ani jinému kurátorovi. **Později** ji skryje jen pro relaci této karty prohlížeče. Výběr cíle sloučení na stránce osoby nebo věci také řadí pravděpodobné shody na začátek.

Hledání kontroluje 2 000 nejnovějších živých záznamů každého druhu a jejich nejbližší shody. Duplicity se starším záznamem mimo tento limit se nenabízejí, ani když je druhý záznam nový. Procházení ani odmítání dvojic neposune hledání za tento limit. Omezené hledání označuje upozornění. Porovnání ukazuje sdílené položky a otevřené úkoly, soukromé položky kolegů zůstávají soukromé.

<span id="care-sharing-and-other-problems" />


## Péče o Organizaci: další problémy

Odznak **Péče o Organizaci** počítá otevřené dvojice duplicit, rozporná fakta, opravy dvěma směry, slabé záznamy, navržené vztahy, fakta k ověření a změny navržené agenty. Hledání se ukládá až na pět minut a ověřuje podle změn Almanachu Organizace. Ostatní problémy hledá nejvýše mezi 2 000 nejnovějšími záznamy každého druhu, 32 000 aktuálními fakty a 16 000 přeslechnutými podobami. Problémy mimo tyto limity se nemusí zobrazit. Hledání slabých záznamů ověřuje omezený vzorek a vynechá záznamy s více než 64 použitími.

- **Navržené vztahy** vypisují vztahy, které navrhli členové, a kolik jich každý navrhlo. Určete, který vztah Organizace mají na mysli, vytvořte ho, nebo návrh zamítněte. Sekce se objeví s prvním návrhem.
- **Fakta k ověření** vypisují fakta Organizace z cizích nahrávek, jejichž zdroj se změnil. Rozhodujete o nich stejně jako o [vlastních](#review). Rozhodnout může i vlastník nahrávky. Sekce je vidět, dokud nějaký fakt čeká.
- **Rozporná fakta** najdou dvě aktuální hodnoty vztahu, který připouští jednu. U správné hodnoty zvolte **Ponechat**. Ostatní přejdou do historie i s doklady. **Zamítnout** uloží rozhodnutí pro tento konkrétní problém v Organizaci.
- **Opravy dvěma směry** najdou přeslechnutou podobu odkazující na různé záznamy Organizace. Ponechte správný cíl, čímž odstraníte opravy vedoucí k ostatním, nebo problém zamítněte.
- **Slabé záznamy** mají přesně jednu zmínku v položce, žádná fakta v obou směrech a nebyly 120 dní použity ani upraveny. **Smazat** ponechá záznam, pokud by smazání zasáhlo soukromé znalosti nebo jiný zdroj. Záznamy se soukromými návaznostmi, přiřazenými úkoly nebo historií sloučení se nenabízejí; **Ponechat** problém zamítne. Chybějící e-mail nikdy není druhem problému.

Zamítnutý problém se vrátí při změně podkladových dat. Archiv Organizace obsahuje rozhodnutí kurátorů, odmítnuté věci a návrhy agentů v `knowledge/care-decisions.json`; importér je obnoví po záznamech, faktech a použití podle obsahu s přemapováním ID. Záznamy původu sdílení ani historie jejich vrácení se nearchivují. Po obnově znalosti zůstanou bez možnosti vrátit původní sdílení. Návrhy se vrátí jako historie; změna, o které se před zálohou nerozhodlo, se vrátí jako neprovedená. Vlastní záloha člena nese návrhy pro jeho vlastní Almanach a nahrávky ve stejně pojmenovaném souboru s označením `scope: "personal"`; stejný požadavek je obnoví tomu, kdo ho pošle.

Požadavek na obnovu přes `/api/knowledge/care/restore` přijímá nejvýše 32 MiB JSON v UTF-8 včetně `archive` a `idMap`. Větší archiv rozdělte na podmnožiny polí `duplicates`, `problems`, `rejectedThings`, `proposals` a `recordingProposals`, každou zabalte jako archiv verze 1 s `provenance: "not-included"` a posílejte je postupně. Přiložte pouze přemapování ID potřebná pro danou část. Jedno rozhodnutí na limitech schématu se do limitu vejde. Každý požadavek se uloží samostatně; opakování je idempotentní a počty v odpovědi platí pro daný požadavek. Odpověď 413 nic neuloží: danou část rozdělte a zkuste znovu.

<span id="folder-knowledge" />

## Znalosti složky

Na hlavní stránce otevřete složku a v řádku ikon pod jejím názvem zvolte **Znalosti** (knihu); dalším kliknutím se vrátíte k položce. Znalosti vlastní složky nebo složky Organizace může číst každý, kdo složku vidí. Zahrnují položky složky a všech jejích podsložek, bez nadřazených složek. Lidé pocházejí z potvrzených mluvčích, oprav a dokladů faktů; věci z oprav a dokladů. Opravy ukazují přeslechnuté podoby použité v těchto položkách a počty použití. Fakta ukazují podpořené doklady s položkou a datem včetně pošty.

Kurátoři navíc u záznamů Organizace, oprav a faktů vidí označení otevřených problémů. Rozbalením lze přímo ve složce použít stejné opravy jako v Péči o Organizaci. Záznamy a fakta, které za posledních 14 dní přidalo sdílení, mají v panelu **Znalosti** neutrální řádek (například **Přidáno 1 sdílením**); nepočítají se mezi problémy. Po rozbalení můžete zvolit **Smazat přírůstek** nebo **Vrátit vše ze sdílení**. Ostatní čtenáři mají nadále pohled pouze pro čtení.

Karta **Co dostanou modely** používá stejné funkce jako zpracování položek:

- **Přepis:** nejvýše 500 jmen, přezdívek a pojmů. První je nahrávající, pak použití ve složce, vlastní použití, přeslechy a pořadí jmen. Náhled vysvětluje pořadí, ukazuje první výrazy, počet vynechaných, hranici 500 a několik výrazů pod ní. Složky mění pořadí, nikdy nefiltrují dostupné záznamy Almanachu.
- **Oprava přepisu:** nejvýše 500 záznamů se jmény, přezdívkami a přeslechy, bez faktů. První jsou záznamy už zmíněné v přepisu, pak rozhoduje použití ve složce. Náhled ukazuje počet záznamů a přesnou podobu `ALMANAC (JSON)` prvních pěti záznamů.
- **Učení:** znalosti si dohledává samo, nejvýše 10 výsledků na dotaz; při shodě rozhoduje použití ve složce.
- **Shrnutí:** dostává opravený přepis bez Almanachu. Jména mluvčích se doplní až potom.
- **MCP:** čte oprávněný Almanach Organizace a soukromý Almanach bez filtru složky.

Náhled předpokládá novou položku vlastněnou čtenářem, zařazenou jen do této složky, zatím bez zmínek v přepisu. Používá jazyk přepisu z výchozího zvukového profilu složky, včetně zděděného profilu. Při automatickém rozpoznávání jazyka zahrnuje přeslechy ze všech jazyků. Jiný vlastník, jazyk, existující přepis nebo další umístění mohou pořadí změnit. Kořenové složky se z řazení vynechávají: položka zařazená přímo do kořene nedostává kontext z tohoto kořene; podsložky mohou nadále přispívat použitím. Karty znalostí přesto počítají celý strom kořene.

Dále: [Učení](learn.md)
