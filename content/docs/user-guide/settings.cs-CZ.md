---
title: Nastavení
description: Profily zpracování, poskytovatelé AI a ceny, výchozí hodnoty účtu a zobrazení.
---

Otevřete **≡ → Nastavení** v Klepech, Almanachu nebo Úkolech, nebo stiskněte `,`. Sekce jsou seskupeny vlevo.

**Nápověda** v horní části Nastavení otevře tuto příručku přímo v sekci, kterou máte otevřenou.

![Nápověda pro sekci Shrnutí](images/cs-CZ/help-drawer-settings.png)

## Profily

V **Nastavení → Profily** volíte, jak se nahrávky a pošta přepisují, učí, pojmenovávají, shrnují a převádějí na úkoly. Profily nahrazují dřívější přepínače automatizace účtu a výběr šablony vedle tlačítka **Shrnout**.

Použijte **Nový profil pro nahrávky** nebo **Nový profil pro poštu**, případně duplikujte existující profil. Volbu **Spouštět automaticky** zapněte u kroků, které chcete spouštět při zpracování položky. Editor obsahuje také poskytovatele, model, jazyk, instrukce, formát výstupu a nastavení funkce **Vícenásobné shrnování**. Profily nahrávek mají v části **Pokročilé** krok **Agenda**, který spustíte ručně. Nahoře nastavíte samostatné výchozí profily pro nahrávky a poštu. Můžete sledovat výchozí profil Organizace, zvolit konkrétní profil Organizace nebo jeden z Vašich profilů. Nepotřebné osobní profily smažte; profily, na které odkazuje historie zpracování, se přesunou pod **Archivované** a lze je obnovit.

Je-li Organizace povolena, noví členové sledují její výchozí profily a začínají bez osobních profilů. Členové mohou profily Organizace používat na soukromé položky a duplikovat je do osobních profilů. Kurátoři mohou sdílené verze upravovat. Viz [Zpracování a profily](processing-and-profiles.md).

<span id="ai-providers" />

## Poskytovatelé AI

![Poskytovatelé AI](images/cs-CZ/settings-providers.png)

**Nastavení → Poskytovatelé** odděluje karty **Vaši poskytovatelé** a **Poskytovatelé organizace**. Použijte tlačítko **Přidat poskytovatele** na kartě, kam klíč patří, vyberte službu, vložte její API klíč a zvolte model. Klepna nabízí přednastavení pro OpenAI, Groq, Together AI, OpenRouter, Google Gemini, ElevenLabs, Speechmatics, LM Studio a Ollama, přičemž varianta **Vlastní** přijme libovolnou službu s OpenAI-kompatibilní adresou. Klíče jsou ukládány šifrovaně a z bezpečnostních důvodů se již dále nezobrazují.

![Úprava poskytovatele](images/cs-CZ/settings-provider-edit.png)

