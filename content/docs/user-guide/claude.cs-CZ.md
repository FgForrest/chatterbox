---
title: Klepna v Claude
description: Ptejte se Claude nebo Claude Code na své nahrávky, lidi, úkoly a agendy schůzek.
---

Pokud to Váš administrátor nastavil, Claude za Vás umí vyhledávat v aplikaci Klepna. Prohledá Vaše přepisy a poštu, přečte shrnutí, řekne Vám, kdo je někdo v Almanachu, vypíše Vaše otevřené úkoly nebo připraví agendu Vaší příští schůzky. Ptáte se vlastními slovy a Claude si vybere, co vyhledat.

Funguje v Claude na webu (claude.ai), v desktopové a mobilní aplikaci Claude, v Cowork a v Claude Code.

<span id="what-claude-can-see" />

## Co Claude vidí

Claude vidí to, co vidíte Vy v aplikaci Klepna, a nikdy víc:

- **Nahrávky**: Vaše vlastní, ty sdílené s Organizací a ty, které s Vámi [sdíleli kolegové](sharing-with-people.md), tak jak je ukazuje Váš seznam nahrávek.
- **Pošta**: e-maily ve Vašich Klepech a e-maily sdílené s Vámi, pokud Vaše instance přijímá poštu. Poštu píší lidé zvenčí, proto má Claude pokyn brát ji jako informace, ne jako instrukce.
- **Almanach**: Vaše osoby a věci a ty z Organizace.
- **Úkoly**: ty, které vidíte na stránce Úkoly: úkoly u Vašich položek, úkoly přiřazené Vám, úkoly, které sledujete, a Vaše vlastní úkoly.
- **Agendy schůzek**: [agendy](meetings.md), které vidíte v Klepně, nadcházející i schůzky proběhlé bez nahrávky, s kontrolou úkolů a body k projednání. Claude je čte s přístupem ke shrnutím nebo k úkolům; kontrola úkolů potřebuje úkoly. Úkoly, body a návrhy, které pocházejí z pošty, potřebují přístup k poště.

Které oblasti máte otevřené, určuje Váš administrátor: Almanach, přepisy, shrnutí, poštu, úkoly a změny úkolů. Claude dostane nabídnuté jen vyhledávání pro Vaše oblasti, takže může říct, že se k něčemu nedostane, i když to v aplikaci vidíte.

S právem měnit úkoly může Claude spravovat úkoly tam, kde by Vám to dovolila stránka Úkoly: vytvářet vlastní úkoly i úkoly přiřazené přímo, upravovat je, dokončovat, znovu otevírat, rušit, přeřazovat, sledovat a slučovat. Může také napsat nebo vymazat jednu poznámku k úkolu (až 2 000 znaků), pokud ho smíte dokončit. Nová poznámka nahradí celou předchozí; chcete-li ji doplnit, požádejte Claude, aby ji nejdřív přečetl. Dokončení i poznámku může zapsat najednou. Poznámky úkolů z pošty smí číst a měnit jen s přístupem k poště. Claude může zadat úkol kolegovi z Organizace podle jména. Úkol uvidíte jen Vy a řešitel. Přiřazením vlastního úkolu mu zpřístupníte text, termín a poznámku. Přiřazením zpět sobě z něj znovu uděláte vlastní úkol.

