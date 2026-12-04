// Biblioteczka — funkcje proxy (Cloudflare Worker)
// Zastępuje wcześniejsze funkcje Netlify: upc-lookup, bn-lookup, omdb, google-books.
// Sekrety (OMDB_API_KEY, GOOGLE_BOOKS_API_KEY) trzymane w Cloudflare (wrangler secret), nie w kodzie.

const CORS = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*'
};

function json(body, status = 200) {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: CORS });
}

async function handleUpcLookup(url) {
  const upc = url.searchParams.get('upc');
  if (!upc) return json({ error: 'missing upc' }, 400);
  const res = await fetch(`https://api.upcitemdb.com/prod/trial/lookup?upc=${encodeURIComponent(upc)}`);
  return json(await res.text(), res.status);
}

async function handleBnLookup(url) {
  const isbn = url.searchParams.get('isbn');
  if (!isbn) return json({ error: 'missing isbn' }, 400);
  const res = await fetch(`https://data.bn.org.pl/api/institutions/bibs.json?isbnIssn=${encodeURIComponent(isbn)}&limit=1`);
  return json(await res.text(), res.status);
}

async function handleOmdb(url, env) {
  const key = env.OMDB_API_KEY;
  if (!key) return json({ Response: 'False', Error: 'OMDB_API_KEY not configured' });
  const omdbUrl = new URL('https://www.omdbapi.com/');
  omdbUrl.searchParams.set('apikey', key);
  for (const p of ['t', 's', 'i', 'type']) {
    const v = url.searchParams.get(p);
    if (v) omdbUrl.searchParams.set(p, v);
  }
  const res = await fetch(omdbUrl.toString());
  return json(await res.text(), res.status);
}

async function handleGoogleBooks(url, env) {
  const isbn = url.searchParams.get('isbn');
  if (!isbn) return json({ error: 'missing isbn' }, 400);
  const key = env.GOOGLE_BOOKS_API_KEY;
  const gbUrl = new URL('https://www.googleapis.com/books/v1/volumes');
  gbUrl.searchParams.set('q', `isbn:${isbn}`);
  if (key) gbUrl.searchParams.set('key', key);

  let res, body;
  for (let attempt = 0; attempt < 2; attempt++) {
    res = await fetch(gbUrl.toString());
    body = await res.text();
    if (res.status < 500) break;
    if (attempt === 0) await new Promise(r => setTimeout(r, 600));
  }
  return json(body, res.status);
}

// Kursy walut (Frankfurter — darmowe, bez klucza, dane referencyjne EBC, aktualizowane
// w dni robocze) — do przeliczania cen zakupu z różnych krajów na jedną walutę bazową
// (GBP) przy sumowaniu wartości kolekcji w appce. Frankfurter nie ustawia nagłówków CORS,
// stąd zwykły proxy jak reszta źródeł w tym pliku.
async function handleFxRates(url) {
  const base = url.searchParams.get('base') || 'GBP';
  const res = await fetch(`https://api.frankfurter.dev/v1/latest?base=${encodeURIComponent(base)}`);
  return json(await res.text(), res.status);
}

async function handleTmdb(url, env) {
  const key = env.TMDB_API_KEY;
  if (!key) return json({ success: false, status_message: 'TMDB_API_KEY not configured' });
  // s=tytuł -> wyszukiwanie; i=id filmu -> szczegóły
  const id = url.searchParams.get('i');
  const tmdbUrl = new URL(id
    ? `https://api.themoviedb.org/3/movie/${encodeURIComponent(id)}`
    : `https://api.themoviedb.org/3/search/movie`);
  tmdbUrl.searchParams.set('api_key', key);
  tmdbUrl.searchParams.set('language', 'pl-PL');
  const q = url.searchParams.get('s');
  if (q) tmdbUrl.searchParams.set('query', q);
  if (id) tmdbUrl.searchParams.set('append_to_response', 'credits');
  const res = await fetch(tmdbUrl.toString());
  return json(await res.text(), res.status);
}

// ---------------- Wyceny rynkowe (CEX + eBay) ----------------
// Zwracają zwykłe obiekty (nie Response) — dzięki temu handleMarketPrice() i cron
// (scheduled(), na dole pliku) mogą je wołać bezpośrednio, bez sztucznego
// opakowywania w fetch/Response.

