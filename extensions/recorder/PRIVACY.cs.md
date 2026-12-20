# Zásady ochrany soukromí rozšíření Klepna – nahrávání schůzek

Aktualizováno: 20. prosince 2026 (verze 0.12.0)

Tyto zásady popisují **rozšíření prohlížeče Klepna – nahrávání schůzek**. Nenahrazují zásady ochrany soukromí serveru Klepny ani jiných služeb, které si zvolíte.

## Jaká data rozšíření zpracovává

Při nastavení rozšíření požádá o přístup k mikrofonu a krátce otevře a zastaví zkušební zvukový stream. Tento zkušební zvuk neukládá ani neodesílá. Pokud přístup před nahráváním chybí, musíte mikrofon povolit nebo výslovně zvolit nahrávání bez něj. Rozšíření sděluje po souhlasu s nakládáním s daty stav oprávnění mikrofonu webu právě nastavovaného nebo propojeného serveru prostřednictvím stávajícího kanálu pro rozpoznání a propojení; po souhlasu jej mohou prostřednictvím deklarovaného přímého kanálu pro nastavení získat také stránky pro místní vývoj na localhostu. U služeb Meet, Teams a webového Zoomu jsou výzvy k nahrávání ve výchozím nastavení zapnuté, pokud vaše uložená volba nebo nastavení serveru neurčí jinak. Výzva nikdy nespustí nahrávání bez vašeho zásahu a potvrzení upozornění účastníkům.

