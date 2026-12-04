// PocketBase access for the Athinaion site.
//
// Two URLs on purpose:
//  - SERVER_BASE: used by the Node server for data fetches. Read at RUNTIME, so it can be
//    changed in Coolify without a rebuild. Set POCKETBASE_INTERNAL_URL to the internal
//    Docker address of PocketBase if the container cannot reach the public domain.
//  - PUBLIC_BASE: used for image URLs that the visitor's browser loads.
const env = (k) => (typeof process !== 'undefined' && process.env ? process.env[k] : undefined);
const PUBLIC_BASE = (env('PUBLIC_POCKETBASE_URL') || import.meta.env.PUBLIC_POCKETBASE_URL || 'https://admin.videotheatre.gr').replace(/\/$/, '');
const SERVER_BASE = (env('POCKETBASE_INTERNAL_URL') || PUBLIC_BASE).replace(/\/$/, '');
const VENUE_ID = env('ATHINAION_VENUE_ID') || '';
const VENUE_SLUG = env('ATHINAION_VENUE_SLUG') || 'athinaion-theatre';
const TIMEOUT_MS = 10000;

// Last fetch problems, exposed by /health.json so failures are visible instead of silent.
export const lastErrors = [];
const recordError = (msg) => {
  console.error('[pocketbase] ' + msg);
  lastErrors.unshift({ at: new Date().toISOString(), msg });
  lastErrors.length = Math.min(lastErrors.length, 20);
};

// Fetch every page of a collection (no silent truncation at perPage).
export async function list(collection, params = {}) {
  const items = [];
  let page = 1;
  for (;;) {
    const qs = new URLSearchParams({ perPage: '200', ...params, page: String(page) });
    const url = SERVER_BASE + '/api/collections/' + collection + '/records?' + qs;
    let res;
    try {
      res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch (e) {
      recordError(`${collection}: network error to ${SERVER_BASE} — ${e?.cause?.code || e?.name || ''} ${e?.message || e}`);
      return items;
    }
    if (!res.ok) {
      let body = '';
      try { body = (await res.text()).slice(0, 200); } catch {}
      recordError(`${collection}: HTTP ${res.status} — ${body}`);
      return items;
    }
    const data = await res.json();
    items.push(...(data.items || []));
    if (!data.totalPages || page >= data.totalPages) return items;
    page++;
  }
}

// Resolve a media record ID to its current public file URL (cached for 5 minutes).
const mediaCache = new Map();
export async function mediaById(id) {
  const hit = mediaCache.get(id);
  if (hit && hit.expires > Date.now()) return hit.url;
  try {
    const res = await fetch(SERVER_BASE + '/api/collections/media/records/' + id, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) { recordError(`media ${id}: HTTP ${res.status}`); return hit?.url || null; }
    const r = await res.json();
    const url = mediaUrl(r);
    mediaCache.set(id, { url, expires: Date.now() + 5 * 60 * 1000 });
    return url;
  } catch (e) {
    recordError(`media ${id}: ${e?.message || e}`);
    return hit?.url || null;
  }
}

export const mediaUrl = (r) => (r?.id && r?.file ? PUBLIC_BASE + '/api/files/media/' + r.id + '/' + r.file : null);

const findVenue = (venues) =>
  (VENUE_ID && venues.find((v) => v.id === VENUE_ID)) ||
  venues.find((v) => v.slug === VENUE_SLUG) ||
  venues.find((v) => /athinaion|αθήναιον|αθηναιον/i.test((v.slug || '') + ' ' + v.name));

const stageType = (run, spaces) => {
  const s = spaces.find((x) => x.id === run.space);
  const label = ((s?.slug || '') + ' ' + (s?.name || '') + ' ' + (run.space_name || '')).toLowerCase();
  if (/upstage|up.stage|πάνω|επάνω/.test(label)) return 'upstage';
  if (/central|main|κεντρ|κάτω/.test(label)) return 'central';
  return null;
};

const day = (d) => (d ? String(d).slice(0, 10) : '');

// Venue presentations of a production, one per (stage, dates). A copy without a stage is
// dropped when the same dates also exist with a stage (protects against duplicate runs).
function presentationsOf(runs, spaces) {
  const items = runs.map((r) => {
    const s = spaces.find((x) => x.id === r.space);
    return {
      space: s?.name || r.space_name || '',
      start: day(r.start_date),
      end: day(r.end_date),
      hours: String(r.hours || '').trim(),
      ticketingUrl: /^https?:\/\//i.test(r.ticketing_url || '') ? r.ticketing_url.trim() : '',
    };
  });
  const seen = new Map();
  for (const it of items) {
    const key = it.space + '|' + it.start + '|' + it.end + '|' + it.hours;
    if (!seen.has(key)) seen.set(key, it);
    else if (!seen.get(key).ticketingUrl && it.ticketingUrl) seen.set(key, it);
  }
  const unique = [...seen.values()];
  return unique
    .filter((it) => it.space || !unique.some((o) => o.space && o.start === it.start && o.end === it.end))
    .sort((a, b) => a.start.localeCompare(b.start));
}

// Free-text production fields from Work, one entry per line.
// Credits: «Ρόλος: Όνομα, Όνομα» → { role, names }; a line without «:» has only names.
export const lines = (v) => String(v || '').split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
export const credits = (v) => lines(v).map((l) => { const i = l.indexOf(':'); return i > 0 ? { role: l.slice(0, i).trim(), names: l.slice(i + 1).trim() } : { role: '', names: l }; });

// "2026-10-25" -> "25/10/2026"
export const formatDate = (d) => (d ? d.slice(8, 10) + '/' + d.slice(5, 7) + '/' + d.slice(0, 4) : '');

// YouTube watch/short/embed URL -> embed URL, or null.
export const youtubeEmbed = (url) => {
  const m = String(url || '').match(/(?:youtube\.com\/(?:watch\?v=|embed\/|shorts\/)|youtu\.be\/)([\w-]{11})/);
  return m ? 'https://www.youtube-nocookie.com/embed/' + m[1] : null;
};

// Ticket link: production-level URL first (when that field exists), then the first run's URL.
// Never for completed productions.
export const ticketUrl = (p) => {
  if (p.displayStatus === 'past') return '';
  const own = /^https?:\/\//i.test(p.ticketing_url || '') ? p.ticketing_url.trim() : '';
  return own || p.presentations.find((x) => x.ticketingUrl)?.ticketingUrl || '';
};

// Today in Athens (YYYY-MM-DD).
function todayAthens() {
  const x = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'Europe/Athens', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date()).map((p) => [p.type, p.value]));
  return `${x.year}-${x.month}-${x.day}`;
}
// Finished HERE: it had «Πού & πότε» at Athinaion and every one of them has ended — even if the production now plays elsewhere.
function finishedHere(runs) {
  const today = todayAthens();
  return runs.length > 0 && runs.every((r) => r.end_date && String(r.end_date).slice(0, 10) < today);
}

