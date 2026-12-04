# Biblioteczka

Katalog domowej kolekcji książek (papierowych), filmów (Blu-ray/DVD) i muzyki (CD/winyl) ze śledzeniem wypożyczeń — komu i kiedy pożyczono daną pozycję.

## Funkcje
- Skanowanie kodu kreskowego kamerą telefonu przy dodawaniu pozycji
- Automatyczne uzupełnianie danych po kodzie kreskowym:
  - książki (ISBN) — Open Library, z fallbackiem na Google Books
  - filmy/muzyka (EAN/UPC) — UPCitemdb (darmowy limit ok. 100 zapytań/dzień, bez klucza)
- Ręczne dodawanie/poprawianie pozycji, gdy baza nie rozpozna kodu
- Śledzenie wypożyczeń: komu, od kiedy, oznaczenie zwrotu
- Logowanie przez Supabase Auth — dostęp tylko dla właściciela

## Stack
- Czysty HTML/JS (jeden plik `index.html`), bez buildu
- [Supabase](https://supabase.com) — baza danych, autoryzacja
- [html5-qrcode](https://github.com/mebjas/html5-qrcode) — skanowanie kodów kreskowych
- [Open Library API](https://openlibrary.org/dev/docs/api/books) i [Google Books API](https://developers.google.com/books) — dane książek po ISBN
- [UPCitemdb](https://www.upcitemdb.com/) — dane filmów/muzyki po kodzie EAN/UPC

## Konfiguracja
Baza danych i RLS znajdują się w `schema.sql`. Dane logowania Supabase (URL, anon key) są już wpisane w `index.html`.

Konto logowania trzeba założyć ręcznie: Supabase Dashboard → Authentication → Users → Add user (e-mail + hasło, "Auto Confirm User" zaznaczone).

## Hosting
Strona (`index.html`) jest hostowana na [GitHub Pages](https://matasiaja.github.io/Biblioteczka/).
Trzy małe funkcje serwerowe (`netlify/functions/*.mjs` — proxy do UPCitemdb, Biblioteki Narodowej
i OMDb, m.in. żeby ominąć CORS i trzymać klucz OMDb poza publicznym kodem) mieszkają na Netlify,
niezależnie od hostingu samej strony.

## Wyceny rynkowe
Każda pozycja może mieć ręcznie wpisaną cenę zakupu oraz automatycznie sprawdzaną wycenę
rynkową z dwóch źródeł (przycisk "Sprawdź cenę teraz" na karcie pozycji, sprawdzenie od razu
po dodaniu pozycji, plus cykliczne odświeżanie w tle — patrz niżej):
- **CEX** (webuy.com) — po kodzie kreskowym, bez klucza. Ceny w GBP.
- **Discogs** (tylko muzyka) — oficjalne, darmowe API (`marketplace/stats`, bez klucza,
  tylko nagłówek User-Agent), najniższa aktualna cena ofertowa + liczba ofert dla
  konkretnego wydania. Release ID zapamiętywany przy skanowaniu kodu płyty
  (`discogs_release_id` w bazie) — bez niego (np. pozycja dodana ręcznie, bez skanowania)
  ten krok jest po prostu pomijany.
- **eBay** — po tytule, ceny AKTYWNYCH ofert (nie faktycznie sprzedanych — historia
  sprzedanych wymaga specjalnej zgody eBay Partner Network, niedostępnej dla zwykłego
  konta deweloperskiego), więc to przybliżenie "za ile inni teraz sprzedają".

Sygnał „Kupuj / Czekaj" bierze **najtańsze** źródło, a nie z góry ustaloną kolejność
(`bestMarketPrice()` w `index.html`, bliźniak `bestMarketPriceServer()` w `worker.js`) —
przy liście życzeń liczy się, gdzie kupisz taniej, a nie które źródło uznaliśmy za
ważniejsze. Źródła porównujemy po przeliczeniu na GBP; bez kursów — tylko gdy wszystkie
podają tę samą walutę. Najtańsze źródło dostaje na karcie odznakę „najtaniej", a przycisk
**„🛒 Kup …"** prowadzi prosto do konkretnej oferty (eBay zwraca adres najtańszej pozycji,
CEX stronę produktu po `boxId`, Discogs listę ofert wydania). Starsze zapisy nie mają
adresów, więc tam przycisku po prostu nie ma — pojawi się po kolejnym sprawdzeniu ceny.

**Waluta wyświetlania** (Ustawienia → Wygląd → „Waluta wycen", GBP/PLN/EUR/USD) przelicza
ceny po kursie z Frankfurtera, zostawiając oryginał w nawiasie — bo to jego realnie
zapłacisz. To wyłącznie warstwa prezentacji: w bazie ceny zostają w walucie źródła, więc
przełączanie niczego nie gubi. Cena docelowa też porównuje się między walutami, dzięki
czemu próg wpisany w złotówkach działa przy cenie z CEX w funtach.

Uwaga: `EBAY_MARKETPLACE_ID` jest ustawione na `EBAY_GB` (`wrangler.toml`), żeby eBay
podawał funty — tę samą walutę co CEX, dzięki czemu oba źródła da się porównać wprost.
Domyślny w kodzie `EBAY_DE` dawał euro obok funtów. Przy zmianie rynku pamiętaj, że razem
z walutą zmieniają się oferty: z UK dochodzi cło i droższa wysyłka do Polski.

Sprawdzone i odrzucone (wymagają płatnej subskrypcji albo nie mają żadnego publicznego
API): PriceCharting (gry wideo), BookScouter/AbeBooks (książki), antykwariaty polskie i
BoardGameGeek (brak API w ogóle — scraping byłby kruchy i prawnie ryzykowny).

### Powiadomienia o usunięciu konta eBay (wymagane!)
eBay **wyłącza keyset produkcyjny**, dopóki aplikacja nie wystawi endpointu powiadomień
o usunięciu konta użytkownika albo nie dostanie zwolnienia. Wyłączony keyset objawia się
wyłącznie jako `invalid_client` przy pobieraniu tokenu — komunikat ani słowem nie zdradza
prawdziwej przyczyny, więc łatwo tygodniami szukać błędu w kluczach albo w kodzie. Stan
keysetu widać na stronie **Application Keys** w panelu eBaya.

Endpoint jest już zaimplementowany (`handleEbayDeletion()` w `worker.js`, ścieżka
`/ebay-deletion`): na GET z `challenge_code` odpowiada SHA-256 ze sklejonych
`challenge_code + verification_token + endpoint_url`, na POST zwraca 204. Biblioteczka nie
przechowuje danych użytkowników eBaya (tylko zagregowane ceny ofert), więc nie ma czego
usuwać — endpoint istnieje po to, żeby keyset był włączony.

Konfiguracja:
1. Wymyśl token weryfikacyjny (32–80 znaków, tylko litery, cyfry, `_` i `-`), np.
   `openssl rand -hex 24`, i ustaw go jako sekret:
   ```
   npx wrangler secret put EBAY_DELETION_VERIFICATION_TOKEN
   ```
2. `EBAY_DELETION_ENDPOINT` jest już w `wrangler.toml` — musi być **dokładnie** tym adresem,
   który wpiszesz w panelu eBaya (wchodzi do hasha, więc różnica w ukośniku psuje walidację).
3. `npx wrangler deploy`
4. W panelu eBaya: **Application Keys → Production → marketplace account deletion** — wpisz
   ten sam adres i ten sam token, potem „Save". eBay od razu uderzy GET-em z challenge'em;
   jeśli hash się zgadza, keyset zostaje włączony.

Alternatywa to zaznaczenie „Not persisting eBay data" i wniosek o zwolnienie — ale skoro
`market_prices`/`price_history` trzymają dane pochodzące z eBaya, to oświadczenie nie jest
jednoznacznie prawdziwe, a eBay ostrzega przed karami za nieprawdziwe informacje.

Żeby włączyć eBay, trzeba:
1. Założyć darmowe konto na [developer.ebay.com](https://developer.ebay.com/) i w
   "Application Keys" wygenerować parę kluczy dla środowiska **Production**.
2. Ustawić sekrety w Workerze (`cd cf-worker && npx wrangler login`, potem):
   ```
   npx wrangler secret put EBAY_CLIENT_ID
   npx wrangler secret put EBAY_CLIENT_SECRET
   ```
3. `EBAY_MARKETPLACE_ID` jest zwykłą zmienną w `wrangler.toml` (nie sekretem), ustawioną
   na `EBAY_GB` — funty, czyli ta sama waluta co CEX. Polska nie ma własnego
   marketplace'u eBay, więc wybór jest między `EBAY_GB` (spójna waluta, ale cło i droższa
   wysyłka z UK) a `EBAY_DE` (tańsza wysyłka, ale ceny w euro obok funtów z CEX).

Cykliczne odświeżanie (co jakiś czas, w tle, bez klikania) wymaga dodatkowo klucza
service_role z Supabase (Project Settings → API), bo Worker działa bez sesji
zalogowanego użytkownika i musi ominąć RLS:
```
npx wrangler secret put SUPABASE_SERVICE_ROLE_KEY
```
(`SUPABASE_URL` jest już ustawiony jako zwykła zmienna w `wrangler.toml` — to ten sam,
jawny adres co w `index.html`, nie trzeba go dodawać jako sekret.)

Po ustawieniu sekretów: `npx wrangler deploy` w `cf-worker/`. Harmonogram (`[triggers]`
w `wrangler.toml`) uruchamia się sam po wdrożeniu — domyślnie codziennie o 3:00 UTC,
paczkami po 30 pozycji z kolekcji plus 15 z listy życzeń (patrz `PRICE_REFRESH_BATCH_SIZE`
i `WISHLIST_REFRESH_BATCH_SIZE` w `worker.js`), więc pełne odświeżenie całej kolekcji zajmuje
z grubsza tydzień, a listy życzeń — dzień lub dwa.

Migracje bazy (kolumny `purchase_price`/`market_prices`/`target_price`/`market_price_min`
i tabela `price_history`) są w `schema.sql` — trzeba ją uruchomić ręcznie w Supabase SQL Editorze, jeśli baza
już istnieje.

## Śledzenie cen na liście życzeń
Pozycje z listy życzeń (te, których jeszcze nie masz) mają tę samą wycenę co kolekcja, tylko
odwróconą: tu dobra wiadomość to **spadek** ceny, nie wzrost. Żeby było widać, kiedy warto
kupić:
- Każda **nowo dodana** pozycja dostaje wycenę od razu po zapisaniu, bez czekania na nocny
  cron (`checkMarketPriceNow()` wołane z `saveItem()` w `index.html`).
- **Cena docelowa** (`target_price`/`target_currency`, pole w formularzu pozycji, opcjonalne)
  — próg "kupię za tyle albo taniej". Po jego osiągnięciu pozycja dostaje odznakę 🎯.
- **Najniższa widziana cena** (`market_price_min`) — appka sama pamięta minimum wszech czasów,
  osobno dla każdej waluty (CEX liczy w GBP, eBay w EUR, Discogs w walucie wydania, a kursu
  z dnia każdego sprawdzenia nie zapisujemy). Nowe minimum = odznaka 🔥; wyżej = o ile procent
  powyżej minimum jesteś teraz. Pełna historia sprawdzeń siedzi i tak w `price_history`, więc
  `market_price_min` to tylko zdenormalizowany skrót, który w razie potrzeby można z niej
  przeliczyć od zera.
- Sygnał ("Kupuj" / "Pierwsza wycena" / "Czekaj", `priceSignal()` w `index.html`) widać
  w kolumnie "Cena" na liście życzeń, na karcie pozycji i w Ustawieniach → Statystyki →
  "🎯 Lista życzeń — kiedy kupić".
- Lista życzeń ma **własną, codzienną paczkę** odświeżania w Workerze
  (`WISHLIST_REFRESH_BATCH_SIZE`, domyślnie 15 pozycji, lecąca przed kolejką kolekcji) —
  przy pozycji, której jeszcze nie masz, cena decyduje teraz, więc nie może czekać tygodnia
  na swoją kolej w ogólnym cyklu.
- Cotygodniowy raport mailowy ma osobną sekcję "🎯 Lista życzeń — kiedy kupić".

Migracja bazy (`target_price`, `target_currency`, `market_price_min`) jest na końcu
`schema.sql` — do uruchomienia ręcznie w Supabase SQL Editorze.

**Łączna wartość kolekcji** (Ustawienia → Statystyki) sumuje ceny zakupu przeliczone na
GBP przez [Frankfurter](https://frankfurter.dev) (darmowe, bez klucza, kursy referencyjne
EBC aktualizowane w dni robocze) — proxy `/fx-rates` w `worker.js`, bez dodatkowej
konfiguracji. Pozycje z ceną w walucie, dla której Frankfurter nie ma kursu, są pomijane
w sumie (i policzone osobno jako "pominięte" w opisie statystyki).

## Cotygodniowy raport mailowy
Co poniedziałek o 8:00 UTC (`sendWeeklyReportEmail()` w `worker.js`, drugi cron obok
codziennego odświeżania cen) leci e-mail z pełną listą wzrostów/spadków (cena zakupu vs
ostatnia sprawdzona wycena rynkowa, ta sama logika co "Wycena portfela" w Ustawieniach)
oraz z sekcją "🎯 Lista życzeń — kiedy kupić" —
przez [Resend](https://resend.com) (darmowe, bez własnej domeny, wysyłka z
`onboarding@resend.dev`).

Żeby to włączyć:
1. Załóż darmowe konto na [resend.com](https://resend.com) i wygeneruj API key
   (Dashboard → API Keys).
2. Ustaw sekret w Workerze:
   ```
   cd cf-worker
   npx wrangler secret put RESEND_API_KEY
   npx wrangler deploy
   ```
3. (Opcjonalnie) `REPORT_EMAIL_TO` — adres docelowy — jest już ustawiony jako zwykła
   zmienna w `wrangler.toml`; zmień go tam, jeśli trzeba, i zrób `wrangler deploy`
   ponownie. To samo dla `RESEND_FROM`, jeśli kiedyś zweryfikujesz własną domenę
   w Resend i zechcesz wysyłać z niej zamiast `onboarding@resend.dev`.

Żeby przetestować bez czekania do poniedziałku, wejdź w przeglądarce (albo `curl`) w:
`https://biblioteczka-functions.<Twoja-subdomena>.workers.dev/send-report-now`.

## Rozwój
To wersja startowa (MVP) — kolejne funkcje (np. lepsze wyszukiwanie filmów/muzyki po kodzie kreskowym, zdjęcia okładek, eksport, przypomnienia o zwrotach) dojdą w miarę rozwoju projektu.