- Když spustíte nahrávání, rozšíření zachytává zvuk mikrofonu a zvuk vybrané karty se schůzkou nebo systémový zvuk zvolený v dialogu Chromu.
- Pokud server podporuje snímky obrazovky, můžete při nahrávání karty pořídit snímek její viditelné části. Video rozšíření nikdy nenahrává. Obraz si od prohlížeče vyžádá jen po kliknutí na fotoaparát nebo stisknutí klávesové zkratky. Oprávnění `activeTab` mu dává dočasný přístup k dané kartě. Každý snímek před zápisem zašifruje stejně jako zvuk a odešle ho s časem v nahrávce pouze do propojené Klepny. Pro snímky platí stejná výhrada k dočasnému ukládání uvnitř Chromu jako pro zvuk. Náhledy se v paměti drží do zastavení nahrávání. Vyskakovací okno i boční panel při zavření uvolní vlastní kopie náhledů. Štítek na stránce schůzky dostává jen čas a počet snímků. Před zastavením můžete snímek smazat a krátce nato smazání vrátit. Už odeslaný snímek se k nahrávce připojí, jen pokud jste ho při zastavení ponechali a server jej přijal. Snímek, který smažete až po odeslání, zůstane na serveru do uložení nahrávky a server ho pak smaže.
- Nahrávka se uloží společně se svými snímky. Dokud nejsou odeslané všechny, čeká zašifrovaná v tomto prohlížeči a rozšíření odesílání opakuje. Uložit ji bez neodeslaných snímků můžete jen vy sami. Pokud po uložení nahrávky zůstanou snímky v prohlížeči, zůstanou tam zašifrované až do zahození. Vyskakovací okno, boční panel a Možnosti vysvětlí, které snímky chybí, a nabídnou zahození místních snímků.
- Pokud zapnete rozpoznávání schůzek, kontroluje adresy a stav zvuku karet prohlížeče, aby rozpoznalo podporované služby a nabídlo nahrávání. Historii prohlížení ani adresy karet neodesílá.
- Do úložiště rozšíření ukládá adresu serveru, nastavení, náhodný identifikátor instalace a stav nahrávání. Identifikátor instalace sdílí po souhlasu s nakládáním s daty pouze s právě nastavovaným nebo propojeným serverem, mimo jiné pro zneplatnění starších klíčů této instalace; stránky pro místní vývoj na localhostu mohou používat také deklarovaný přímý kanál pro nastavení. Nejde o otisk zařízení ani o tajný údaj. Klíč pro nahrávání může vytvářet nahrávky a vyhledávat názvy složek pro jejich zařazení, a na podporovaných serverech číst a upravovat viditelné agendy, ale nemůže číst nahrávky. Před uložením do `chrome.storage.local` ho šifruje. Neexportovatelný klíč Web Crypto ukládá do IndexedDB rozšíření. Toto opatření brání běžnému čtení místního úložiště, ale kód spuštěný v rozšíření nebo osoba s kopií celého profilu prohlížeče může klíč stále použít.
- Když Chrome odmítne nahrát kartu přímo a rozšíření místo toho otevře výběr zdroje v Chromu, uchová v `chrome.storage.local` posledních deset odmítnutí: čas, text chyby od Chromu, zda nahrávání spustilo okno rozšíření, boční panel, ikona nebo zkratka, jak dlouho před odmítnutím jste na té kartě použili ikonu, zkratku nebo okno rozšíření, zda se stránka mezitím znovu načetla nebo skončilo nahrávání té karty, a verzi Chromu a rozšíření. Pro výpočet těchto časů si do zavření karty drží časové údaje karty v dočasném úložišti relace rozšíření. Odmítnutí neobsahují adresu stránky, název, místnost, server ani účet, nikam se neodesílají a zůstanou, dokud je v Možnostech nevymažete nebo rozšíření neodeberete. Možnosti je umí zkopírovat do hlášení problému.
- Každou přibližně pětisekundovou zvukovou část šifruje před zápisem do soukromého souborového systému Chromu. Aktualizovaný server poskytuje veřejný klíč pro váš účet. Každou nahrávku při tomto propojení rozšíření zašifruje tak, aby ji mohl dešifrovat jen váš server, i když je nedostupný. Starší servery vydávají klíč při spuštění nahrávání. Šifrované části odesílá na zvolený server přes HTTPS. Server je dešifruje pro běžné uložení, přepis a export. Metadata pro obnovení obsahují čas začátku a konce nahrávky, vybranou složku a identifikátor vybrané agendy. Název agendy zůstává jen v úložišti relace prohlížeče. Pokud server poskytne neprůhledný identifikátor účtu, rozšíření jej uloží s metadaty, aby části zůstaly přiřazené k vašemu účtu. Šifrované části zabírají místo v prohlížeči, dokud server nepotvrdí dokončení nebo je výslovně nezahodíte. Při zahození neodeslané nahrávky může rozšíření požádat server o zrušení relace, aniž by odeslalo zvuk. Rozšíření je po uplynutí času nemaže. V Možnostech vidíte, kolik místa zabírají. Pád prohlížeče či plný disk může nahrávání přerušit; obnovitelný může být jen ověřený začátek. Samotný prohlížeč může při práci se zvukem dočasně ukládat data mimo šifrované úložiště rozšíření.
- Během nahrávání si proces na pozadí v dočasném úložišti relace rozšíření pamatuje čas, kdy byl zvolený zdroj zvuku naposledy hlasitější než úroveň řeči. Vychází přitom z úrovní, které už počítá pro ukazatele. Zastavení do 15 sekund od tohoto času si nejdřív vyžádá potvrzení v ovládání nahrávání nebo v malém okně rozšíření. Čas patří jen ke stavu probíhajícího nahrávání, neobsahuje zvuk a nikam se neodesílá.
- Když nahráváte přes výběr zdroje v Chromu a během těchto 15 sekund stisknete v Chromu **Zastavit sdílení**, mikrofon dál nahrává do stejné šifrované nahrávky. Okno nahrávání, oznámení, vyskakovací okno rozšíření a štítek na stránce schůzky upozorní, že se nahrává jen váš mikrofon, a okno nahrávání nabídne zdroj znovu nasdílet. Pokud do 5 minut nic nenasdílíte, nahrávání se zastaví a uloží. Čas konce sdílení se drží se stavem nahrávání v dočasném úložišti relace rozšíření a nikam se neodesílá. Bez funkčního mikrofonu, po 15 sekundách ticha nebo při přímém nahrávání karty **Zastavit sdílení** nahrávání ukončí.
- Přehratelná místní kopie se automaticky nestahuje. Po dokončení záznamu na serveru ji můžete stáhnout na stránce nahrávky po přihlášení do Klepny. Stažený soubor zůstane v počítači, dokud jej nesmažete.

## Volitelná výzva přímo ve schůzce

