#!/usr/bin/env bash
# Retake the user guide's screenshots from the seeded demo stack.
# Usage: capture.sh [section...]   (no section: all of them, in order)
# See docs/user-guide/demo/README.md.
set -euo pipefail

repo="$(cd "$(dirname "$0")/../../.." && pwd)"
images="$repo/content/docs/user-guide/images"
locale="${USER_GUIDE_LOCALE:-en}"
case "$locale" in
    en) ;;
    cs-CZ) images="$images/cs-CZ" ;;
    *) printf 'Unsupported USER_GUIDE_LOCALE: %s\n' "$locale" >&2; exit 1 ;;
esac
images="${USER_GUIDE_IMAGES:-$images}"
scale="${USER_GUIDE_SCALE:-1}"
if [[ ! "$scale" =~ ^[1-3]$ ]]; then
    printf 'USER_GUIDE_SCALE must be 1, 2 or 3: %s\n' "$scale" >&2
    exit 1
fi
app="${USER_GUIDE_APP_URL:-http://localhost:3312}"
project="${USER_GUIDE_PROJECT:-riffado-user-guide}"
session="${USER_GUIDE_BROWSER_SESSION:-riffado-user-guide}"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
mkdir -p "$images"
cd "$repo"

# App labels from messages/cs-CZ.json, including their rendered forms.
# Fixture names come from src/lib/demo/user-guide/fixtures.ts.
declare -A labels=()
if [[ "$locale" == cs-CZ ]]; then
    while IFS='|' read -r english czech; do
        labels["$english"]="$czech"
    done <<'CZECH'
Email|E-mail
Password|Heslo
SIGN IN|PŘIHLÁSIT SE
Account menu|Menu účtu
Re-run setup|Spustit nastavení znovu
Next|Další
Skip|Přeskočit
Setup complete|Nastavení je hotové
Get started|Začít
Current location|Aktuální umístění
Needs review 1|Potřebuje zkontrolovat 1
All · Newest|Vše · Nejnovější
Erase recording artifacts|Vymazat artefakty nahrávky
Add to folder|Přidat do složky
Estimated AI spend|Odhadované výdaje za AI
Categorize recording|Zařadit nahrávku
Workflow|Průběh zpracování
View transcript|Zobrazit přepis
Transcription|Přepis
Transcript speakers|Přepis mluvčích
Pause|Pozastavit
Original text|Původní znění
Review Learn|Zkontrolovat poznatky
View summary|Zobrazit shrnutí
Summary|Shrnutí
Change summary profile|Změnit profil shrnutí
Processing profile|Profil
Task review|Kontrola úkolů
You spoke of tasks you already have|Mluvili jste o úkolech, které už máte
Keep open|Nechat otevřený
Mark as done|Dokončit
Merge into an earlier task|Sloučit do dřívějšího úkolu
Request read and write access to the Bluefin dispatch API|Požádat o přístup pro čtení i zápis v dispečerském API firmy Parma
Recruit five or six business customers for the tracking page sessions|Sehnat pět nebo šest firemních zákazníků na test stránky sledování zásilek
Folder tasks|Úkoly ve složce
Folder settings|Nastavení složky
Change|Změnit
Configure|Nastavit
Add filesystem export|Přidat export do souborového systému
Edit Recordings|Upravit Nahrávky
Import a list|Importovat seznam
Preview|Náhled
Edit Claude Code · claude-sonnet-5|Upravit Claude Code · claude-sonnet-5
Multi-pass summarization|Vícenásobné shrnování
Auto-delete old data|Automaticky mazat stará data
Help|Nápověda
Search Chatter|Hledat v Klepech
1 · Tasks by person|1 · Úkoly podle lidí
2 · Discussion points|2 · Body k projednání
Start meeting|Zahájit schůzku
Collapse tasks by person|Sbalit úkoly podle lidí
Discussed: Confirm the Pathfinder release checklist for Thursday|Probráno: Potvrdit seznam kroků ke čtvrtečnímu vydání Trasníku
Nothing automatic|Bez automatického zpracování
Knowledge|Znalosti
Review|Kontrola
Tick all: Speakers|Zaškrtnout vše: Mluvčí
Tick all: New facts|Zaškrtnout vše: Nová fakta
Finish review|Dokončit kontrolu
Back|Zpět
Item knowledge|Znalosti položky
Edit summary|Upravit shrnutí
Save|Uložit
Summary remarks|Připomínky ke shrnutí
Mine|Moje
Add task|Přidat úkol
Task text|Text úkolu
Assigned to Me|Přiřazeno: Já
Weekly product sync|Týdenní porada produktového týmu
Ideas for the Q1 roadmap|Nápady do plánu na první čtvrtletí
Design review: driver onboarding|Revize návrhu prvního spuštění pro řidiče
Lecture: field research methods|Přednáška o metodách terénního výzkumu
Call with Lena about pilot scope|Telefonát s Lenkou o rozsahu pilotu
Usability test: tracking page|Test použitelnosti stránky pro sledování zásilek
Harbor proposal follow-up|Přístav – doplnění k nabídce
Weekly sync|Týdenní porada
Morning.|Dobré ráno.
Clients, 4 recordings|Klienti, 4 nahrávky
Bluefin Logistics, 4 recordings|Parma Rozvoz, 4 nahrávky
Usability studies, 1 recording|Testy použitelnosti, 1 nahrávka
Lena Fischer|Lenka Křížová
Priya Raman|Tereza Šimková
Harbor|Přístav
CZECH
fi

