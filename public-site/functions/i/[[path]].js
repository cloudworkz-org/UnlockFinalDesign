// Serves one investor's own page at /i/<id>/ from SERVE_DB, sends them to the files that page
// links to, and records how the page is used. That is all it does.
//
//   GET|HEAD /i/<id>            308 to /i/<id>/        (no lookup)
//   GET|HEAD /i/<id>/index.html 308 to /i/<id>/
//   GET|HEAD /i/<id>/           the page, if it is on; otherwise the site's own answer
//   GET|HEAD /i/<id>/f/<name>   302 to the site path of that file of the page; otherwise the
//                               site's own answer
//   POST     /i/<id>/e          records events: 204, 400, or 404 when the page isn't on. Past a
//                               daily cap the events are dropped and the answer is the same 204.
//   anything else               the site's own answer
//
// - With no SERVE_DB binding, or a database that fails, it steps aside: a GET or HEAD gets the
//   site's own answer (next()) and a POST gets 404. It never gives a 500.
// - It reads nothing about the visitor. It doesn't read a single header of the request, so
//   not the address, the country, the user agent or a cookie, and it logs nothing. What it
//   stores is the columns of the events table, and the columns of event_counts, which the daily
//   caps are counted in: a day, a scope (a page, or all pages) and a count. Nothing else, and
//   nothing in the counts is about the visitor.
// - It touches SERVE_DB and nothing else, and it has no imports: the copy on the site is this
//   one file. The few rules it repeats from the investorx app (the limits in TRACKING, the
//   link id and the site path) are checked against the originals by tests in that repo.

// shared/wire.ts, TRACKING: the limits this side holds to.
export const LIMITS = Object.freeze({
  maxSeconds: 1800,
  maxBodyBytes: 4096,
  maxEventsPerBatch: 20,
  maxEventsPerVisit: 400,
  // The most events one page, and all pages together, may store on one UTC day. Past either, an
  // event is dropped, and a request that finds a cap reached writes nothing. A cap is hard: what
  // is stored never passes it, however many batches arrive together. A page's cap is under the
  // day's, and a page adds at most its own cap to the day's counter, so no page alone can use the
  // whole day. Why these values:
  // - D1 counts each index entry as a row written, and `events` has two indexes, so an event
  //   costs 3 rows when it is added and 3 more when the prune deletes it 90 days later.
  // - Each accepted batch also updates two counters (the page's and the day's).
  // - So even a flood of one-event batches writes about 5,000 × 6 + 5,000 × 2 = 40,000 rows a
  //   day, plus the 2 counter rows of each request that was in flight when a cap was reached.
  //   That is under half of D1's free 100,000, which every database on the account shares, and
  //   it leaves the rest for the admin and the site's own databases.
  // - One visit records at most about 125 events (1,800 seconds at one every 15 seconds, plus
  //   clicks), so a page's cap still allows 8 full-length visits a day.
  maxEventsPerPagePerDay: 1000,
  maxEventsPerDay: 5000,
  retentionDays: 90,
  pruneEveryMs: 3600000,
});

// shared/ids.ts, LINK_ID_RE: a link id and a visit token are 22 characters of base64url.
export const ID_RE = /^[A-Za-z0-9_-]{22}$/;

// shared/sections.ts, isSitePath: a file is only ever sent to a path on this site, in plain
// characters (no query, no escapes, no spaces, no backslashes), never up a level or elsewhere.
const SITE_PATH_RE = /^\/[A-Za-z0-9][A-Za-z0-9/_.-]*$/;
export function isSitePath(path) {
  return (
    typeof path === "string" &&
    SITE_PATH_RE.test(path) &&
    !path.includes("..") &&
    !path.includes("//")
  );
}

// A file is asked for by the name its page gives it: the last part of a site path.
const NAME_RE = /^[A-Za-z0-9._-]+$/;

const DAY_MS = 86400000;

// The caps are counted per UTC day, and only today's counters are ever read. The prune keeps
// today's, yesterday's and the day before's, and deletes the days before those.
const COUNTS_KEPT_DAYS = 2;

// The UTC day of a time, as YYYY-MM-DD: the day column of event_counts.
const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);

