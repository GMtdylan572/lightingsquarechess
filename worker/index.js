/*
 * The site is static. This Worker answers /api/*, /video/* and /events/*
 * (see run_worker_first in wrangler.jsonc); everything else is served
 * straight from site/dist.
 *
 * POST /api/signup  stores an email for event announcements in D1.
 * GET  /api/entries/<slug>  the live entry lists for one event, read from
 *      the Google Sheets named in site/src/data/live-events.json (and only
 *      those). Cached at the edge for 60 seconds.
 * Works from fetch() (returns JSON) and from a plain form post without
 * JavaScript (redirects to /subscribed).
 */

import { fetchEntries, readCsv, sheetCsvUrl } from "../site/src/lib/entries.mjs";
import liveEvents from "../site/src/data/live-events.json";

const ROLES = new Set(["parent", "player", "coach", "school", "other"]);
const INTERESTS = new Set(["quads", "championships", "girls-festival", "classes"]);
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname === "/api/signup") {
      if (request.method !== "POST") return json({ ok: false, error: "Use POST." }, 405);
      return signup(request, env);
    }

    const entriesMatch = url.pathname.match(/^\/api\/entries\/([a-z0-9-]+)\/?$/);
    if (entriesMatch) {
      if (request.method !== "GET") return json({ ok: false, error: "Use GET." }, 405);
      return entries(entriesMatch[1], request, ctx);
    }

    if (url.pathname.startsWith("/api/")) return json({ ok: false, error: "Not found." }, 404);
    if (url.pathname.startsWith("/video/")) return video(request, env);
    if (url.pathname.startsWith("/events/")) return eventPage(request, env, ctx);
    return env.ASSETS.fetch(request);
  },
};

/**
 * Static assets answer every request with the whole file. Safari (iPhone,
 * iPad, Mac) will not play an MP4 unless the server can send just the part
 * it asks for ("Range: bytes=..."), so videos come through here and are
 * streamed out in the requested slice, without loading the file into memory.
 */
async function video(request, env) {
  if (request.method !== "GET" && request.method !== "HEAD") return new Response(null, { status: 405 });
  const asset = await env.ASSETS.fetch(new Request(request.url, { method: "GET", headers: { accept: "*/*" } }));
  const headers = new Headers(asset.headers);
  headers.set("accept-ranges", "bytes");
  headers.set("cache-control", "public, max-age=86400");
  const range = request.headers.get("range");
  const m = range && range.match(/^bytes=(\d*)-(\d*)$/);
  if (!asset.ok || !m) {
    return new Response(request.method === "HEAD" ? null : asset.body, { status: asset.status, headers });
  }

  // The asset store does not always say how big the file is. Without the
  // size a range cannot be answered, so read the file once to measure it.
  let body = asset.body;
  let size = Number(asset.headers.get("content-length"));
  if (!Number.isFinite(size) || size <= 0) {
    const buf = new Uint8Array(await asset.arrayBuffer());
    size = buf.byteLength;
    body = new Blob([buf]).stream();
  }

  let start, end;
  if (m[1] === "") { // "bytes=-500": the last 500 bytes
    start = Math.max(0, size - Number(m[2] || 0));
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  if (start >= size || start > end) {
    body?.cancel();
    return new Response(null, { status: 416, headers: { "content-range": `bytes */${size}` } });
  }

  headers.set("content-range", `bytes ${start}-${end}/${size}`);
  headers.set("content-length", String(end - start + 1));
  if (request.method === "HEAD") {
    body?.cancel();
    return new Response(null, { status: 206, headers });
  }
  return new Response(slice(body, start, end), { status: 206, headers });
}

/** Passes through only bytes start..end (inclusive) of a stream. */
function slice(body, start, end) {
  let pos = 0;
  const reader = body.getReader();
  return new ReadableStream({
    async pull(controller) {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) { controller.close(); return; }
        const from = Math.max(start - pos, 0);
        const to = Math.min(end - pos + 1, value.byteLength);
        pos += value.byteLength;
        if (to > from) controller.enqueue(value.subarray(from, to));
        if (pos > end) { controller.close(); reader.cancel(); return; }
        if (to > from) return;
      }
    },
    cancel(reason) { reader.cancel(reason); },
  });
}