t() { printf '%s' "${labels[$1]:-$1}"; }

ab() { agent-browser --session "$session" "$@"; }

# Set the viewport in CSS pixels; USER_GUIDE_SCALE multiplies the image pixels.
viewport() { ab set viewport "$1" "$2" "$scale" >/dev/null; }

js() { ab eval -b "$(printf '%s' "$1" | base64 -w0)" | tr -d '"'; }

# Tag the element holding the text `$2` (or its closest `$3` ancestor) as
# data-shot="$1", for `shot` and `crop` to find.
tag() {
    js "(() => {
        const name = \"$1\", text = \"$(t "$2")\", closest = \"${3:-}\";
        document.querySelectorAll('[data-shot=\"' + name + '\"]')
            .forEach((e) => e.removeAttribute('data-shot'));
        const owners = [...document.querySelectorAll('body *')].filter((e) =>
            [...e.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim() === text));
        for (const owner of owners) {
            const target = closest ? owner.closest(closest) : owner;
            if (target) { target.setAttribute('data-shot', name); return 'ok'; }
        }
        throw new Error('No element holds ' + text);
    })()" >/dev/null
}

selector_of() {
    if [[ "$1" == css:* ]]; then echo "${1#css:}"; else echo "[data-shot=\"$1\"]"; fi
}

# Screenshot one element (a tag or css:<selector>) as `$2`.
shot() {
    local selector
    selector="$(selector_of "$1")"
    ab scrollintoview "$selector" >/dev/null 2>&1 || true
    ab wait 500 >/dev/null
    ab screenshot "$selector" "$images/$2.png" >/dev/null
    echo "  $2.png"
}

# Screenshot the viewport as `$1`.
page() {
    ab wait 600 >/dev/null
    ab screenshot "$images/$1.png" >/dev/null
    echo "  $1.png"
}

# Screenshot the top `$2` pixels of the viewport as `$1`.
top() {
    ab wait 600 >/dev/null
    ab screenshot "$work/viewport.png" >/dev/null
    docker compose -p "$project" -f docker-compose.e2e.yml \
        -f docs/user-guide/demo/docker-compose.demo.yml exec -T app \
        ffmpeg -nostdin -loglevel error -f png_pipe -i pipe:0 -vf "crop=iw:$(($2 * scale)):0:0" \
        -f image2pipe -c:v png pipe:1 <"$work/viewport.png" >"$images/$1.png"
    echo "  $1.png"
}

# Screenshot the viewport, cropped to the box around every element given
# (tags or css:<selector>) plus a margin, as `$1`.
crop() {
    local out="$1" selectors="" item box
    shift
    for item in "$@"; do selectors+="\"$(selector_of "$item" | sed 's/"/\\"/g')\","; done
    ab wait 600 >/dev/null
    box="$(js "(() => {
        const rects = [${selectors}].flatMap((s) =>
            [...document.querySelectorAll(s)].map((e) => e.getBoundingClientRect()))
            .filter((r) => r.width > 0 && r.height > 0);
        if (rects.length === 0) throw new Error('Nothing to crop to');
        const m = 16, W = innerWidth, H = innerHeight;
        const x = Math.max(0, Math.floor(Math.min(...rects.map((r) => r.left)) - m));
        const y = Math.max(0, Math.floor(Math.min(...rects.map((r) => r.top)) - m));
        const r = Math.min(W, Math.ceil(Math.max(...rects.map((r) => r.right)) + m));
        const b = Math.min(H, Math.ceil(Math.max(...rects.map((r) => r.bottom)) + m));
        const d = devicePixelRatio;
        return [(r - x) * d, (b - y) * d, x * d, y * d].map(Math.round).join(':');
    })()")"
    ab screenshot "$work/viewport.png" >/dev/null
    docker compose -p "$project" -f docker-compose.e2e.yml \
        -f docs/user-guide/demo/docker-compose.demo.yml exec -T app \
        ffmpeg -nostdin -loglevel error -f png_pipe -i pipe:0 -vf "crop=$box" \
        -f image2pipe -c:v png pipe:1 <"$work/viewport.png" >"$images/$out.png"
    echo "  $out.png"
}