// «Σύντομα» becomes «Παίζει τώρα» by itself on the start date (Work's upcoming_date, or the first Athinaion date).
function startedNow(p, runs) {
  if ((p.display_status || 'now') !== 'upcoming') return false;
  const today = todayAthens();
  const starts = [day(p.upcoming_date), ...runs.map((r) => day(r.start_date))].filter(Boolean).sort();
  return starts.length > 0 && starts[0] <= today;
}

// films: 'exclude' (default — «Παραστάσεις», home, schools), 'only' (Σινεμά), 'all' (detail pages).
export async function shows(lang = 'el', { films = 'exclude' } = {}) {
  const [venues, productions, runs, spaces] = await Promise.all([
    list('venues', { filter: 'editorial_status="published"' }),
    list('productions', { filter: 'editorial_status="published"', expand: 'poster,hero_image,gallery' }),
    list('runs'),
    list('spaces'),
  ]);
  const venue = findVenue(venues);
  if (!venue) {
    recordError(`venue not found (venues returned: ${venues.length}, id="${VENUE_ID}", slug="${VENUE_SLUG}")`);
    return [];
  }
  const venueRuns = runs.filter((r) => r.venue === venue.id);
  // Shown here if chosen in Work (show_on includes athinaion), or — when nothing is chosen — if it has a «Πού & πότε» at Athinaion.
  const withRun = new Set(venueRuns.map((r) => r.production));
  const explicit = (p) => Array.isArray(p.show_on) && p.show_on.length > 0;
  const isFilm = (p) => p.type === 'film';
  const wanted = (p) => (films === 'all' ? true : films === 'only' ? isFilm(p) : !isFilm(p));
  const ids = new Set(productions.filter((p) => wanted(p) && (explicit(p) ? p.show_on.includes('athinaion') : withRun.has(p.id))).map((p) => p.id));

  const result = await Promise.all(
    productions
      .filter((p) => ids.has(p.id))
      .map(async (p) => {
        const tr =
          lang === 'el' && p.title
            ? []
            : await list('production_translations', {
                filter: `production="${p.id}" && language="${lang}" && translation_status="published"`,
                perPage: '1',
              });
        const associated = venueRuns.filter((r) => r.production === p.id);
        const stageTypes = [...new Set(associated.map((r) => stageType(r, spaces)).filter(Boolean))];
        const t = tr[0] || {};
        return {
          ...p,
          title: (lang === 'el' && p.title) || t.title || p.title || '',
          short_description: (lang !== 'el' && t.short_description) || p.short_description || '',
          description: (lang !== 'el' && t.description) || p.description || '',
          poster: mediaUrl(p.expand?.poster),
          hero: mediaUrl(p.expand?.hero_image),
          venue: { name: venue.name || 'Θέατρο Αθήναιον', address: venue.address || '', phone: venue.phone || '', email: venue.email || '' },
          gallery: (p.expand?.gallery || []).map((m) => ({ src: mediaUrl(m), alt: m.title || '' })).filter((g) => g.src),
          stageTypes,
          displayStatus: finishedHere(associated) ? 'past' : startedNow(p, associated) ? 'now' : p.display_status || 'now',
          presentations: presentationsOf(associated, spaces),
        };
      })
  );
  // Order: now → upcoming (soonest) → finished (latest first); inside each, priority from Work (higher first).
  // Finished ones always go to the end, whatever their priority.
  const rank = { now: 0, upcoming: 1, past: 2 };
  const startOf = (p) => (p.upcoming_date ? String(p.upcoming_date).slice(0, 10) : p.presentations[0]?.start || '');
  return result.filter((p) => p.title).sort((a, b) =>
    (rank[a.displayStatus] ?? 0) - (rank[b.displayStatus] ?? 0) ||
    (Number(b.priority) || 0) - (Number(a.priority) || 0) ||
    (a.displayStatus === 'past' ? startOf(b).localeCompare(startOf(a)) : startOf(a).localeCompare(startOf(b))));
}

