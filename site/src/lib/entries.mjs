/*
 * Reads a Google Sheets entry list (CSV export) into clean entries.
 *
 * Shared by the Worker (live, /api/entries/<slug>) and the Astro build
 * (a snapshot baked into each event page, so the page is never empty even
 * if Google or the API is down). Plain JS so both can import it.
 *
 * Only Name, USCF ID, Rating and Section leave this file. Any other column a
 * director adds to the sheet (check-in, phone, notes) is dropped here.
 */

export const sheetCsvUrl = (id) => `https://docs.google.com/spreadsheets/d/${id}/export?format=csv`;

/** Small CSV reader that handles quoted cells, "" escapes and CRLF. */
export function readCsv(input) {
  const rows = [];
  let row = [];
  let cell = "";
  let quoted = false;
  const text = input.replace(/^﻿/, "");

  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (quoted) {
      if (char === '"' && text[i + 1] === '"') { cell += '"'; i += 1; }
      else if (char === '"') quoted = false;
      else cell += char;
    } else if (char === '"') quoted = true;
    else if (char === ",") { row.push(cell); cell = ""; }
    else if (char === "\n" || char === "\r") {
      if (char === "\r" && text[i + 1] === "\n") i += 1;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else cell += char;
  }
  row.push(cell);
  rows.push(row);
  return rows.filter((r) => r.some((v) => v.trim()));
}

/* "aaden cao" -> "Aaden Cao", "Adrian BISWAS" -> "Adrian Biswas". Words in
   mixed case ("McDonald", "DeAndre") are left exactly as typed. */
function tidyName(raw) {
  return raw
    .trim()
    .replace(/\s+/g, " ")
    .split(" ")
    .map((w) => (w.length > 1 && (w === w.toLowerCase() || w === w.toUpperCase())
      ? w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()
      : w.charAt(0).toUpperCase() + w.slice(1)))
    .join(" ");
}

function findColumn(headers, ...patterns) {
  return headers.findIndex((h) => patterns.some((p) => p.test(h)));
}

/**
 * @returns {{ name: string, id: string, rating: number | null, section: string }[]}
 */
export function parseEntries(csv) {
  const rows = readCsv(csv);
  if (rows.length === 0) return [];
  const headers = rows[0].map((h) => h.trim().toLowerCase());
  const col = {
    name: findColumn(headers, /^name$/, /player/, /name/),
    id: findColumn(headers, /uscf/, /us chess/, /member/, /^id$/),
    rating: findColumn(headers, /rating/),
    section: findColumn(headers, /section/),
  };
  if (col.name < 0) throw new Error("The entry sheet has no Name column.");

  const seen = new Set();
  const entries = [];
  for (const r of rows.slice(1, 1001)) {
    const name = tidyName(r[col.name] ?? "").slice(0, 80);
    if (!name) continue;
    const id = col.id >= 0 ? (r[col.id] ?? "").replace(/\D/g, "").slice(0, 10) : "";
    // The same player submitting the form twice should show once.
    const key = id || name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const ratingText = col.rating >= 0 ? (r[col.rating] ?? "").trim() : "";
    const rating = /^\d{1,4}/.test(ratingText) ? Number.parseInt(ratingText, 10) : null;
    // The festival form first said "First Move (unrated)", later "(Non-rated)":
    // show both as one section, with the club's word.
    const section = col.section >= 0
      ? (r[col.section] ?? "").trim().replace(/\(\s*un-?rated\s*\)/i, "(Non-rated)").slice(0, 40)
      : "";
    entries.push({ name, id, rating, section });
  }
  return entries;
}

/**
 * Players who withdrew, listed by US Chess ID or name in live-events.json
 * ("withdrawn"). They are left off the website even while their row is still
 * in the Google Sheet.
 */
export function dropWithdrawn(entries, withdrawn = []) {
  if (!withdrawn.length) return entries;
  const norm = (s) => String(s).toLowerCase().replace(/\s+/g, " ").trim();
  const out = new Set(withdrawn.map((w) => (/^\d{7,}$/.test(String(w).trim()) ? String(w).trim() : norm(w))));
  return entries.filter((e) => !(e.id && out.has(e.id)) && !out.has(norm(e.name)));
}

/** Fetch one sheet and parse it. Throws if Google sends anything but CSV
    (a sign-in page, an error page), so HTML can never be shown as data. */
export async function fetchEntries(sheetId, init = {}, withdrawn = []) {
  const res = await fetch(sheetCsvUrl(sheetId), { redirect: "follow", ...init });
  const type = res.headers.get("content-type") || "";
  if (!res.ok || !type.includes("text/csv")) {
    throw new Error(`Entry sheet unavailable (${res.status} ${type.split(";")[0] || "no type"}).`);
  }
  return dropWithdrawn(parseEntries(await res.text()), withdrawn);
}