# Open a page, its header scrolling away instead of covering what a shot
# scrolls to.
open() {
    ab open "$app$1" >/dev/null
    ab wait 2500 >/dev/null
    js "(() => {
        const style = document.createElement('style');
        style.textContent = 'header.sticky { position: static !important; }';
        document.head.append(style);
        return 'ok';
    })()" >/dev/null
}

click_text() { ab find text "$(t "$1")" click >/dev/null; ab wait "${2:-900}" >/dev/null; }
click_role() { ab find role "$1" click --name "$(t "$2")" >/dev/null; }
click_button() { click_role button "$1"; ab wait "${2:-900}" >/dev/null; }
# Click the element holding the text `$1` from script, which no overlay
# can intercept.
click_js() {
    tag clicked "$1"
    js "(() => {
        document.querySelector('[data-shot=\"clicked\"]').click();
        return 'ok';
    })()" >/dev/null
    ab wait "${2:-900}" >/dev/null
}
# Click the `$1` role element labelled `$2` from script, which no overlay can
# intercept.
click_labelled() {
    local label
    label="$(t "$2")"
    js "(() => {
        const target = document.querySelector('[role=\"$1\"][aria-label=\"$label\"]');
        if (!target) throw new Error('No $1 labelled $label');
        target.click();
        return 'ok';
    })()" >/dev/null
    ab wait "${3:-900}" >/dev/null
}
blur() { js "(() => { document.activeElement?.blur(); return 'ok'; })()" >/dev/null; }
dialog() { ab wait 1200 >/dev/null; blur; crop "$1" "css:[role=dialog]"; }
escape() { ab press Escape >/dev/null; ab wait 700 >/dev/null; }
scroll_to() { ab scrollintoview "$(selector_of "$1")" >/dev/null; ab wait 500 >/dev/null; }

sign_in() {
    ab open "$app/login" >/dev/null
    ab cookies clear >/dev/null
    viewport 1440 900
    ab open "$app/login" >/dev/null
    ab find label "$(t "Email")" fill "$1" >/dev/null
    ab find label "$(t "Password")" fill "$2" >/dev/null
    click_button "SIGN IN" 4000
    ab wait 4000 >/dev/null
}

select_recording() {
    open "/dashboard"
    click_text "$1" 2500
}

section_onboarding() {
    open "/dashboard"
    click_button "Account menu"
    click_role menuitem "Re-run setup"
    ab wait 1500 >/dev/null
    page onboarding-welcome
    click_button "Next"
    page onboarding-plaud
    click_button "Skip"
    page onboarding-ai-provider
    while [[ "$(js "(() => [...document.querySelectorAll('h3')].some((heading) => heading.textContent.trim() === '$(t "Setup complete")'))()")" != "true" ]]; do
        click_button "Skip"
    done
    page onboarding-done
    click_button "Get started" 1500
}

section_dashboard() {
    select_recording "Weekly product sync"
    page dashboard
    needs_review
    tag row "Weekly product sync" "button"
    crop recording-list-needs-review "css:[aria-label='$(t "Current location")']" "css:[role=menu]" row
    click_role menuitemcheckbox "Needs review 1"
    escape
}

needs_review() {
    click_button "All · Newest"
    click_role menuitemcheckbox "Needs review 1"
    ab wait 900 >/dev/null
}

section_recording() {
    select_recording "Weekly product sync"
    click_button "Erase recording artifacts"
    crop erase-menu "css:[role=menu]" "css:button[aria-label='$(t "Erase recording artifacts")']"
    escape
    click_role combobox "Add to folder"
    ab wait 1200 >/dev/null
    crop add-to-folder "css:[role=combobox][aria-label='$(t "Add to folder")']" "css:[data-combobox-popup]"
    escape
    ab click "[data-testid='profile-chip']" >/dev/null
    ab wait 1500 >/dev/null
    crop profile-chip-menu "css:[data-testid='processing-folder-row']" "css:[role=menu]"
    escape
    ab click "button[aria-label^='$(t "Estimated AI spend")']" >/dev/null
    ab wait 900 >/dev/null
    tag title "Weekly product sync" "h1"
    crop ai-spend title "css:[role=dialog][aria-label='$(t "Estimated AI spend")']"
    escape
}