Teprve po zapnutí **Výzvy ve schůzce** a povolení volitelného přístupu v Chromu
běží izolovaný skript lišty na Google Meetu (`meet.google.com`), webovém Zoomu
(`zoom.us`), Microsoft Teams (`teams.microsoft.com`, `teams.live.com`,
`teams.cloud.microsoft`), Webexu (`webex.com`) a Whereby (`whereby.com`), včetně
jejich subdomén. Chrome pro těchto sedm adres zobrazí obecné upozornění
**Čtení a úprava dat na různých webech**, nikoli seznam jednotlivých webů. Ovládání zobrazuje jen v podporovaných místnostech schůzek.
Nečte obsah stránek, neprovádí síťové požadavky a nikam neodesílá obsah stránek. Komunikuje pouze s procesem rozšíření na pozadí kvůli
ovládání nahrávání a výběru složky. Pokud je štítek rozbalený a karta, ze které jste nahrávání spustili, je
viditelná, proces předává izolovanému skriptu celkovou úroveň a úrovně čtyř
frekvenčních pásem mikrofonu a zvoleného zdroje probíhající nahrávky.
Platí to i při nahrávání jiné karty, okna nebo obrazovky. Skript nedostává zvukové vzorky
a hodnoty neposílá webu schůzky ani propojenému serveru. Hledání složek používá
již propojený server;
klíč pro nahrávání se stránce schůzky nezpřístupňuje. Vypnutí přepínače odebere
přístup k těmto webům, odregistruje skript a skryje jeho ovládání. Bez tohoto
volitelného přístupu zůstává systémové oznámení. Na kartě s agendou ikona přepíná boční panel. Při ručním nahrávání potvrzujete
upozornění pro účastníky tlačítkem nahrávání v okně rozšíření nebo v bočním
panelu. Výzva také ukazuje případnou klávesovou zkratku pro potvrzení souhlasu
a přímé spuštění. Potřebný souhlas účastníků si zajistíte sami.

Stránka schůzky může prostřednictvím posluchačů klávesnice ve fázi zachytávání sledovat stisky kláves při hledání složek v liště Klepny.

## Agendy schůzek

Pokud server podporuje agendy, rozšíření z propojeného serveru načítá názvy a časy
viditelných schůzek, složky, body, poznámky, jména pozvaných a autorů, texty úkolů,
řešitele a poznámky k úkolům. Tento obsah agendy ukládá pouze do dočasného úložiště
relace rozšíření. Agendy s časem na
nejbližších 24 hodin uchovává v dočasném úložišti relace rozšíření pro připomínky.
Agendu zobrazuje v bočním panelu Chromu nebo v malém okně rozšíření. Boční panel
povolí pro jednotlivou kartu po kliknutí na otevření agendy. Připojení přes Meet z vyskakovacího
okna nebo panelu otevře agendu na nové kartě se schůzkou; ostatní karty si ponechají vlastní panely.
Připojení z oznámení Kalendáře otevře kartu se schůzkou a přiřadí jí agendu, kterou otevřete
kliknutím na ikonu na liště. Připomínky
a nabídku v liště lze vypnout samostatně. Serverům bez podpory agend neposílá
žádné požadavky na agendy a nahrávání funguje jako dosud.

Při párování podporované schůzky proces na pozadí odesílá na propojený server
pouze kanonický identifikátor místnosti odvozený z adresy karty a aktuální čas.
Identifikátor obsahuje platformu a její ID místnosti, například `zoom:01234567890`.
Proces jej posílá v parametru dotazu a může ho uchovat v dočasném úložišti
relace rozšíření pro párování místnosti a probíhající nahrávání. Server může
identifikátor uchovat v šifrovaném snímku události Kalendáře u agendy.
U starších serverů proces odesílá kód místnosti Meetu a ostatní platformy páruje podle času.
Odkazy pro připojení ke schůzce přicházejí pouze prostřednictvím níže popsané funkce Kalendáře. Rozšíření nesbírá obsah
stránek ani další zvuk. Izolovaná lišta zobrazuje údaje agendy ze serveru a posílá
jen ovládací zprávy procesu na pozadí; klíč se stránce schůzky nezpřístupňuje.
Zaškrtnutí bodů, poznámky a zaškrtnutí či odškrtnutí dokončení úkolů ukládá
na váš server. Změna úkolu mění skutečný úkol podle vašich stávajících oprávnění.
ID vybrané agendy zůstává v metadatech pro obnovení odesílání do
dokončení nebo zahození nahrávky; ID se posílá při dokončení. Při odpojení nebo novém propojení se dočasné agendy a volby smažou.
Názvy v připomínkách mohou být viditelné v systémových oznámeních; připomínky
můžete vypnout v Možnostech.