async function signup(request, env) {
  const wantsJson = (request.headers.get("accept") || "").includes("application/json");

  let form;
  try {
    form = await request.formData();
  } catch {
    return reply(wantsJson, { ok: false, error: "Could not read the form." }, 400);
  }

  // Honeypot: a field people never see. Bots fill it in; pretend it worked.
  if ((form.get("website") || "").toString().trim()) return reply(wantsJson, { ok: true }, 200);

  const email = (form.get("email") || "").toString().trim().toLowerCase().slice(0, 254);
  if (!EMAIL.test(email)) return reply(wantsJson, { ok: false, error: "Please enter a valid email address." }, 400);

  const name = (form.get("name") || "").toString().trim().slice(0, 120) || null;
  const roleRaw = (form.get("role") || "").toString();
  const role = ROLES.has(roleRaw) ? roleRaw : null;
  const interests = form.getAll("interests").map(String).filter((i) => INTERESTS.has(i));
  const page = (form.get("page") || "").toString().slice(0, 200) || null;

  try {
    // Signing up again updates the details instead of failing.
    await env.DB.prepare(
      `INSERT INTO signups (email, name, role, interests, page)
       VALUES (?1, ?2, ?3, ?4, ?5)
       ON CONFLICT(email) DO UPDATE SET
         name = COALESCE(excluded.name, signups.name),
         role = COALESCE(excluded.role, signups.role),
         interests = CASE WHEN excluded.interests = '' THEN signups.interests ELSE excluded.interests END`
    )
      .bind(email, name, role, interests.join(","), page)
      .run();
  } catch (err) {
    console.error("signup insert failed", err);
    return reply(wantsJson, { ok: false, error: "Something went wrong. Please email us instead." }, 500);
  }

  return reply(wantsJson, { ok: true }, 200);
}

function reply(wantsJson, body, status) {
  if (wantsJson) return json(body, status);
  const target = body.ok ? "/subscribed" : "/subscribed?error=1";
  return new Response(null, { status: 303, headers: { location: target } });
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

const ENTRIES_TTL = 60;

async function entries(slug, request, ctx) {
  // A listed event with no entry sheet yet defers to the events sheet once
  // the event is added there.
  const listed = liveEvents.events.find((e) => e.slug === slug);
  const event = listed && listed.parts.some((p) => p.sheet) ? listed : (await registryEvent(slug)) || listed;
  if (!event) return json({ ok: false, error: "No such event." }, 404);

  const cache = caches.default;
  const cacheKey = new Request(new URL(`/api/entries/${slug}`, request.url).toString());
  const hit = await cache.match(cacheKey);
  if (hit) return hit;

  // One sheet failing (unshared, renamed) must not hide the others.
  const parts = await Promise.all(
    event.parts.map(async (part) => {
      if (!part.sheet) return { key: part.key, entries: [] };
      try {
        const list = await fetchEntries(part.sheet, { cf: { cacheTtl: ENTRIES_TTL, cacheEverything: true } }, event.withdrawn);
        return { key: part.key, entries: list };
      } catch (err) {
        console.error("entries fetch failed", slug, part.key, err);
        return { key: part.key, entries: null, error: "This list could not be loaded just now." };
      }
    })
  );

  const ok = parts.some((p) => p.entries);
  const response = new Response(JSON.stringify({ ok, slug, fetchedAt: new Date().toISOString(), parts }), {
    status: ok ? 200 : 502,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": `public, max-age=${ENTRIES_TTL}`,
    },
  });
  if (ok) ctx.waitUntil(cache.put(cacheKey, response.clone()));
  return response;
}

/* ------------------------------------------------------- events sheet */

/*
 * Events added in the club's events Google Sheet (see
 * scripts/google-apps-script/entries-sync.gs) go live without a deploy:
 * /events/<slug> serves a blank built page with that event filled in, and
 * /api/entries/<slug> reads the entry list the sheet links to. Only sheets
 * linked from that one club-owned sheet (or live-events.json) are ever read.
 */
const REGISTRY_TTL = 60;