// CEX (webuy.com) — nieoficjalne, ale publiczne (bez klucza) API po kodzie kreskowym.
// Ceny w GBP (sklep brytyjski) — celowo nie przeliczamy na inną walutę.
async function cexLookup(barcode) {
  try {
    const res = await fetch(`https://wss2.cex.uk.webuy.io/v3/boxes/${encodeURIComponent(barcode)}/detail`);
    if (!res.ok) return { found: false, source: 'CEX' };
    const data = await res.json();
    const box = data?.response?.data?.boxDetails?.[0];
    if (!box) return { found: false, source: 'CEX' };
    return {
      found: true,
      source: 'CEX',
      name: box.boxName || '',
      // Strona produktu w sklepie CEX. Format adresu to /product-detail/?id=<boxId> —
      // sprawdzony na żywo; wcześniejsze zgadywanie (/product?sku=) dawało 404.
      url: box.boxId ? `https://uk.webuy.com/product-detail/?id=${encodeURIComponent(box.boxId)}` : null,
      sellPrice: box.sellPrice ?? null,   // za tyle CEX sprzedaje — najlepszy odpowiednik "ceny rynkowej"
      cashPrice: box.cashPrice ?? null,   // za tyle CEX skupuje gotówką — dolna granica wartości odsprzedaży
      exchangePrice: box.exchangePrice ?? null,
      currency: 'GBP'
    };
  } catch (e) {
    return { found: false, source: 'CEX', error: String(e) };
  }
}

// eBay Browse API — token aplikacyjny (client_credentials, bez logowania użytkownika)
// cache'owany w pamięci Workera na czas życia izolatu, żeby nie pytać o token przy
// każdym pojedynczym wyszukiwaniu w paczce crona.
let ebayTokenCache = { token: null, expiresAt: 0 };
async function getEbayToken(env) {
  if (ebayTokenCache.token && Date.now() < ebayTokenCache.expiresAt) return ebayTokenCache.token;
  const creds = btoa(`${env.EBAY_CLIENT_ID}:${env.EBAY_CLIENT_SECRET}`);
  const res = await fetch('https://api.ebay.com/identity/v1/oauth2/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Authorization': `Basic ${creds}` },
    body: 'grant_type=client_credentials&scope=https://api.ebay.com/oauth/api_scope'
  });
  const data = await res.json();
  if (!data.access_token) throw new Error('eBay token error: ' + JSON.stringify(data));
  ebayTokenCache = { token: data.access_token, expiresAt: Date.now() + (data.expires_in - 60) * 1000 };
  return ebayTokenCache.token;
}

// Uwaga: to ceny AKTYWNYCH ofert (Browse API), nie faktycznie sprzedanych — dostęp do
// historii sprzedanych ofert (Marketplace Insights API) wymaga specjalnej zgody eBay
// Partner Network, niedostępnej dla zwykłego konta deweloperskiego. To przybliżenie
// "za ile inni teraz sprzedają", nie prawdziwa cena rynkowa transakcji.
// `q` może być stringiem albo tablicą stringów — w tym drugim wypadku pytamy eBay
// osobno o każdy wariant tytułu (np. tytuł posiadany + tytuł oryginału pozycji
// kupionej za granicą) i łączymy oferty w jedną pulę cen, odsiewając duplikaty po
// itemId. Zwracany obiekt ma dodatkowe pole `queries` z faktycznie użytymi frazami.
async function ebayLookup(q, env) {
  if (!env.EBAY_CLIENT_ID || !env.EBAY_CLIENT_SECRET) {
    return { found: false, source: 'eBay', error: 'EBAY_CLIENT_ID/EBAY_CLIENT_SECRET not configured' };
  }
  const queries = [...new Set((Array.isArray(q) ? q : [q]).map(s => (s || '').trim()).filter(Boolean))];
  if (!queries.length) return { found: false, source: 'eBay' };
  try {
    const token = await getEbayToken(env);
    const marketplace = env.EBAY_MARKETPLACE_ID || 'EBAY_DE';
    const seen = new Set();
    // Para cena+adres zamiast samej ceny — żeby po posortowaniu wiedzieć nie tylko ILE
    // kosztuje najtańsza oferta, ale i GDZIE ona jest (przycisk "Kup" w appce).
    const offers = [];
    let currency = null;
    for (const query of queries) {
      const searchUrl = new URL('https://api.ebay.com/buy/browse/v1/item_summary/search');
      searchUrl.searchParams.set('q', query);
      searchUrl.searchParams.set('limit', '30');
      const res = await fetch(searchUrl.toString(), {
        headers: { 'Authorization': `Bearer ${token}`, 'X-EBAY-C-MARKETPLACE-ID': marketplace }
      });
      const data = await res.json();
      for (const it of data.itemSummaries || []) {
        if (it.itemId && seen.has(it.itemId)) continue;
        if (it.itemId) seen.add(it.itemId);
        const p = parseFloat(it.price?.value);
        if (isNaN(p)) continue;
        offers.push({ price: p, url: it.itemWebUrl || null });
        if (!currency) currency = it.price?.currency || null;
      }
    }
    if (!offers.length) return { found: false, source: 'eBay', queries };
    offers.sort((a, b) => a.price - b.price);
    const prices = offers.map(o => o.price);
    return {
      found: true,
      source: 'eBay',
      low: prices[0],
      high: prices[prices.length - 1],
      median: prices[Math.floor(prices.length / 2)],
      count: prices.length,
      currency: currency || 'EUR',
      // Adres NAJTAŃSZEJ oferty — mediana opisuje poziom cen, ale kupić chcesz najtaniej.
      url: offers[0].url,
      queries
    };
  } catch (e) {
    return { found: false, source: 'eBay', error: String(e), queries };
  }
}