section_filing() {
    select_recording "Ideas for the Q1 roadmap"
    tag categorize "Categorize recording" "section"
    scroll_to categorize
    crop categorize-card categorize
}

section_workflow() {
    select_recording "Weekly product sync"
    shot "css:section[aria-label='$(t "Workflow")']" workflow-strip
}

section_transcript() {
    local speakers
    speakers="css:fieldset[aria-label='$(t "Transcript speakers")']"
    select_recording "Weekly product sync"
    click_button "View transcript" 1200
    tag transcript "Transcription" ".bg-card[data-workflow-widget]"
    if [[ "$locale" == cs-CZ ]]; then scroll_to transcript; else scroll_to "$speakers"; fi
    crop transcript-speakers "$speakers" transcript
    ab click "[data-chapter-bar] button[aria-haspopup=menu]" >/dev/null
    ab wait 900 >/dev/null
    js "(() => { document.querySelector('[data-chapter-bar] button[aria-haspopup=menu]').setAttribute('data-shot', 'topics'); return 'ok'; })()" >/dev/null
    crop topics-menu "css:[role=menu]" topics
    escape
    click_js "Morning." 1500
    click_button "Pause" 500
    scroll_to transcript
    crop sentence-playback transcript
    select_recording "Design review: driver onboarding"
    tag transcript "Transcription" ".bg-card[data-workflow-widget]"
    scroll_to transcript
    crop transcript-corrected transcript
    click_labelled switch "Original text"
    ab wait 900 >/dev/null
    crop transcript-original transcript
    click_labelled switch "Original text"
    ab wait 900 >/dev/null
    select_recording "Lecture: field research methods"
    tag transcript "Transcription" ".bg-card[data-workflow-widget]"
    scroll_to transcript
    crop transcript-lecture transcript
}

section_learn() {
    select_recording "Weekly product sync"
    click_button "Review Learn" 1500
    dialog learn-review
    escape
}

section_summary() {
    select_recording "Weekly product sync"
    click_button "View summary" 1200
    tag summary "Summary" ".bg-card[data-workflow-widget]"
    scroll_to summary
    tag summary-title "Summary"
    click_button "Change summary profile" 900
    js "(() => {
        const trigger = document.querySelector('[aria-label=\"$(t "Processing profile")\"]');
        const actions = trigger?.parentElement;
        if (!actions) throw new Error('No summary profile actions');
        actions.setAttribute('data-shot', 'summary-actions');
        return 'ok';
    })()" >/dev/null
    crop summary-profile-picker summary-actions "css:[role=listbox]"
    escape
    crop summary summary
    select_recording "Design review: driver onboarding"
    tag summary "Summary" ".bg-card[data-workflow-widget]"
    scroll_to summary
    js "(() => {
        const box = document.querySelector('[data-shot=\"summary\"] section.overflow-y-auto');
        box.scrollTop = box.scrollHeight;
        return 'ok';
    })()" >/dev/null
    crop summary-multi-pass summary
}

# Choose `$2` on the card of the earlier task `$1`.
answer_card() {
    tag card "$1" "[data-task-review-card]"
    js "(() => {
        const choice = [...document.querySelectorAll('[data-shot=\"card\"] label')]
            .find((label) => label.querySelector('[data-label=\"$(t "$2")\"]'));
        if (!choice) throw new Error('No choice $2');
        choice.click();
        return 'ok';
    })()" >/dev/null
    ab wait 1200 >/dev/null
}