## Agendy v místnosti a sdílení z panelu

Pokud server podporuje kanonické identifikátory místností, může relace probíhajícího
nahrávání na podporované platformě obsahovat ověřený identifikátor místnosti.
Panel jej odesílá při otevření, změně výběru a každou minutu. ID agendy připojí jen při výslovném
výběru v tomto panelu nebo přes Připojit. Automaticky nalezenou či sledovanou agendu
nesděluje jako vlastní výběr.
Proces na pozadí odvozuje identifikátor z dané karty a celou adresu vynechává.
V relacích nahrávání a údajích o přítomnosti server ukládá HMAC-SHA256 otisk
identifikátoru s klíčem odvozeným ze svého stávajícího tajemství.
Zavření panelu nebo odchod ze schůzky zastaví hlášení. Přítomnost může zůstat viditelná
a ovlivňovat párování i seznam lidí, než přibližně do tří minut od posledního hlášení vyprší.
Zastaralé řádky odstraňuje hodinový úklid. Samostatný čas zápisu zachová
dvacetisekundový limit obnovování pro uživatele.

Ve vlastním nasazení v režimu Organizace vidí vlastník agendy jména aktivních členů, kteří mají na stejné
schůzce otevřený panel nahrávání a agendu nevidí, pouze pokud je agenda navázaná na
vlastní událost této schůzky v Google Kalendáři, načtenou přes připojený účet
Google vlastníka. Při použití kanonických identifikátorů musí událost
odkazovat na jedinou podporovanou místnost. Původní vyhledávání používá kód
Meetu z události.
Seznam dostává jen vlastník a jen on z panelu posílá pozvánky. Aktivní člen bez přístupu
zjistí jen to, že existuje agenda s omezeným přístupem, bez jejího názvu, ID, vlastníka či seznamu lidí,
kteří ji nahrávají. Pozvánka svému příjemci zpřístupní název agendy, plánovaný čas a jméno
sdílejícího. Přijetí použije vybranou vlastní soukromou složku a stejná pravidla
přístupu a zařazení jako web; odmítnutí přístup neudělí. Údaje pozvánek a lidí zůstávají
v paměti panelu nebo v dočasném úložišti relace rozšíření. U starších serverů
s podporou místností obsahují požadavky na relaci a hlášení přítomnosti kód
místnosti Meetu. Párování s Kalendářem může tento kód posílat i serverům
se základní podporou agend.

## Kdo nahrává tuto schůzku

Když na podporovaném vlastním serveru Klepny s Organizací nahráváte kartu se
schůzkou, rozšíření každých 20 sekund hlásí propojenému serveru, že nahrávání
probíhá a ve které místnosti. Posílá identifikátor místnosti odvozený z adresy
karty. Server jej ukládá jako jednosměrný otisk s tajným klíčem. Když jiný člen
Organizace otevře okno nebo boční panel rozšíření na aktivní kartě s touto
schůzkou, jeho rozšíření pošle identifikátor místnosti a zjistí, kdo nahrává.
Platí to i během jeho vlastního nahrávání.
Po dobu nahrávání mu upozornění ukáže pouze vaše zobrazované jméno. Výsledek
si rozšíření pamatuje nejvýše 30 sekund. Dobu dotazu započítá do nejkratší zbývající
platnosti oznámení, kterou uvedl server. Pokud hlášení přestanou přicházet,
platnost oznámení vyprší do jedné minuty od posledního hlášení.
Při nahrávání přes výběr zdroje v Chromu
se přítomnost v místnosti nesdílí.

## Schůzky z Kalendáře a živá spolupráce