// What every answer of this Function says. A page, a redirect and an event all hold a link id
// in their address, so none of them is kept by a cache, and none passes the address on.
const PRIVATE = {
  "Cache-Control": "private, no-store",
  "Referrer-Policy": "no-referrer",
};
// A page also says what the site's own headers file would say for it (that file doesn't
// apply to the answer of a Function), and that it is not for search engines. And it asks not
// to be transformed: the zone's own features (email address obfuscation, Rocket Loader,
// analytics injection) rewrite HTML on the way out, and this page is stored and approved as
// exact bytes. no-transform is a request, which the zone is free to ignore.
const PAGE = {
  "Content-Type": "text/html; charset=utf-8",
  ...PRIVATE,
  "Cache-Control": `${PRIVATE["Cache-Control"]}, no-transform`,
  "X-Robots-Tag": "noindex, nofollow",
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
};

const reply = (status) => new Response(null, { status, headers: PRIVATE });

// Which of this Function's addresses a path is, or null for any other. The path is read as it
// stands: nothing is decoded, so only the plain forms below are ours.
function routeOf(pathname) {
  const [lead, base, id, first, second, ...more] = pathname.split("/");
  if (lead !== "" || base !== "i" || !ID_RE.test(id) || more.length > 0)
    return null;
  if (first === undefined) return { kind: "redirect", id };
  if (second === undefined) {
    if (first === "") return { kind: "page", id };
    if (first === "index.html") return { kind: "redirect", id };
    if (first === "e") return { kind: "events", id };
    return null;
  }
  return first === "f" && NAME_RE.test(second)
    ? { kind: "file", id, name: second }
    : null;
}

// Where an investor's link is meant to be: the folder, so that the page's own f/ links have
// the right base.
const toFolder = (id) =>
  new Response(null, {
    status: 308,
    headers: { Location: `/i/${id}/`, ...PRIVATE },
  });

// A page that is on, as stored.
async function servePage(db, id, method) {
  const page = await db
    .prepare("SELECT html FROM pages WHERE id = ? AND active = 1")
    .bind(id)
    .first();
  if (!page) return null;
  return new Response(method === "HEAD" ? null : page.html, {
    status: 200,
    headers: PAGE,
  });
}

// A file of a page that is on. The path was checked when the page was made; it goes into a
// redirect, so it is checked again.
async function serveFile(db, id, name) {
  const file = await db
    .prepare(
      "SELECT f.site_path FROM page_files f JOIN pages p ON p.id = f.page_id " +
        "WHERE p.id = ? AND p.active = 1 AND f.name = ?",
    )
    .bind(id, name)
    .first();
  if (!file || !isSitePath(file.site_path)) return null;
  return new Response(null, {
    status: 302,
    headers: { Location: file.site_path, ...PRIVATE },
  });
}