- **Cena.** Klepna zná zveřejněné ceny běžných modelů. Pro jiný model nebo odlišnou cenu ji zadejte zde. [Výdaj za AI](recordings.md#what-the-ai-cost) u nových požadavků použije tuto hodnotu; již zpracované náklady si zachovají původní cenu.
- **Model čte obrázky** dovolí shrnutím posílat poskytovateli [snímky obrazovky ze schůzky](transcripts.md#meeting-screenshots), takže z nich model může čerpat a ty důležité vložit do shrnutí. Ve výchozím stavu je volba vypnutá. Zapněte ji jen u modelu, který obrázky přijímá. U Claude Code a Codexu musí administrátor nejdřív znovu sestavit starší můstek. Viz [Co je předáváno poskytovateli](../guides/ai-providers#what-gets-sent-to-the-provider).
- **Duplikovat** vytvoří druhého osobního poskytovatele nebo poskytovatele Organizace se stejným klíčem, například silnější model pouze pro Učení. Klíč se znovu použije, aniž by se zobrazil.
- **Zakázat** ponechá klíč uložený, ale poskytovatele odebere z nových výběrů. Profil nebo role účtu, která na něj výslovně odkazuje, skončí chybou, dokud poskytovatele znovu nepovolíte nebo nevyberete jiného.
- **Claude Code** a **Codex** fungují díky předplatnému služby Claude nebo ChatGPT místo API klíče, přes můstek, který nastaví administrátor. Viz [Pro administrátory](administrators.md#claude-code-and-codex-subscriptions).

Někteří poskytovatelé zajišťují pouze přepis (ElevenLabs, Speechmatics). Kroky shrnutí pak potřebují druhého poskytovatele.

Členové vidí kartu **Poskytovatelé organizace** jen pro čtení a mohou kteréhokoli povoleného poskytovatele zvolit jako výchozího pro svůj účet. Osoby s oprávněním `access.manage` je mohou přidávat, duplikovat, upravovat, zakázat, povolit a odstranit, volit výchozí poskytovatele Organizace a na stejné kartě vidí využití podle členů. Výchozí poskytovatel Organizace platí pro všechny členy, včetně soukromých položek, dokud si člen pro stejnou roli nezvolí vlastního poskytovatele. Viz [Poskytovatelé Organizace](organization.md#organization-providers).

Pokud je Vámi zvolený poskytovatel zakázán nebo odstraněn, výběr tuto volbu ponechá viditelnou jako nedostupnou. Zpracování dané role se zastaví, dokud nezvolíte jiného poskytovatele. Před zakázáním nebo odstraněním poskytovatele Organizace potvrzení ukáže, kolik členů si jej zvolilo jako vlastní výchozí možnost.

Bez výslovné volby mohou členové použít nejstaršího povoleného vhodného poskytovatele Organizace, i když Organizace nemá nastaveného výchozího. Automatický výběr přeskakuje zakázané poskytovatele. Správci vidí upozornění na chybějící výchozí poskytovatele přepisu a shrnutí s možností nastavit náhradního jako výchozího. Členové vidí, kterého náhradního poskytovatele používají. Poskytovatele Organizace hradí Organizace, i při soukromém zpracování.

## Přepis

Sekce **Přepis** nyní obsahuje výchozí hodnoty účtu pro tlačítko **Přepsat**, generované názvy bez poskytovatele připnutého v profilu a importovaný obsah z diktafonu:

- výchozí poskytovatele přepisu a názvu,
- **Importovat přepisy a shrnutí z Plaud** a **Synchronizovat názvy do Plaud**,
- **Primární přepis**, pokud jej vytvořil Plaud i Váš poskytovatel,
- **Výchozí jazyk přepisu**, který se použije při okamžitém přepisu.

Bez poskytovatele připnutého v profilu použije přepis Vaši volbu pro přepis, výchozího poskytovatele přepisu Organizace a poté jejího nejstaršího povoleného poskytovatele, který umí přepisovat. Můstky Claude Code a Codex přepisovat neumějí.

Automatický přepis, vytváření názvů a poskytovatelé pro konkrétní profil se nastavují v sekci **Profily**. Názvy bez poskytovatele připnutého v profilu použijí Vaši volbu pro názvy, Vaši volbu pro shrnutí, výchozího poskytovatele Organizace pro názvy, výchozího poskytovatele Organizace pro shrnutí, poté Vašeho prvního povoleného poskytovatele chatu a nakonec nejstaršího povoleného poskytovatele chatu Organizace. Šablony názvů, které jste před zavedením profilů vytvořili nebo upravili, zůstávají pod **Šablony z doby před profily** a lze je zkopírovat do profilu.

<span id="trim-proposal-provider" />

## Poskytovatel návrhu ořezu

Role **Návrh ořezu** v sekci **Přepis** používá výchozí model karty poskytovatele. Pořadí je: poskytovatel ořezu připnutý v profilu; Vaše výchozí volba ořezu; poskytovatel názvu připnutý v profilu a Vaše výchozí volba názvu; poskytovatel shrnutí připnutý v profilu a Vaše výchozí volba shrnutí; výchozí poskytovatelé Organizace pro ořez, název a shrnutí; Váš nejstarší vhodný povolený poskytovatel chatu; nejstarší vhodný povolený poskytovatel chatu Organizace. Poskytovatelé názvu a shrnutí se použijí, i když jsou jejich automatické kroky vypnuté. Nedostupná výslovná volba ořez přeskočí místo zkoušení jiného poskytovatele. Místní poskytovatelé s OpenAI-kompatibilním rozhraním fungují bez náhradního cloudového poskytovatele. Volání se ve výdajích zobrazí samostatně jako **Návrh ořezu**.

## Témata

Tato sekce zachovává výchozího poskytovatele témat účtu. Profil bez
připnutého poskytovatele témat použije Vaši volbu pro témata, Vaši volbu pro
shrnutí, výchozího poskytovatele Organizace pro témata, výchozího poskytovatele
Organizace pro shrnutí, poté Vašeho prvního povoleného poskytovatele chatu a nakonec nejstaršího povoleného poskytovatele chatu Organizace. Automatická detekce témat se
nastavuje v sekci **Profily**. Šablony témat, které jste před zavedením profilů
vytvořili nebo upravili, zůstávají jen pro čtení pod **Šablony z doby před
profily**; pomocí **Zkopírovat do profilu** je můžete dál upravovat.

## Agenda

**Poskytovatel pro agendu** nastavuje výchozí volbu pro akci **Navrhnout agendu**. Přednost má poskytovatel připnutý v kroku **Agenda** profilu nahrávek, potom Vaše volba pro agendu, výchozí poskytovatel Organizace pro agendu a nakonec poskytovatel, kterého profil používá pro shrnutí. V části **Agenda** v části **Pokročilé** profilu nahrávek můžete upravit české nebo anglické zadání nebo ho v obou jazycích nahradit úplným zadáním. Klepna vždy doplní formát odpovědi a pravidla pro práci se zdroji. Viz [Schůzky a agendy](meetings.md#draft-an-agenda).

## Učení

Tato sekce zachovává výchozího poskytovatele Učení účtu. Profil bez připnutého
poskytovatele Učení použije Vaši volbu pro Učení, Vaši volbu pro shrnutí,
výchozího poskytovatele Organizace pro Učení, výchozího poskytovatele Organizace
pro shrnutí, poté Vašeho prvního povoleného poskytovatele chatu a nakonec nejstaršího povoleného poskytovatele chatu Organizace. Automatické Učení a oprava přepisu se nastavují
v sekci **Profily**.

## Shrnutí

Tato sekce zachovává výchozího poskytovatele shrnutí a předvolbu funkce
**Vícenásobné shrnování** účtu. Profil bez připnutého poskytovatele shrnutí
použije Vaši volbu pro shrnutí, výchozího poskytovatele Organizace pro shrnutí,
poté Vašeho prvního povoleného poskytovatele chatu a nakonec nejstaršího povoleného poskytovatele chatu Organizace. Automatické názvy a shrnutí, jazyk a formát výstupu a chování funkce
**Vícenásobné shrnování** v profilu se nastavují v
sekci **Profily**. Šablony shrnutí, které jste před zavedením profilů vytvořili
nebo upravili, zůstávají jen pro čtení pod **Šablony z doby před profily**;
pomocí **Zkopírovat do profilu** je můžete dál upravovat.

## Zobrazení

![Nastavení zobrazení](images/cs-CZ/settings-display.png)

**Jazyk** (Angličtina nebo Čeština), způsob zobrazení data, pořadí seznamu nahrávek, počet nahrávek na stránce a motiv.

**Časové pásmo** používá volbu **Automaticky (podle prohlížeče)**, dokud z prohledávatelného seznamu nevyberete pásmo IANA. Osoby s oprávněním `access.manage` zde mohou nastavit také **Časové pásmo Organizace**. Časy na stránkách používají Vaši výslovnou volbu, poté pásmo prohlížeče, výchozí pásmo Organizace a nakonec UTC. Práce bez prohlížeče používá Vaši volbu, výchozí pásmo Organizace a nakonec UTC. Export agendy do Markdownu i Kalendáře používá výsledné pásmo toho, kdo exportuje.

<span id="the-other-sections" />

## Ostatní sekce

- **Účet Plaud**: připojení, opětovné připojení či odpojení účtu diktafonu.
- **Synchronizace**: automatická synchronizace a interval jejího spouštění.
- **Přehrávání**: výchozí rychlost a hlasitost, automatické přehrání další nahrávky, zobrazení vlnového průběhu nebo ukazatele postupu.
- **Oznámení**: oznámení v prohlížeči, e-mailem nebo přes Bark na nové nahrávky.
- **Úložiště**: zabrané místo a [Automatické mazání starých dat](exports-backups-retention.md#deleting-old-data-automatically).
- **Export/Záloha**: [exporty a zálohy](exports-backups-retention.md#backups).
- **Pošta** (pokud Vaše instance přijímá poštu): Vaše adresy, tajné adresy a záznam doručení. Viz [Pošta](mail.md).
- **Nahrávání schůzek**: instalace rozšíření prohlížeče z Internetového obchodu Chrome a jeho propojení, nebo vytvoření klíče pro ruční propojení. Viz [Nahrávání schůzek](../guides/meeting-recorder.mdx).
- **API klíče** a **Webhooky**: propojení Klepny s dalšími nástroji.
- **Účet Google**: propojení Google účtu používaného pro [exporty na Google Drive](exports-backups-retention.md#to-google-drive) a pro Kalendář a Meet.
- **Přístupy** (pro ty, kdo spravují přístup, při přístupu od poskytovatele identity): kdo smí Klepnu používat, spravovat Organizaci nebo spravovat přístup. Viz [Pro administrátory](administrators.md#access-from-the-identity-provider).

Přístup ke Kalendáři a Meet je volitelný a pouze pro čtení. Po připojení používá každý ruční i automatický běh Učení nad zvukem účastníky schůzky vlastníka pro návrhy mluvčích s **?**. Podporovaní poskytovatelé přepisu a následná oprava používají jejich jména pro správný pravopis. Návrhy potvrzujete Vy; nezaškrtnuté odhady zůstávají nepotvrzené. Kontrola ukazuje pozvání, účast v Meet, důkaz v přepisu nebo odhad s vysvětlením. Nepoužívají se e-maily účastníků ani hlasová data.

**Agenda** je položka, kterou v Klepně připravujete pro **schůzku** nebo událost. Volby **Připravit agendu**, **Nastavení agendy** a **Smazat agendu** pracují s touto položkou. Smazáním agendy se odstraní její body a poznámky; událost v Google Kalendáři i agenda dříve zapsaná do události zůstávají. Změny úkolů provedené během schůzky platí dál. Zápis agendy do Kalendáře je samostatná akce pořadatele s výslovným souhlasem se zápisem.

Agendu lze stejně jako nahrávku zařadit do několika složek pomocí **Přidat do složky**, přesunout nebo odebrat ze složky pomocí **×** na jejím štítku. Příprava spojuje aktivitu ze všech jejích složek. Odebráním posledního zařazení agenda zůstane ve Vaší knihovně. Agenda již připojená a sloučená s nahrávkou je jen pro čtení.

Dále: [Klepna v Claude](claude.md)