Na podporovaných serverech rozšíření získá název, čas začátku a konce, ověřený odkaz na Meet a e-mail připojeného účtu Google pro vaši nejbližší vlastní schůzku v hlavním kalendáři (pořadatel nebo pozvaný, který neodmítl). Odkaz vybere tento účet pomocí `authuser`. Údaje zůstávají v dočasném úložišti relace rozšíření a při změně propojení či souhlasu se smažou. Na pozadí se Kalendář kontroluje nejvýš každých pět minut; při otevření okna či panelu pouze po uplynutí jedné minuty od posledního načtení. Připojení otevře Meet a nikdy nespustí nahrávání. Nová karta je v dočasném úložišti relace přiřazená k ID agendy, konci schůzky a ověřenému kódu místnosti s identitou aktuálního propojení. Přiřazení se odstraní při opuštění místnosti, zavření karty, konci události nebo změně propojení či souhlasu. Volitelné systémové oznámení může zobrazit název schůzky. Jeho předstih a vypnutí najdete v Možnostech. Pokud už máte místnost otevřenou, oznámení nepřijde.

Po dobu otevření panelu agendy přicházejí změny přes ověřený kanál událostí. Společné textové úpravy i jména kolegů, kteří schůzku nahrávají, se vyměňují pouze s propojeným serverem podle stávajících oprávnění. Textové dokumenty jsou jen v paměti panelu, nikoli v trvalém úložišti rozšíření. Výběr agendy při spuštění nebo její úprava během nahrávání může oznámit agendu ostatním oprávněným čtenářům a připojit ji k nahrávce; Změnit agendu nabízí i volbu Bez agendy. Rozšíření si místně pamatuje ID nedávných složek a připomenutých výskytů schůzek. Rozšíření nenačítá vzdálený kód.

## Kam se data odesílají

Rozšíření odesílá zvuk a údaje o nahrávání přímo na **adresu serveru Klepny, kterou při propojení povolíte**, s použitím klíče pro nahrávání. Ze stejného serveru načítá nastavení nahrávání. Vzdálený server musí používat HTTPS; pro místní vývoj na `localhost` lze použít HTTP. Rozšíření neposílá nahrávky na server vybraný vydavatelem rozšíření a nepoužívá je k reklamě, analytice ani prodeji.

Po přijetí dat o nich rozhoduje provozovatel serveru: o ukládání, době uchování, přepisu, použití služeb AI či úložišť, přístupu, exportu a mazání. Pokud provozujete vlastní server, odpovídáte za jeho nastavení a za informace či zásady ochrany soukromí, které pro něj vyžadují právní předpisy. Pokud server provozuje někdo jiný, před propojením si přečtěte jeho zásady. Vlastní server může podle nastavení provozovatele předávat data dalším službám; rozšíření to nemůže řídit.

## Nahrávání dalších osob

Vy rozhodujete, kdy spustíte nahrávání a který server je obdrží. Informujte účastníky schůzky a získejte souhlas, pokud jej vyžadují právní předpisy nebo pravidla schůzky. Kliknutím na **Souhlas potvrzen · Nahrávat** potvrdíte připomenutí; samo o sobě to nezískává souhlas ostatních účastníků.

## Vaše možnosti

Můžete zastavit nahrávání, změnit cílový server, zneplatnit klíč na serveru, zahodit šifrované části v prohlížeči a rozšíření odebrat. Čekající části jsou vázané na původní server a účet; změna serveru je nezpřístupní jinde. Smazání staženého souboru nebo vyrovnávací paměti neodstraní nahrávku již přijatou serverem. Pro smazání na serveru použijte jeho ovládací prvky nebo kontaktujte provozovatele. Při odebrání rozšíření prohlížeč běžně odstraní jeho úložiště, stažené soubory a kopie na serveru však zůstávají.

## Změny zásad a kontakt

Při změně nakládání s daty v rozšíření tyto zásady aktualizujeme a tam, kde je to vyžadováno, požádáme o nový souhlas. S dotazy k rozšíření kontaktujte vydavatele, od kterého jste jej získali. Dotazy ke zpracování dat na vlastním serveru směřujte na jeho provozovatele.