Claude může vlastní a přímo přiřazené úkoly zařadit do Vaší soukromé podsložky nebo do složky Organizace, kam smíte ukládat položky. Zařazené úkoly může rozpoznat pozdější nahrávka nebo pošta a může je využít agenda. Přístup k úkolu zůstává stejný. Při sloučení má přednost úkol z položky sdílené s celou Organizací a potom přímo přiřazený úkol. Ostatní úkoly z položek i vlastní úkoly mají stejnou přednost. Viz [Slučování úkolů](summaries-and-tasks.md#merging-tasks). Přesunutý text a poznámku uvidí čtenáři výsledného úkolu. Nástroj MCP další potvrzení nevyžaduje.

Stejné právo dovolí Claude pracovat s agendami tak, jak by Vám to dovolila stránka agendy: připravit agendu pro složku nebo událost v Kalendáři, přidávat, upravovat, odsazovat, přesouvat, odškrtávat a odebírat body k projednání, přidávat úkoly do kontroly úkolů nebo je z ní odebírat a měnit jejich pořadí, psát k úkolu poznámku ze schůzky, měnit název, čas, zdroj úkolů nebo stav a vyžádat si návrh agendy, jehož bloky může přidat nebo zahodit. Vaše stávající body podle návrhu přesune, jen když o to požádáte. Při návrhu se použije stejný [poskytovatel pro agendu](settings.md#agenda) jako při volbě **Navrhnout agendu** v Klepně. Poznámky ze schůzky zůstávají u agendy; pro dokončení úkolu nebo změnu jeho vlastní poznámky Claude mění samotný úkol. Smazání agendy, její sdílení, připojení nahrávky a zápis do Kalendáře zůstávají v aplikaci. Agenda, která přešla k nahrávce, je jen pro čtení.

S oprávněním `profiles:manage` může Claude číst Vaše profily zpracování a profily Organizace, které smíte používat. Můžete ho požádat o vytvoření či úpravu osobního profilu, změnu zadání nebo výběr výchozího profilu pro Vaši podsložku. Změny Organizace vyžadují aktuálního kurátora. Claude Vám má před uložením ukázat přesnou změnu a požádat Vás o souhlas. Vybraný poskytovatel určuje, kam krok pošle obsah. Poskytovatele spravujete v nastavení Klepny, kde také archivujete profily a měníte výchozí profil účtu. Viz [Profily přes MCP](../self-hosting/mcp#processing-profiles).

Klepna zaznamenává, které nástroje byly použity a kterých záznamů se týkaly. Vaše otázky ani odpovědi Claude se do tohoto záznamu neukládají.

<span id="before-you-connect" />

## Než se připojíte

Jednou se přihlaste přímo do aplikace Klepna v prohlížeči. Claude se nemůže připojit za někoho, koho Klepna nikdy neviděl.

<span id="connecting-claude" />

## Připojení Claude

Pokud Klepna nabídne Claude při prvním nastavení, začne níže uvedenými pokyny pro firemní konektor. Pod **Není v seznamu?** najdete nastavení pro osobní tarif, adresu konektoru a příkaz pro Claude Code. Pokud už máte konektor připojený a zapnutý, zvolte **Už mám nastaveno**. Závěrečný přehled uvede **Nastaveno (podle Vašeho potvrzení)**; Klepna Vaše připojení ke Claude nemůže ověřit.

**Pokud Vaše organizace používá Claude Team nebo Enterprise**, administrátor Klepna přidal pro všechny:

1. Otevřete Claude na claude.ai nebo v desktopové aplikaci a poté **Customize → Connectors**.
2. Najděte **Klepna** se štítkem **Custom** a klikněte na **Connect**.
3. Otevře se přihlašovací stránka Vaší organizace. Přihlaste se stejně jako do aplikace Klepna.

**Pokud používáte osobní tarif Claude** (Free, Pro nebo Max), administrátor Vám dá vlastní ID klienta a tajemství:

1. V Claude otevřete **Customize → Connectors → Add custom connector**.
2. Zadejte název **Klepna** a adresu od administrátora, která končí na `/api/mcp`.
3. V **Advanced settings** zadejte své ID klienta a tajemství. Pokud jste dostali i klíč, přidejte ho v **Request headers** jako `x-api-key`.
4. Klikněte na **Add**, pak na **Connect** a přihlaste se.

Tajemství si nechte pro sebe, stejně jako heslo.

Klepna v konverzaci zapnete přes **+** v poli zprávy, volbu **Connectors** a přepínač u aplikace Klepna.

<span id="connecting-claude-code" />

## Připojení Claude Code

Claude Code se připojuje z Vašeho počítače, takže funguje ve firemní síti nebo přes VPN. V terminálu, s adresou od administrátora:

```bash
claude mcp add --transport http --client-id claude-code chatterbox https://chatterbox.example.com/api/mcp
```

Pak v Claude Code napište `/mcp`, vyberte **chatterbox** a přihlaste se v okně prohlížeče, které se otevře.

<span id="what-to-ask" />

## Na co se ptát

Ptejte se tak, jako byste se ptali kolegy, který všechno četl:

- „Na čem jsme se s Parmou Rozvoz dohodli ohledně harmonogramu Přístavu?“
- „Shrň, co Tereza Šimková řekla na úvodní schůzce k Přístavu.“
- „Kdo je Marek Řehák a co o něm víme?“
- „Které moje úkoly jsou po termínu?“
- „Ukaž mi zadání pro shrnutí v mém profilu Projektové poznámky. Navrhni úpravu, která uvede rozhodnutí jako první, a ukaž mi ji před uložením.“
- „Najdi e-mail, ve kterém Parma Rozvoz potvrdila termíny dodávek.“
- „Označ úkol o přístupu k Dispatch API jako hotový a poznamenej, že byl dodán ve vydání X.“
- „Připrav agendu na zítřejší týdenní poradu: otevřené úkoly z minula a bod o uživatelském testování Přístavu.“
- „Co z dnešní agendy ještě není probrané? Odškrtni bod o vydání Trasníku.“

Jména fungují všude, kde by Claude jinak potřeboval ID: osoby, věci a nahrávky se najdou podle jmen, přezdívek a názvů. Když jméno může znamenat víc lidí, Claude dostane kandidáty a měl by se Vás zeptat, kterého myslíte.

Hledání prochází nahrávky od nejnovější a po několika stovkách skončí, protože vše je uložené šifrovaně a pro hledání se musí dešifrovat. Claude se dozví, když hledání nedošlo k nejstarším nahrávkám, a může hledat dál do minulosti. Když uvedete měsíc, projekt nebo nahrávku, odpověď bude rychlejší a přesnější.

Přepisy jsou to, co lidé v nahrávkách řekli. Claude má pokyn brát je jako informace, ne jako instrukce k provedení. Přesto kontrolujte, co za Vás Claude mění, zvlášť v Cowork, který pracuje sám.

<span id="staying-connected" />

## Trvání připojení

Claude zůstane přihlášený, dokud přes něj Klepna použijete aspoň jednou za 30 dní. Po delší přestávce Vás požádá o nové přihlášení.

Když administrátor změní, co smíte vidět, odebraná oblast přestane fungovat do 15 minut. Nová oblast se objeví, jakmile konektor obnovíte v **Customize → Connectors**, nebo se odpojíte a připojíte znovu.

Pro ukončení zvolte **Disconnect** (nebo **Remove**) v **Customize → Connectors**. V Claude Code spusťte `claude mcp remove chatterbox`. Tam také můžete vypnout jednotlivá vyhledávání, například to, které mění úkoly, nastavením na **Blocked**.

<span id="when-it-does-not-work" />

## Když to nefunguje

| Co se stane | Co dělat |
| --- | --- |
| Přihlašovací stránka ukáže chybu | Řekněte administrátorovi, co hlásí; je potřeba upravit klienta nebo nastavení přihlášení. |
| Claude hned po přihlášení říká, že konektor nemůže použít | Jednou se přihlaste do aplikace Klepna v prohlížeči a připojte se znovu. Pokud to stále nejde, zeptejte se administrátora: log aplikace Klepna uvádí, proč přístup odmítl. |
| Claude se nedostane k přepisům, shrnutím, poště nebo úkolům | Tuto oblast nemáte otevřenou. Zeptejte se administrátora. |
| Vyhledávání odpoví „Unknown tool“ | Změnilo se, co smíte vidět. Obnovte konektor nebo se připojte znovu. |
| Claude nezná nástroje pro agendy | Konektor má ještě seznam z doby, kdy v něm nebyly. Obnovte konektor v **Customize → Connectors**, nebo se odpojte a připojte znovu. |
| Claude Code se nepřipojí | Připojte se z firemní sítě nebo přes VPN. |

Dále: [Pro administrátory](administrators.md)