# The answers are saved: seed again before retaking task-review.
section_task_review() {
    viewport 1440 1700
    select_recording "Weekly product sync"
    tag task-review "Task review" "[data-workflow-widget]"
    js "(() => {
        document.querySelector('[data-shot=\"task-review\"]')
            .scrollIntoView({ block: 'start' });
        return 'ok';
    })()" >/dev/null
    crop task-review task-review
    answer_card "Request read and write access to the Bluefin dispatch API" "Mark as done"
    answer_card "Recruit five or six business customers for the tracking page sessions" "Keep open"
    blur
    viewport 1440 900
    tag candidate "You spoke of tasks you already have" "section"
    scroll_to candidate
    crop task-review-changes candidate
    js "(() => {
        const button = [...document.querySelectorAll('button')]
            .find((candidate) => candidate.textContent.trim() === '$(t "Merge into an earlier task")');
        if (!button) throw new Error('No merge-into-earlier button');
        button.click();
        return 'ok';
    })()" >/dev/null
    ab wait 1000 >/dev/null
    js "(() => {
        const dialogs = [...document.querySelectorAll('[role=dialog]')];
        const dialog = dialogs.at(-1);
        if (!dialog) throw new Error('No merge dialog');
        dialog.setAttribute('data-shot', 'merge-earlier');
        return 'ok';
    })()" >/dev/null
    crop task-merge-earlier merge-earlier
    escape
}

section_tasks() {
    open "/tasks"
    top tasks-mine 500
    open "/tasks?tab=tracked"
    top tasks-tracked 500
}

section_direct_task() {
    local field task_text="Review the prototype notes before the next client call"
    field="textarea[aria-label='$(t "Task text")']"
    open "/tasks"
    click_button "Mine"
    click_button "Add task"
    if [[ "$locale" == cs-CZ ]]; then
        task_text="Projít poznámky k prototypu před dalším hovorem s klientem"
    fi
    ab fill "$field" "$task_text" >/dev/null
    click_role combobox "Assigned to Me"
    click_role option "Priya Raman"
    blur
    crop task-direct "css:main h1" "css:form:has($field)"
}

section_mail() {
    viewport 1440 1400
    select_recording "Harbor proposal follow-up"
    tag mail-header "Harbor proposal follow-up" "header"
    tag mail-summary "Summary" "[data-workflow-widget]"
    crop mail-item mail-header mail-summary
    viewport 1440 900
}

section_folders() {
    open "/dashboard"
    click_button "Clients, 4 recordings" 1500
    page folders
    click_button "Folder tasks" 2000
    page folder-tasks
    click_button "Folder tasks" 1200
    click_button "Bluefin Logistics, 4 recordings" 1500
    click_button "Folder settings" 1200
    dialog folder-pane
    click_button "Change" 1200
    crop folder-default-profiles "css:[role=menu]" "css:[role=dialog]"
    escape
    click_button "Configure" 1500
    dialog folder-export
    click_button "Add filesystem export" 1200
    dialog folder-export-filesystem
    escape
}

section_profiles() {
    viewport 1440 1200
    setting profiles "" profiles
    click_button "Edit Recordings" 1200
    blur
    crop profile-editor "css:[role=dialog]:last-of-type"
    escape
    viewport 1440 900
}

section_organization() {
    open "/dashboard"
    click_button "Usability studies, 1 recording" 1500
    top organization-folder 640
    click_text "Usability test: tracking page" 2500
    page organization-recording
}

section_almanac() {
    open "/almanac"
    page almanac-people
    click_text "Lena Fischer" 2000
    page almanac-person
    open "/almanac/things"
    page almanac-things
    click_text "Harbor" 2000
    page almanac-thing
    open "/almanac/things"
    click_button "Import a list" 1000
    local entries="project: Harbor phase 2
product: Pathfinder Lite (PF Lite)
location: Rotterdam depot, Antwerp depot"
    if [[ "$locale" == cs-CZ ]]; then
        entries="projekt: Druhá etapa Přístavu
produkt: Trasník Lite (T Lite)
místo: depo Rotterdam, depo Antverpy"
    fi
    ab fill "[role=dialog] textarea" "$entries" >/dev/null
    click_button "Preview" 1500
    dialog almanac-import
    escape
    open "/almanac/review"
    top almanac-review 420
}

# Open a settings section, scrolled to the heading `$2` if given, and shoot
# the dialog as `$3` (default settings-<section>).
setting() {
    open "/settings#$1"
    if [[ -n "${2:-}" ]]; then
        tag heading "$2"
        scroll_to heading
    fi
    dialog "${3:-settings-$1}"
}

section_settings() {
    viewport 1440 1200
    setting providers
    click_button "Edit Claude Code · claude-sonnet-5" 1200
    blur
    crop settings-provider-edit "css:[role=dialog]:last-of-type"
    escape
    setting transcription
    setting topics
    setting learning
    setting summary
    setting summary "Multi-pass summarization" settings-multi-pass
    setting display
    setting storage "Auto-delete old data" settings-retention
    setting export
    viewport 1440 900
}