async function registryEvents() {
  if (!liveEvents.registry) return [];
  try {
    const res = await fetch(sheetCsvUrl(liveEvents.registry), { redirect: "follow", cf: { cacheTtl: REGISTRY_TTL, cacheEverything: true } });
    if (!res.ok || !(res.headers.get("content-type") || "").includes("text/csv")) return [];
    const rows = readCsv(await res.text());
    const head = (rows[0] || []).map((h) => h.trim().toLowerCase());
    const col = (re) => head.findIndex((h) => re.test(h));
    const c = { name: col(/^event/), date: col(/date/), page: col(/website/), sheet: col(/entry list/) };
    if (c.name < 0 || c.page < 0 || c.sheet < 0) return [];
    return rows.slice(1).flatMap((r) => {
      const slug = ((r[c.page] || "").match(/\/events\/([a-z0-9-]+)/) || [])[1];
      const sheet = ((r[c.sheet] || "").match(/\/spreadsheets\/d\/([\w-]{20,})/) || [])[1];
      const name = (r[c.name] || "").trim().slice(0, 120);
      if (!slug || !sheet || !name || slug.startsWith("_")) return [];
      const date = parseDate(c.date >= 0 ? r[c.date] : "");
      return [{ slug, name, date, parts: [{ key: "main", label: "Entries", detail: "", sheet }] }];
    });
  } catch (err) {
    console.error("events sheet unavailable", err);
    return [];
  }
}

async function registryEvent(slug) {
  return (await registryEvents()).find((e) => e.slug === slug) || null;
}

/** "1/17/2027" or "2027-01-17" -> Date (UTC noon, so the day never shifts). */
function parseDate(text) {
  const t = (text || "").trim();
  let m = t.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], 12));
  m = t.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (m) return new Date(Date.UTC(+m[3], +m[1] - 1, +m[2], 12));
  const d = new Date(t);
  return Number.isNaN(d.getTime()) ? null : d;
}

const escapeHtml = (s) => s.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]);

async function eventPage(request, env, ctx) {
  const url = new URL(request.url);
  // The blank page is only ever served filled in.
  if (url.pathname.startsWith("/events/_template")) return env.ASSETS.fetch(new Request(new URL("/404", url)));
  const asset = await env.ASSETS.fetch(request);
  const m = url.pathname.match(/^\/events\/([a-z0-9-]+)\/?$/);
  if (asset.status !== 404 || !m) return asset;
  const event = await registryEvent(m[1]);
  if (!event) return asset;
  if (!url.pathname.endsWith("/")) return Response.redirect(`${url.origin}${url.pathname}/`, 308);

  const tpl = await env.ASSETS.fetch(new Request(new URL("/events/_template/", url), { headers: { accept: "text/html" } }));
  if (!tpl.ok) return asset;
  const display = event.date
    ? event.date.toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", year: "numeric", timeZone: "UTC" })
    : "";

  // The entry list is fetched here too, so the page arrives already filled in.
  const list = await entries(event.slug, request, ctx);
  const body = list.ok ? await list.json() : { fetchedAt: new Date().toISOString(), parts: [{ key: "main", entries: null }] };
  const payload = {
    slug: event.slug,
    date: event.date ? event.date.toISOString().slice(0, 10) : "",
    parts: [{ key: "main", label: "Entries", detail: "" }],
    entries: { fetchedAt: body.fetchedAt, parts: body.parts },
    live: null,
  };
  const html = (await tpl.text())
    .replace(/(<script[^>]*id="event-data"[^>]*>)[\s\S]*?(<\/script>)/, (_, a, b) => a + JSON.stringify(payload).replace(/</g, "\\u003c") + b)
    // Functions, not strings, so a "$" in an event name is not read as a pattern.
    .replaceAll("__EVENT_NAME__", () => escapeHtml(event.name))
    .replaceAll("__EVENT_DATE__", () => escapeHtml(display))
    .replaceAll("__EVENT_ISO__", () => payload.date)
    .replaceAll("__SLUG__", () => event.slug)
    .replaceAll("/events/_template/", () => `/events/${event.slug}/`);
  return new Response(html, {
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=60" },
  });
}