// Discogs — oficjalne, darmowe API (bez klucza, tylko nagłówek User-Agent) z realnymi
// danymi rynkowymi kolekcjonerskiego rynku płyt: najniższa aktualna cena ofertowa i liczba
// ofert dla KONKRETNEGO wydania (release_id — ten sam, który zapisujemy przy skanowaniu
// kodu płyty, patrz lookupBarcodeGeneral()/attachDiscogsReleaseId() w index.html).
async function discogsLookup(releaseId) {
  try {
    const res = await fetch(`https://api.discogs.com/marketplace/stats/${encodeURIComponent(releaseId)}`, {
      headers: { 'User-Agent': 'Biblioteczka/1.0' }
    });
    if (!res.ok) return { found: false, source: 'Discogs' };
    const data = await res.json();
    if (data.blocked_from_sale || !data.lowest_price) return { found: false, source: 'Discogs' };
    return {
      found: true,
      source: 'Discogs',
      lowestPrice: data.lowest_price.value,
      currency: data.lowest_price.currency,
      numForSale: data.num_for_sale ?? null,
      url: `https://www.discogs.com/sell/release/${encodeURIComponent(releaseId)}`
    };
  } catch (e) {
    return { found: false, source: 'Discogs', error: String(e) };
  }
}

async function handleCexPrice(url) {
  const barcode = url.searchParams.get('barcode');
  if (!barcode) return json({ error: 'missing barcode' }, 400);
  return json(await cexLookup(barcode));
}

async function handleEbayPrice(url, env) {
  const queries = url.searchParams.getAll('q');
  if (!queries.length) return json({ error: 'missing q' }, 400);
  return json(await ebayLookup(queries, env));
}

async function handleDiscogsPrice(url) {
  const releaseId = url.searchParams.get('release_id');
  if (!releaseId) return json({ error: 'missing release_id' }, 400);
  return json(await discogsLookup(releaseId));
}

// Punkt wejścia używany przez appkę (przycisk "Sprawdź cenę teraz") — jedno zapytanie
// zamiast osobnych wywołań z klienta.
async function handleMarketPrice(url, env) {
  const barcode = url.searchParams.get('barcode');
  // Można podać `q` wielokrotnie (?q=...&q=...) — np. tytuł posiadany i tytuł
  // oryginału. eBay przeszukujemy wtedy po każdej frazie i łączymy oferty.
  const queries = url.searchParams.getAll('q');
  const discogsReleaseId = url.searchParams.get('discogs_release_id');
  const results = [];
  if (barcode) {
    const r = await cexLookup(barcode);
    if (r.found) results.push(r);
  }
  if (discogsReleaseId) {
    const r = await discogsLookup(discogsReleaseId);
    if (r.found) results.push(r);
  }
  if (queries.length) {
    const r = await ebayLookup(queries, env);
    if (r.found) results.push(r);
  }
  return json({ results, checked_at: new Date().toISOString() });
}

// ---------------- Cykliczne odświeżanie wycen (cron) ----------------
// Worker sam po sobie nie ma sesji użytkownika, więc do odczytu/zapisu w Supabase
// używa klucza service_role (env.SUPABASE_SERVICE_ROLE_KEY) — omija RLS, dlatego
// klucz musi zostać sekretem Workera (wrangler secret put), nigdy w index.html.
// Paczka 30 pozycji dziennie (najdawniej sprawdzane najpierw) — przy kolekcji do
// ok. 200 pozycji daje to pełny cykl odświeżenia w ok. tydzień, bez ryzyka
// przekroczenia czasu wykonania Workera albo limitów CEX/eBay w jednym uruchomieniu.
const PRICE_REFRESH_BATCH_SIZE = 30;