// The body, as bytes, or null if it is more than the limit. It is read as it arrives and
// cancelled once it passes the limit, so no more than that is ever taken in. The length the
// request claims is not looked at: it can be anything.
async function readBody(stream, limit) {
  if (!stream) return new Uint8Array(0);
  const reader = stream.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

// The batch: { v: <visit token>, e: [events] }, with 1 to 20 events. Null if it is anything
// else. What is inside the events is not looked at here.
function parseBatch(bytes) {
  let batch;
  try {
    batch = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return null;
  }
  if (batch === null || typeof batch !== "object" || Array.isArray(batch))
    return null;
  const { v, e } = batch;
  if (
    typeof v !== "string" ||
    !ID_RE.test(v) ||
    !Array.isArray(e) ||
    e.length < 1 ||
    e.length > LIMITS.maxEventsPerBatch
  )
    return null;
  return { v, e };
}

// The ids of a page's sections, from its stored [{id, label}]; none if that can't be read.
function sectionIds(stored) {
  try {
    const list = JSON.parse(stored);
    return new Set(
      Array.isArray(list)
        ? list.map((s) => s && s.id).filter((id) => typeof id === "string")
        : [],
    );
  } catch {
    return new Set();
  }
}

// One event as the row it becomes, or null if it is dropped: an unknown type, a block that
// isn't a section of the page, seconds that aren't a whole number from 0 to the limit.
function rowOf(event, sections) {
  if (event === null || typeof event !== "object") return null;
  switch (event.t) {
    case "visit":
    case "time":
      return Number.isInteger(event.s) &&
        event.s >= 0 &&
        event.s <= LIMITS.maxSeconds
        ? { type: event.t, block: null, seconds: event.s }
        : null;
    case "click":
    case "video_start":
    case "video_complete":
      return typeof event.b === "string" && sections.has(event.b)
        ? { type: event.t, block: event.b, seconds: null }
        : null;
    default:
      return null;
  }
}

// An event is stored only while three things hold, each counted in the statement itself, so
// that batches that arrive together can't take any of them past its limit: its visit has fewer
// events than the limit, and the page's counter and the day's counter, as they were before this
// batch added to them, plus the events of the batch placed before this one, are under their caps.
//
// The batch's own counter statements have run first, so the counters already hold it: the page's
// all of it (ADD_TO_PAGE), the day's only what the page had room for (ADD_TO_DAY). `held` reads
// them and works the page's back to what it was. `prior` works the day's back by the same amount
// that ADD_TO_DAY added to it: what the page had room for, from none to the whole batch.
const INSERT =
  "WITH held (page_before, day_now) AS (" +
  "SELECT (SELECT n FROM event_counts WHERE day = ? AND scope = ?) - ?, " +
  "(SELECT n FROM event_counts WHERE day = ? AND scope = 'all')), " +
  "prior (page_before, day_before) AS (" +
  "SELECT page_before, day_now - MAX(0, MIN(?, ? - page_before)) FROM held) " +
  "INSERT INTO events (page_id, visit, type, block, seconds, at) " +
  "SELECT ?, ?, ?, ?, ?, ? FROM prior " +
  "WHERE (SELECT COUNT(*) FROM events WHERE page_id = ? AND visit = ?) < ? " +
  "AND page_before + ? < ? " +
  "AND day_before + ? < ?";

// Adds the whole batch to its page's counter for the day, which the first event of the day for
// that page creates. The page's id is 22 characters, so it can't be the day's scope, "all".
const ADD_TO_PAGE =
  "INSERT INTO event_counts (day, scope, n) VALUES (?, ?, ?) " +
  "ON CONFLICT (day, scope) DO UPDATE SET n = event_counts.n + excluded.n";

// Adds to the day's counter ("all") only the events of the batch that its page still had room
// for, by the page's counter as it stands before ADD_TO_PAGE adds the batch: none once the page
// is full. A flooded page therefore blocks itself, by its own counter, and adds at most its cap
// to the day's counter, so the day keeps its room for the other pages. (A page that has no
// counter yet has used nothing. The WHERE only makes SQLite read ON CONFLICT as part of this
// statement.)
const ADD_TO_DAY =
  "INSERT INTO event_counts (day, scope, n) " +
  "SELECT ?, 'all', MAX(0, MIN(?, ? - COALESCE(" +
  "(SELECT n FROM event_counts WHERE day = ? AND scope = ?), 0))) " +
  "WHERE 1 " +
  "ON CONFLICT (day, scope) DO UPDATE SET n = event_counts.n + excluded.n";

// What the page and all pages have added so far on this day, from both counters in one query
// (two rows at most). A scope with no row has added nothing.
async function usedOn(db, day, id) {
  const { results } = await db
    .prepare(
      "SELECT scope, n FROM event_counts WHERE day = ? AND scope IN ('all', ?)",
    )
    .bind(day, id)
    .all();
  const used = { all: 0, page: 0 };
  for (const row of results) {
    if (row.scope === "all") used.all = row.n;
    else used.page = row.n;
  }
  return used;
}

// Deletes the events older than the retention, and the counters older than they are read for,
// at most once an hour. The hour is claimed in one statement, which gives a row back only to
// the request that got it. It is best effort: it never fails, and one that did fail is tried
// again by a later request.
async function prune(db, now) {
  try {
    const claimed = await db
      .prepare(
        "INSERT INTO meta (key, value) VALUES ('last_prune', ?) " +
          "ON CONFLICT (key) DO UPDATE SET value = excluded.value " +
          "WHERE CAST(meta.value AS INTEGER) <= ? RETURNING value",
      )
      .bind(String(now), now - LIMITS.pruneEveryMs)
      .first();
    if (!claimed) return;
    await db
      .prepare("DELETE FROM events WHERE at < ?")
      .bind(now - LIMITS.retentionDays * DAY_MS)
      .run();
    await db
      .prepare("DELETE FROM event_counts WHERE day < ?")
      .bind(dayOf(now - COUNTS_KEPT_DAYS * DAY_MS))
      .run();
  } catch {
    // Nothing to do: the next request after the hour tries again.
  }
}

// POST /i/<id>/e. A batch that can't be read is 400, whatever page it is for; a page that
// isn't on is 404, and a page that never was gives the same 404; anything else is 204, whether
// or not anything in it was stored.
async function record(context, db, id) {
  const bytes = await readBody(context.request.body, LIMITS.maxBodyBytes);
  const batch = bytes === null ? null : parseBatch(bytes);
  if (batch === null) return reply(400);

  const page = await db
    .prepare("SELECT sections FROM pages WHERE id = ? AND active = 1")
    .bind(id)
    .first();
  if (!page) return reply(404);

  const now = Date.now();
  const sections = sectionIds(page.sections);
  const rows = batch.e.map((event) => rowOf(event, sections)).filter(Boolean);
  if (rows.length === 0) return reply(204);

  // The daily caps, for this page and for all pages. Past either, the events are dropped, and
  // the answer is the same 204 that stored events get, so a flood learns nothing from it. Nothing
  // is written then, not even the prune below: a request that is dropped reads and no more. A
  // batch that would cross a cap is cut to what fits.
  //
  // Both counters are read in one query. That read only decides whether to go on and how many
  // events to try: batches that arrive together can all read the same counters, so it can't
  // hold a cap. The caps are held where the events are written, in one batch. It adds all of its
  // events to the page's counter, and to the day's counter only those the page still had room
  // for (none once the page is full), so a page that is flooded blocks itself and adds at most
  // its cap to the day's counter, which keeps its room for the other pages. Then each event is
  // stored only while the counters as they were before the batch, plus the events of the batch
  // placed before it, are under their caps. D1 runs a batch's statements one after another with
  // nothing of another batch between them, so what is stored never passes a cap, however many
  // batches arrive together. The page's counter can run ahead of what was stored, because the
  // batches that lose such a race still count into it. The day's can too, but only by events
  // refused for lack of day room, near the day's end, or dropped by a visit's own cap. Neither
  // falls behind what was stored: fewer events are stored, never more.
  const day = dayOf(now);
  const used = await usedOn(db, day, id);
  const room = Math.min(
    LIMITS.maxEventsPerPagePerDay - used.page,
    LIMITS.maxEventsPerDay - used.all,
  );
  if (room <= 0) return reply(204);

  context.waitUntil(prune(db, now));

  // A visit starts with a visit event. For a token that has nothing stored yet, a batch whose
  // first event (of those that are kept) is anything else stores nothing.
  const seen = await db
    .prepare("SELECT COUNT(*) AS n FROM events WHERE page_id = ? AND visit = ?")
    .bind(id, batch.v)
    .first();
  const stored = seen ? seen.n : 0;
  if (
    stored >= LIMITS.maxEventsPerVisit ||
    (stored === 0 && rows[0].type !== "visit")
  )
    return reply(204);

  const keep = rows.slice(0, Math.min(room, LIMITS.maxEventsPerVisit - stored));
  const size = keep.length;
  const pageCap = LIMITS.maxEventsPerPagePerDay;
  const dayCap = LIMITS.maxEventsPerDay;
  const insert = db.prepare(INSERT);
  await db.batch([
    db.prepare(ADD_TO_DAY).bind(day, size, pageCap, day, id),
    db.prepare(ADD_TO_PAGE).bind(day, id, size),
    // `placed` is how many events of the batch come before this one.
    ...keep.map((row, placed) =>
      insert.bind(
        day,
        id,
        size,
        day,
        size,
        pageCap,
        id,
        batch.v,
        row.type,
        row.block,
        row.seconds,
        now,
        id,
        batch.v,
        LIMITS.maxEventsPerVisit,
        placed,
        pageCap,
        placed,
        dayCap,
      ),
    ),
  ]);
  return reply(204);
}

export async function onRequest(context) {
  const { request, env, next } = context;
  const route = routeOf(new URL(request.url).pathname);
  const events =
    request.method === "POST" && route !== null && route.kind === "events";
  const reading =
    (request.method === "GET" || request.method === "HEAD") &&
    route !== null &&
    route.kind !== "events";
  if (!events && !reading) return next();

  const db = env && env.SERVE_DB;
  if (!db) return events ? reply(404) : next();

  // The answer, or null for "the site's own". next() is called once, outside the try, and
  // what it gives is returned as it is.
  let answer = null;
  try {
    if (events) answer = await record(context, db, route.id);
    else if (route.kind === "redirect") answer = toFolder(route.id);
    else if (route.kind === "page")
      answer = await servePage(db, route.id, request.method);
    else answer = await serveFile(db, route.id, route.name);
  } catch {
    answer = events ? reply(404) : null;
  }
  return answer === null ? next() : answer;
}