// Σινεμά: themed months (collection film_series, Work → Σινεμά) with their films (productions type «film», field series).
// Each programme has a month («2026-12», field month; older records: starts). current = this month; next = nearest
// future month; past = earlier months (latest first). Cached 1 minute.
let seriesCache = null;
async function filmSeries() {
  if (seriesCache && seriesCache.expires > Date.now()) return seriesCache.rows;
  let rows = [];
  const qs = new URLSearchParams({ filter: 'published=true', expand: 'image', perPage: '200' });
  try {
    const res = await fetch(SERVER_BASE + '/api/collections/film_series/records?' + qs, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (res.status === 404) console.warn('[pocketbase] film_series collection not created yet');
    else if (!res.ok) recordError(`film_series: HTTP ${res.status}`);
    else rows = (await res.json()).items || [];
  } catch (e) { recordError(`film_series: network error — ${e?.message || e}`); }
  seriesCache = { rows, expires: Date.now() + 60 * 1000 };
  return rows;
}
export async function hasCinema() { return (await filmSeries()).length > 0; }
export async function cinema() {
  const [series, films] = await Promise.all([filmSeries(), shows('el', { films: 'only' })]);
  const t = todayAthens().slice(0, 7);
  const all = series.map((s) => {
    const list = films.filter((f) => f.series === s.id).sort((a, b) => (a.presentations[0]?.start || '').localeCompare(b.presentations[0]?.start || '') || (Number(b.priority) || 0) - (Number(a.priority) || 0));
    return { id: s.id, title: s.title || '', text: richHtml(s.text), month: s.month || day(s.starts).slice(0, 7), image: mediaUrl(s.expand?.image), films: list };
  }).filter((s) => s.month);
  const current = all.find((s) => s.month === t) || null;
  const next = all.filter((s) => s.month > t).sort((a, b) => a.month.localeCompare(b.month))[0] || null;
  const past = all.filter((s) => s.month < t).sort((a, b) => b.month.localeCompare(a.month));
  return { current, next, past, all };
}
// Text from Work's editor is HTML; older plain text becomes paragraphs.
const escHtml = (x) => x.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);
export const richHtml = (v) => {
  const x = String(v || '').trim();
  if (!x) return '';
  if (/<[a-z][\s\S]*>/i.test(x)) return x;
  if (/&(nbsp|amp|lt|gt|quot);/.test(x)) return '<p>' + x + '</p>'; // editor text without a paragraph
  return x.split(/\n\s*\n/).map((p) => '<p>' + escHtml(p).replace(/\n/g, '<br>') + '</p>').join('');
};
export const monthLabel = (d) => {
  if (!d) return '';
  const m = ['ΙΑΝΟΥΑΡΙΟΣ', 'ΦΕΒΡΟΥΑΡΙΟΣ', 'ΜΑΡΤΙΟΣ', 'ΑΠΡΙΛΙΟΣ', 'ΜΑΪΟΣ', 'ΙΟΥΝΙΟΣ', 'ΙΟΥΛΙΟΣ', 'ΑΥΓΟΥΣΤΟΣ', 'ΣΕΠΤΕΜΒΡΙΟΣ', 'ΟΚΤΩΒΡΙΟΣ', 'ΝΟΕΜΒΡΙΟΣ', 'ΔΕΚΕΜΒΡΙΟΣ'];
  return m[Number(d.slice(5, 7)) - 1] + ' ' + d.slice(0, 4);
};
// Film screenings (one run per screening: start_date = the day, hours = «20:30») → [{ date, label: «Πέμπτη 3 Δεκεμβρίου 20:30», past }].
// Older entries with free-text hours over a date range are shown as written.
const DAYS = ['Κυριακή', 'Δευτέρα', 'Τρίτη', 'Τετάρτη', 'Πέμπτη', 'Παρασκευή', 'Σάββατο'];
const MONTHS_GEN = ['Ιανουαρίου', 'Φεβρουαρίου', 'Μαρτίου', 'Απριλίου', 'Μαΐου', 'Ιουνίου', 'Ιουλίου', 'Αυγούστου', 'Σεπτεμβρίου', 'Οκτωβρίου', 'Νοεμβρίου', 'Δεκεμβρίου'];
export function screenings(f) {
  const t = todayAthens();
  return f.presentations.flatMap((x) => {
    const single = x.start && (!x.end || x.end === x.start) && /^\d{1,2}[:.]\d{2}$/.test(x.hours);
    if (single) {
      const [y, m, d] = x.start.split('-').map(Number);
      const wd = DAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
      return [{ date: x.start + ' ' + x.hours.replace('.', ':').padStart(5, '0'), label: `${wd} ${d} ${MONTHS_GEN[m - 1]} ${x.hours.replace('.', ':')}`, past: x.start < t, space: x.space }];
    }
    const text = x.hours ? x.hours.split(/\r?\n/) : [[x.start && formatDate(x.start), x.end && x.end !== x.start && '– ' + formatDate(x.end)].filter(Boolean).join(' ')];
    return text.map((l) => l.trim()).filter(Boolean).map((label) => ({ date: x.start || '', label, past: x.end ? x.end < t : false, space: x.space }));
  }).sort((a, b) => a.date.localeCompare(b.date));
}
export const filmLine = (f) => [f.director, f.year, f.duration].filter(Boolean).join(' · ');