// Lista życzeń ma osobną, mniejszą paczkę odświeżaną CODZIENNIE, przed kolejką kolekcji:
// przy pozycji, której jeszcze nie masz, cena decyduje o zakupie teraz, więc nie może
// czekać tygodnia na swoją kolej w ogólnym cyklu. Przy liście życzeń rzędu kilkudziesięciu
// pozycji daje to odświeżenie każdej co 1–2 dni.
const WISHLIST_REFRESH_BATCH_SIZE = 15;

// Minimum wszech czasów — osobno dla każdej waluty, bo CEX liczy w GBP, eBay (EBAY_DE)
// w EUR, a Discogs w walucie wydania (patrz komentarz przy market_price_min w schema.sql).
// Zwraca nowy obiekt tylko wtedy, gdy ta wycena pobiła dotychczasowe minimum, inaczej null.
// UWAGA: bliźniak nextPriceMin() w index.html (ręczne "Sprawdź cenę teraz" działa bez
// Workera) — trzymaj obie kopie zsynchronizowane, tak jak bestMarketPrice*().
function nextPriceMinServer(item, best, nowIso) {
  if (!best || best.value == null || !best.currency) return null;
  const min = item.market_price_min || {};
  const prev = min[best.currency];
  if (prev && prev.value != null && best.value >= prev.value) return null;
  return { ...min, [best.currency]: { value: best.value, at: nowIso } };
}