section_routed_inbox() {
    sign_in priya@example.com demo-password-123
    open "/tasks"
    top tasks-routed 700
}

help_page() {
    if [[ "$locale" == en ]]; then
        page "$1"
        return
    fi
    # Frame the Czech guide text above the embedded screenshots.
    local height
    height="$(js "(() => {
        const frame = document.querySelector('[role=dialog] iframe[src^=\"/help/\"]');
        const image = frame?.contentDocument?.querySelector('[data-help-page] img');
        if (!image) return innerHeight;
        const y = frame.getBoundingClientRect().top + image.getBoundingClientRect().top;
        return y > 0 ? Math.min(innerHeight, Math.floor(y)) : innerHeight;
    })()")"
    top "$1" "$height"
}

section_help() {
    select_recording "Weekly product sync"
    click_button "Help" 3500
    blur
    help_page help-drawer
    escape
    open "/settings#summary"
    js "(() => {
        [...document.querySelectorAll('[role=dialog] button')]
            .find((b) => b.getAttribute('aria-label') === '$(t "Help")').click();
        return 'ok';
    })()" >/dev/null
    ab wait 3500 >/dev/null
    blur
    help_page help-drawer-settings
    escape
    open "/docs/user-guide/transcripts"
    page docs-user-guide
}

section_palette() {
    open "/dashboard"
    click_button "Search Chatter" 1000
    local query="clie"
    if [[ "$locale" == cs-CZ ]]; then query="klie"; fi
    ab keyboard type "$query" >/dev/null
    ab wait 900 >/dev/null
    page command-palette
    escape
}

section_meetings() {
    viewport 1440 1500
    select_recording "Weekly sync"
    ab wait "[data-agenda-variant='meeting']" >/dev/null
    tag meeting-header "Weekly sync" "header"
    tag meeting-tasks "1 · Tasks by person" "[data-workflow-widget]"
    tag meeting-points "2 · Discussion points" "[data-workflow-widget]"
    crop meeting-agenda meeting-header meeting-tasks meeting-points
    viewport 1440 900
    scroll_to meeting-points
    crop meeting-points meeting-points
    click_button "Start meeting" 1500
    click_button "Collapse tasks by person"
    click_role checkbox "Discussed: Confirm the Pathfinder release checklist for Thursday"
    ab wait 900 >/dev/null
    blur
    scroll_to meeting-header
    crop meeting-live meeting-header meeting-tasks meeting-points
}

# Last: finishing the review changes the demo data.
section_learn_finish() {
    select_recording "Weekly product sync"
    ab click "[data-testid='profile-chip']" >/dev/null
    ab wait 900 >/dev/null
    click_role menuitemradio "Nothing automatic"
    ab wait 1200 >/dev/null
    click_button "Knowledge" 1500
    click_button "Review" 1500
    click_role checkbox "Tick all: Speakers"
    ab wait 900 >/dev/null
    click_role checkbox "Tick all: New facts"
    ab wait 900 >/dev/null
    click_button "Finish review" 3000
    click_button "Knowledge" 1500
    shot "css:section[aria-label='$(t "Item knowledge")']" item-knowledge
    click_button "Back"
}

# After the read-only sections: saving the edit changes the summary.
section_summary_corrections() {
    viewport 1440 1200
    select_recording "Call with Lena about pilot scope"
    tag summary "Summary" ".bg-card[data-workflow-widget]"
    scroll_to summary
    click_button "Edit summary" 1200
    local points=$'- Pilot priced separately from rollout\n- Rotterdam only; Antwerp after the pilot, in summer at the earliest'
    if [[ "$locale" == cs-CZ ]]; then
        points=$'- Cena pilotu odděleně od ceny rozšíření\n- Pilot jen v Rotterdamu, Antverpy až po pilotu, nejdřív v létě'
    fi
    ab fill "textarea[id$='-points']" "$points" >/dev/null
    blur
    scroll_to summary
    crop summary-edit summary
    click_button "Save" 6000
    blur
    scroll_to summary
    crop summary-edited summary
    click_button "Summary remarks" 1200
    dialog summary-remarks
    escape
    viewport 1440 900
}

sections=(onboarding dashboard recording filing workflow transcript learn summary
    task_review tasks folders organization almanac profiles settings help palette
    mail direct_task meetings summary_corrections learn_finish routed_inbox)
if [[ $# -gt 0 ]]; then sections=("$@"); fi

sign_in alex@example.com demo-password-123
for section in "${sections[@]}"; do
    echo "$section"
    "section_$section"
done
ab close >/dev/null