// Homepage hero slides, chosen in Work (collection hero_slides, site="athinaion").
// Fallback when none are set: current productions at Athinaion with a hero image, else the theatre photo.
// Returns [{image, title, href, status}] — at most 5.
export async function heroSlides(lang, productions, fallbackImage) {
  const prefix = lang === 'en' ? '/en/performances/' : '/parastaseis/';
  const fromShow = (p) => (p ? { title: p.title, href: prefix + p.slug, status: p.displayStatus } : {});
  let rows = [];
  try {
    const qs = new URLSearchParams({ filter: 'site="athinaion" && active=true', sort: 'sort,created', expand: 'image', perPage: '10' });
    const res = await fetch(SERVER_BASE + '/api/collections/hero_slides/records?' + qs, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (res.status === 404) console.warn('[pocketbase] hero_slides collection not created yet; using automatic hero');
    else if (!res.ok) recordError(`hero_slides: HTTP ${res.status}`);
    else rows = (await res.json()).items || [];
  } catch (e) {
    recordError(`hero_slides: ${e?.message || e}`);
  }
  const chosen = rows
    .map((r) => {
      const p = productions.find((x) => x.id === r.production);
      const base = fromShow(p);
      const caption = (lang === 'en' ? r.caption_en : r.caption) || r.caption;
      return { image: mediaUrl(r.expand?.image), title: caption || base.title || '', href: r.link || base.href || '', status: caption && !p ? '' : base.status || '' };
    })
    .filter((x) => x.image);
  if (chosen.length) return chosen.slice(0, 5);
  const auto = productions
    .filter((p) => p.displayStatus !== 'past' && p.expand?.hero_image)
    .slice(0, 5)
    .map((p) => ({ image: mediaUrl(p.expand.hero_image), ...fromShow(p) }));
  return auto.length ? auto : fallbackImage ? [{ image: fallbackImage, title: '', href: '', status: '' }] : [];
}

// Small diagnostic used by /health.json — counts only, no record contents, no secrets.
export async function health() {
  lastErrors.length = 0;
  const [venues, productions, runs] = await Promise.all([
    list('venues', { filter: 'editorial_status="published"' }),
    list('productions', { filter: 'editorial_status="published"' }),
    list('runs'),
  ]);
  const venue = findVenue(venues);
  return {
    serverBase: SERVER_BASE,
    counts: { venues: venues.length, productions: productions.length, runs: runs.length },
    venue: venue ? { id: venue.id, slug: venue.slug } : null,
    runsAtVenue: venue ? runs.filter((r) => r.venue === venue.id).length : 0,
    errors: [...lastErrors],
  };
}