async function refreshMarketPrices(env) {
  const supaUrl = env.SUPABASE_URL;
  const serviceKey = env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supaUrl || !serviceKey) {
    console.log('SUPABASE_URL/SUPABASE_SERVICE_ROLE_KEY not configured — pomijam cykliczne odświeżanie cen');
    return;
  }
  const headers = { apikey: serviceKey, Authorization: `Bearer ${serviceKey}`, 'Content-Type': 'application/json' };
  const columns = 'id,barcode,title,original_title,creator,type,status,discogs_release_id,market_price_min';
  const batchUrl = (status, limit) => `${supaUrl}/rest/v1/items?select=${columns}`
    + `&status=eq.${status}&order=market_price_updated_at.asc.nullsfirst&limit=${limit}`;
  // Dwa osobne zapytania zamiast jednego `status=in.(owned,wishlist)` — inaczej pozycje
  // z listy życzeń konkurowałyby o te same 30 slotów z resztą kolekcji i przy większej
  // kolekcji odświeżałyby się równie rzadko, czyli dokładnie tego, czego nie chcemy.
  const [wishlistRes, ownedRes] = await Promise.all([
    fetch(batchUrl('wishlist', WISHLIST_REFRESH_BATCH_SIZE), { headers }),
    fetch(batchUrl('owned', PRICE_REFRESH_BATCH_SIZE), { headers })
  ]);
  const wishlist = await wishlistRes.json();
  const owned = await ownedRes.json();
  if (!Array.isArray(wishlist) || !Array.isArray(owned)) {
    console.log('nieoczekiwana odpowiedź Supabase przy odświeżaniu cen', wishlist, owned);
    return;
  }
  const items = [...wishlist, ...owned];
  for (const item of items) {
    const results = [];
    if (item.barcode && ['movie', 'music', 'videogame'].includes(item.type)) {
      const r = await cexLookup(item.barcode);
      if (r.found) results.push(r);
    }
    if (item.discogs_release_id) {
      const r = await discogsLookup(item.discogs_release_id);
      if (r.found) results.push(r);
    }
    if (item.title || item.original_title) {
      const queries = [item.title, item.original_title]
        .filter(Boolean)
        .map(t => [t, item.creator].filter(Boolean).join(' '));
      const r = await ebayLookup(queries, env);
      if (r.found) results.push(r);
    }
    const now = new Date().toISOString();
    const priceMin = nextPriceMinServer(item, bestMarketPriceServer({ market_prices: results }), now);
    await fetch(`${supaUrl}/rest/v1/items?id=eq.${item.id}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({
        market_prices: results,
        market_price_updated_at: now,
        // Minimum nadpisujemy tylko, gdy faktycznie spadło — PATCH bez tego pola zostawia
        // w bazie poprzednią wartość, czego tu właśnie chcemy.
        ...(priceMin ? { market_price_min: priceMin } : {})
      })
    });
    if (results.length) {
      await fetch(`${supaUrl}/rest/v1/price_history`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ item_id: item.id, market_prices: results, checked_at: now })
      });
    }
  }
}

// ---------------- Cotygodniowy raport mailowy (cron: poniedziałki 8:00 UTC) ----------------
// Ta sama logika co bestMarketPrice()/computePortfolioPerformance() w index.html (Ustawienia
// → Statystyki → "Wycena portfela"), tylko po stronie Workera — żeby raport pokazywał
// dokładnie to, co user widzi w appce, bez utrzymywania dwóch osobnych definicji "co jest
// najlepszą ceną" w dwóch miejscach naraz nie da się uniknąć (brak współdzielonego modułu
// między przeglądarką a Workerem), więc trzymaj te dwie kopie zsynchronizowane przy zmianach.
function bestMarketPriceServer(item, rates) {
  const prices = item.market_prices || [];
  const candidates = [];
  const cex = prices.find(p => p.source === 'CEX' && p.sellPrice != null);
  if (cex) candidates.push({ value: cex.sellPrice, currency: cex.currency, source: 'CEX' });
  const discogs = prices.find(p => p.source === 'Discogs' && p.lowestPrice != null);
  if (discogs) candidates.push({ value: discogs.lowestPrice, currency: discogs.currency, source: 'Discogs' });
  const ebay = prices.find(p => p.source === 'eBay' && p.median != null);
  if (ebay) candidates.push({ value: ebay.median, currency: ebay.currency, source: 'eBay' });
  if (!candidates.length) return null;
  // Najtańsze źródło, nie pierwsze z brzegu — bliźniak bestMarketPrice() w index.html,
  // trzymaj obie kopie zsynchronizowane. Z kursami porównujemy po przeliczeniu na GBP,
  // bez nich — tylko gdy wszystkie źródła liczą w tej samej walucie (tak jest, odkąd
  // eBay stoi na EBAY_GB obok funtowego CEX); inaczej zostaje stara kolejność.
  if (rates) {
    const conv = candidates
      .map(c => ({ ...c, gbp: convertToGBPServer(c.value, c.currency, rates) }))
      .filter(c => c.gbp != null);
    if (conv.length === candidates.length) return conv.reduce((a, b) => (b.gbp < a.gbp ? b : a));
  }
  if (candidates.every(c => c.currency === candidates[0].currency)) {
    return candidates.reduce((a, b) => (b.value < a.value ? b : a));
  }
  return candidates[0];
}

function convertToGBPServer(amount, currency, rates) {
  if (amount == null || !currency) return null;
  if (currency === 'GBP') return amount;
  const rate = rates && rates[currency];
  if (!rate) return null;
  return amount / rate;
}

function computePortfolioPerformanceServer(items, rates) {
  const rows = [];
  let totalPurchaseGBP = 0, totalMarketGBP = 0;
  for (const i of items) {
    if (i.purchase_price == null) continue;
    const purchaseGBP = convertToGBPServer(i.purchase_price, i.purchase_currency, rates);
    if (purchaseGBP == null) continue;
    const best = bestMarketPriceServer(i, rates);
    if (!best) continue;
    const marketGBP = convertToGBPServer(best.value, best.currency, rates);
    if (marketGBP == null) continue;
    const changeAbs = marketGBP - purchaseGBP;
    const changePct = purchaseGBP > 0 ? (changeAbs / purchaseGBP) * 100 : 0;
    rows.push({ title: i.title, purchaseGBP, marketGBP, changeAbs, changePct });
    totalPurchaseGBP += purchaseGBP;
    totalMarketGBP += marketGBP;
  }
  rows.sort((a, b) => b.changePct - a.changePct);
  const gainers = rows.filter(r => r.changePct > 0);
  const losers = rows.filter(r => r.changePct < 0).reverse();
  return { rows, gainers, losers, totalPurchaseGBP, totalMarketGBP };
}

function escapeHtmlServer(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function perfRowHtmlServer(r) {
  const up = r.changePct >= 0;
  const color = up ? '#3DDC84' : '#FF4D4D';
  return `<tr>
    <td style="padding:6px 10px;border-bottom:1px solid #333844;">${escapeHtmlServer(r.title)}</td>
    <td style="padding:6px 10px;border-bottom:1px solid #333844;white-space:nowrap;">£${r.purchaseGBP.toFixed(2)} → £${r.marketGBP.toFixed(2)}</td>
    <td style="padding:6px 10px;border-bottom:1px solid #333844;white-space:nowrap;font-weight:700;color:${color};">${up ? '▲' : '▼'} ${up ? '+' : ''}${r.changePct.toFixed(1)}%</td>
  </tr>`;
}

// Sygnał "kiedy kupić" dla listy życzeń — bliźniak priceSignal() w index.html (ta sama
// kolejność: wpisana cena docelowa bije automatyczne minimum). Zwraca null, gdy pozycja
// nie ma jeszcze żadnej wyceny, więc nie ma o czym pisać w mailu.
function wishlistSignalServer(item) {
  const best = bestMarketPriceServer(item, null);
  if (!best) return null;
  const priceText = `${best.value} ${best.currency}`;
  if (item.target_price != null && (item.target_currency || 'GBP') === best.currency && best.value <= item.target_price) {
    return { rank: 0, buy: true, price: priceText, why: `cena docelowa ${item.target_price} ${best.currency} osiągnięta` };
  }
  const min = (item.market_price_min || {})[best.currency];
  // Pierwsza wycena w tej walucie — nie ma z czym porównać, więc nie liczymy jej jako
  // okazji (tak samo jak ton 'accent' w priceSignal() w index.html).
  if (!min || min.value == null) {
    return { rank: 1, buy: false, price: priceText, why: 'pierwsza wycena, brak historii do porównania' };
  }
  if (best.value <= min.value) {
    return { rank: 0, buy: true, price: priceText, why: 'najniżej dotąd' };
  }
  const pct = min.value > 0 ? ((best.value - min.value) / min.value) * 100 : 0;
  return { rank: 2, buy: false, price: priceText, why: `${pct.toFixed(0)}% powyżej minimum ${min.value} ${best.currency}`, pct };
}

function wishlistRowHtmlServer(r) {
  const color = r.signal.buy ? '#16875A' : '#6B7280';
  return `<tr>
    <td style="padding:6px 10px;border-bottom:1px solid #333844;">${escapeHtmlServer(r.title)}</td>
    <td style="padding:6px 10px;border-bottom:1px solid #333844;white-space:nowrap;font-weight:700;">${escapeHtmlServer(r.signal.price)}</td>
    <td style="padding:6px 10px;border-bottom:1px solid #333844;color:${color};">${escapeHtmlServer(r.signal.why)}</td>
  </tr>`;
}

async function sendWeeklyReportEmail(env) {
  const supaUrl = env.SUPABASE_URL;
  const serviceKey = env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supaUrl || !serviceKey) {
    console.log('SUPABASE_URL/SUPABASE_SERVICE_ROLE_KEY not configured — pomijam raport mailowy');
    return { sent: false, reason: 'SUPABASE_URL/SUPABASE_SERVICE_ROLE_KEY not configured' };
  }
  if (!env.RESEND_API_KEY || !env.REPORT_EMAIL_TO) {
    console.log('RESEND_API_KEY/REPORT_EMAIL_TO not configured — pomijam raport mailowy');
    return { sent: false, reason: 'RESEND_API_KEY/REPORT_EMAIL_TO not configured' };
  }
  const headers = { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` };
  const [itemsRes, wishlistRes] = await Promise.all([
    fetch(`${supaUrl}/rest/v1/items?select=title,purchase_price,purchase_currency,market_prices&status=eq.owned`, { headers }),
    fetch(`${supaUrl}/rest/v1/items?select=title,target_price,target_currency,market_prices,market_price_min&status=eq.wishlist`, { headers })
  ]);
  const items = await itemsRes.json();
  const wishlistItems = await wishlistRes.json();
  if (!Array.isArray(items)) {
    console.log('nieoczekiwana odpowiedź Supabase przy raporcie mailowym', items);
    return { sent: false, reason: 'nieoczekiwana odpowiedź Supabase: ' + JSON.stringify(items).slice(0, 300) };
  }
  // Lista życzeń: najpierw "kupuj", potem reszta od najbliższej swojemu minimum.
  const wishlistRows = (Array.isArray(wishlistItems) ? wishlistItems : [])
    .map(i => ({ title: i.title, signal: wishlistSignalServer(i) }))
    .filter(r => r.signal)
    .sort((a, b) => a.signal.rank - b.signal.rank || (a.signal.pct || 0) - (b.signal.pct || 0));
  const wishlistBuys = wishlistRows.filter(r => r.signal.buy);
  const fxRes = await fetch('https://api.frankfurter.dev/v1/latest?base=GBP');
  const fxData = await fxRes.json();
  const rates = fxData.rates || {};

  const perf = computePortfolioPerformanceServer(items, rates);
  const changeAbs = perf.totalMarketGBP - perf.totalPurchaseGBP;
  const changePct = perf.totalPurchaseGBP > 0 ? (changeAbs / perf.totalPurchaseGBP) * 100 : 0;
  const changeColor = changeAbs >= 0 ? '#3DDC84' : '#FF4D4D';

  const html = `
    <div style="font-family:sans-serif;max-width:640px;margin:0 auto;color:#1A1D23;">
      <h2 style="margin-bottom:4px;">📈 Biblioteczka — cotygodniowy raport wyceny</h2>
      <p style="color:#6B7280;margin-top:0;">${perf.rows.length} pozycji z ceną zakupu i sprawdzoną wyceną rynkową.</p>
      <div style="background:#F3F4F7;border-radius:12px;padding:16px;margin-bottom:20px;">
        <table style="width:100%;"><tr>
          <td><div style="color:#6B7280;font-size:12px;">Zainwestowano</div><div style="font-size:20px;font-weight:700;">£${perf.totalPurchaseGBP.toFixed(2)}</div></td>
          <td style="text-align:right;"><div style="color:#6B7280;font-size:12px;">Aktualna wycena</div><div style="font-size:20px;font-weight:700;">£${perf.totalMarketGBP.toFixed(2)}</div></td>
        </tr></table>
        <div style="margin-top:10px;font-size:17px;font-weight:700;color:${changeColor};">${changeAbs >= 0 ? '▲' : '▼'} £${Math.abs(changeAbs).toFixed(2)} (${changeAbs >= 0 ? '+' : ''}${changePct.toFixed(1)}%)</div>
      </div>
      <h3 style="color:#16875A;">🟢 Wzrosty (${perf.gainers.length})</h3>
      ${perf.gainers.length ? `<table style="width:100%;border-collapse:collapse;font-size:14px;">${perf.gainers.map(perfRowHtmlServer).join('')}</table>` : '<p style="color:#6B7280;">Brak.</p>'}
      <h3 style="color:#D6303F;margin-top:24px;">🔴 Spadki (${perf.losers.length})</h3>
      ${perf.losers.length ? `<table style="width:100%;border-collapse:collapse;font-size:14px;">${perf.losers.map(perfRowHtmlServer).join('')}</table>` : '<p style="color:#6B7280;">Brak.</p>'}
      ${wishlistRows.length ? `
        <h3 style="margin-top:28px;">🎯 Lista życzeń — kiedy kupić (${wishlistBuys.length} ${wishlistBuys.length === 1 ? 'okazja' : 'okazji'})</h3>
        <table style="width:100%;border-collapse:collapse;font-size:14px;">${wishlistRows.map(wishlistRowHtmlServer).join('')}</table>
        <p style="color:#9AA0AC;font-size:12px;">Na zielono: wycena zeszła do Twojej ceny docelowej albo do najniższego poziomu, jaki ta pozycja dotąd miała.</p>
      ` : ''}
      <p style="color:#9AA0AC;font-size:12px;margin-top:24px;">Wygenerowano automatycznie przez Biblioteczkę. Ceny liczone wg CEX/Discogs/eBay, przeliczone na GBP wg dzisiejszego kursu (Frankfurter/EBC).</p>
    </div>
  `;

  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: env.RESEND_FROM || 'Biblioteczka <onboarding@resend.dev>',
      to: env.REPORT_EMAIL_TO,
      subject: `📈 Biblioteczka: ${perf.gainers.length} w górę, ${perf.losers.length} w dół${wishlistBuys.length ? `, 🎯 ${wishlistBuys.length} do kupienia` : ''} — raport tygodniowy`,
      html
    })
  });
  const resendBody = await res.text();
  if (!res.ok) {
    console.log('Błąd wysyłki raportu mailowego przez Resend', res.status, resendBody);
    return { sent: false, reason: `Resend HTTP ${res.status}: ${resendBody.slice(0, 300)}`, to: env.REPORT_EMAIL_TO };
  }
  let id = null;
  try { id = JSON.parse(resendBody).id; } catch (e) { /* nieistotne */ }
  return { sent: true, to: env.REPORT_EMAIL_TO, id, gainers: perf.gainers.length, losers: perf.losers.length, wishlistBuys: wishlistBuys.length };
}

// ---------------- Powiadomienia o usunięciu konta eBay ----------------
// eBay WYŁĄCZA keyset produkcyjny (i wtedy każde pytanie o token wraca jako
// `invalid_client`, bez słowa o prawdziwej przyczynie), dopóki aplikacja nie wystawi
// endpointu powiadomień o usunięciu konta użytkownika albo nie dostanie zwolnienia.
// Biblioteczka nie przechowuje danych użytkowników eBaya — zapisuje wyłącznie zagregowane
// ceny ofert (mediana, widełki, liczba ofert) — więc nie ma czego kasować i POST tylko
// potwierdzamy. Endpoint istnieje po to, żeby keyset był włączony.
//
// Protokół (patrz developer.ebay.com/marketplace-account-deletion):
//   GET  ?challenge_code=... → 200 i {"challengeResponse": sha256hex(challenge + token + url)}
//   POST                     → 200 (samo potwierdzenie odbioru)
// Kolejność sklejania jest sztywna, a `url` musi być DOKŁADNIE tym adresem wpisanym
// w panelu eBaya — stąd osobna zmienna zamiast odtwarzania go z request.url, który
// potrafi różnić się query stringiem czy ukośnikiem na końcu.
async function handleEbayDeletion(request, url, env) {
  const token = env.EBAY_DELETION_VERIFICATION_TOKEN;
  const endpoint = env.EBAY_DELETION_ENDPOINT;
  if (!token || !endpoint) {
    console.log('EBAY_DELETION_VERIFICATION_TOKEN/EBAY_DELETION_ENDPOINT nie ustawione');
    return json({ error: 'deletion endpoint not configured' }, 500);
  }
  if (request.method === 'GET') {
    const challenge = url.searchParams.get('challenge_code');
    if (!challenge) return json({ error: 'missing challenge_code' }, 400);
    const digest = await crypto.subtle.digest(
      'SHA-256',
      new TextEncoder().encode(challenge + token + endpoint)
    );
    const challengeResponse = [...new Uint8Array(digest)]
      .map(b => b.toString(16).padStart(2, '0'))
      .join('');
    return json({ challengeResponse });
  }
  if (request.method === 'POST') {
    // Nie mamy danych tego użytkownika (zapisujemy tylko ceny ofert), więc nie ma czego
    // usuwać — ale eBay wymaga potwierdzenia odbioru, inaczej ponawia i w końcu wyłącza
    // keyset. Logujemy sam fakt, bez treści, żeby nie trzymać danych osobowych w logach.
    console.log('Otrzymano powiadomienie o usunięciu konta eBay — brak danych do usunięcia');
    return new Response(null, { status: 204 });
  }
  return json({ error: 'method not allowed' }, 405);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: CORS });
    }
    if (url.pathname.endsWith('/upc-lookup')) return handleUpcLookup(url);
    if (url.pathname.endsWith('/bn-lookup')) return handleBnLookup(url);
    if (url.pathname.endsWith('/omdb')) return handleOmdb(url, env);
    if (url.pathname.endsWith('/google-books')) return handleGoogleBooks(url, env);
    if (url.pathname.endsWith('/tmdb')) return handleTmdb(url, env);
    if (url.pathname.endsWith('/cex-price')) return handleCexPrice(url);
    if (url.pathname.endsWith('/ebay-price')) return handleEbayPrice(url, env);
    if (url.pathname.endsWith('/market-price')) return handleMarketPrice(url, env);
    if (url.pathname.endsWith('/fx-rates')) return handleFxRates(url);
    if (url.pathname.endsWith('/discogs-price')) return handleDiscogsPrice(url);
    if (url.pathname.endsWith('/ebay-deletion')) return handleEbayDeletion(request, url, env);
    // Ręczne wywołanie raportu tygodniowego — do testowania bez czekania do poniedziałku.
    // Wysyła zawsze na REPORT_EMAIL_TO (Twój własny e-mail), więc brak dodatkowej
    // autoryzacji jest tu niegroźny — najwyżej ktoś sprawi, że dostaniesz maila.
    if (url.pathname.endsWith('/send-report-now')) {
      const result = await sendWeeklyReportEmail(env);
      return json({ ok: true, ...result });
    }
    return json({ error: 'not found' }, 404);
  },
  // Dwa harmonogramy (patrz wrangler.toml [triggers]), rozróżniane po event.cron:
  // - "0 3 * * *"  — cykliczne odświeżanie wycen całej kolekcji, kawałek po kawałku
  // - "0 8 * * 1"  — cotygodniowy raport mailowy z wynikiem (poniedziałki rano)
  async scheduled(event, env, ctx) {
    if (event.cron === '0 8 * * 1') {
      ctx.waitUntil(sendWeeklyReportEmail(env));
    } else {
      ctx.waitUntil(refreshMarketPrices(env));
    }
  }
};
