/**
 * Lightning Square: registration forms -> public entry lists -> website.
 *
 * One Google Sheet, "Lightning Square event registrations", lists every
 * event. To put a new event (a January quad, a championship...) on the
 * website, add one row to it:
 *
 *     Event                 Date        Registration form
 *     January Quad 2027     1/17/2027   https://docs.google.com/forms/d/<id>/edit
 *
 * Within a minute this script fills in the rest of the row by itself:
 *   - creates the event's public entry list (a new sheet with only Name,
 *     US Chess ID, Rating and Section, viewable by anyone with the link),
 *   - copies in anyone who already registered,
 *   - starts watching the form, so every new registration is added,
 *   - writes the event's website page, lightningsquarechess.org/events/<name>,
 *     which shows the live entry list straight away. No website change needed.
 *
 * Email, phone, school, photo permission and anything else on the form stay
 * in the private form responses and are never copied.
 *
 * Withdrawals are handled by hand: delete the player's row from the event's
 * public entry list. The script never adds a player back once the event is
 * connected.
 *
 * SETUP (once, about 3 minutes), signed in as lightningsquarechess@gmail.com:
 *   1. Go to https://script.google.com. New project. Name it "Entry list sync".
 *   2. Delete what is there, paste this whole file, and save.
 *   3. In the function menu at the top pick "setup", press Run, and allow the
 *      permissions Google asks for. The log shows the link to the events sheet.
 *   4. Tell the website which sheet that is: its ID goes in "registry" in
 *      site/src/data/live-events.json (one-time).
 *
 * The account running this must be able to EDIT each registration form
 * (forms made by the club account always can).
 */

const SITE = "https://lightningsquarechess.org";
const REGISTRY_NAME = "Lightning Square event registrations";
const COLS = ["Event", "Date", "Registration form", "Website page", "Public entry list", "Sign-ups", "Status"];
const C = { event: 0, date: 1, form: 2, page: 3, sheet: 4, count: 5, status: 6 };
const LIVE = "Live";

/* Events that were set up before the events sheet existed. setup() adds
   them as already-connected rows, so their lists are left as they are. */
const EXISTING = [
  {
    event: "All Girls Winter Chess Festival",
    date: "12/19/2026",
    form: "https://docs.google.com/forms/d/1D9n4iHI7b7FnOezL56DaP47dK7opTVSdiieeIDzE_Yc/edit",
    slug: "girls-festival-2026",
    sheet: "1iDYYQIkG4VdFy6b_uqasb6qZ-jdoEmYAvcZoxJwbTtM",
  },
];

/* ------------------------------------------------------------------ setup */

/** Run once. Creates the events sheet and the triggers. Safe to run again. */
function setup() {
  const ss = registry_(true);
  const sh = ss.getSheets()[0];
  const have = sh.getDataRange().getValues().slice(1).map((r) => formId_(r[C.form]));
  EXISTING.forEach((x) => {
    if (have.indexOf(formId_(x.form)) >= 0) return;
    const row = new Array(COLS.length).fill("");
    row[C.event] = x.event;
    row[C.date] = x.date;
    row[C.form] = x.form;
    row[C.page] = SITE + "/events/" + x.slug;
    row[C.sheet] = "https://docs.google.com/spreadsheets/d/" + x.sheet + "/edit";
    row[C.status] = LIVE + " (set up before this sheet)";
    sh.appendRow(row);
  });

  ScriptApp.getProjectTriggers()
    .filter((t) => ["connectEvents", "onRegistration"].indexOf(t.getHandlerFunction()) >= 0)
    .forEach((t) => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger("connectEvents").forSpreadsheet(ss.getId()).onEdit().create();
  ScriptApp.newTrigger("connectEvents").timeBased().everyMinutes(15).create();
  connectEvents();
  Logger.log("Events sheet: " + ss.getUrl() + "\nID for live-events.json \"registry\": " + ss.getId());
}

/** The events sheet. Created (and shared view-only by link) on first use. */
function registry_(create) {
  const props = PropertiesService.getScriptProperties();
  const id = props.getProperty("REGISTRY");
  if (id) {
    try { return SpreadsheetApp.openById(id); } catch (err) { if (!create) throw err; }
  }
  if (!create) throw new Error("Run setup first.");
  const ss = SpreadsheetApp.create(REGISTRY_NAME);
  const sh = ss.getSheets()[0];
  sh.setName("Events");
  sh.getRange(1, 1, 1, COLS.length).setValues([COLS]).setFontWeight("bold").setBackground("#f1f3f4");
  sh.setFrozenRows(1);
  [260, 110, 380, 320, 320, 80, 360].forEach((w, i) => sh.setColumnWidth(i + 1, w));
  sh.getRange(1, C.page + 1, 1, 5).setNote("Filled in automatically. Leave blank.");
  sh.getRange(1, C.form + 1).setNote("The form's EDIT link (docs.google.com/forms/d/.../edit), not the share link.");
  // The website reads this sheet to find each event's public list. It holds
  // event names and links only, never anyone's details.
  DriveApp.getFileById(ss.getId()).setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
  props.setProperty("REGISTRY", ss.getId());
  return ss;
}

/* --------------------------------------------------------- connect events */

/**
 * Fills in every row that has an event and a form: website page, public
 * entry list, form trigger, sign-up count. Runs when the sheet is edited and
 * every 15 minutes.
 */
function connectEvents() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) return;
  try {
    const sh = registry_(false).getSheets()[0];
    const values = sh.getDataRange().getValues();
    const watched = ScriptApp.getProjectTriggers()
      .filter((t) => t.getHandlerFunction() === "onRegistration")
      .map((t) => t.getTriggerSourceId());
    const slugs = values.slice(1).map((r) => slugOf_(r[C.page])).filter(Boolean);

    for (let i = 1; i < values.length; i += 1) {
      const r = values[i];
      const name = String(r[C.event]).trim();
      const formUrl = String(r[C.form]).trim();
      if (!name || !formUrl) continue;
      const out = (col, v) => { if (r[col] !== v) { sh.getRange(i + 1, col + 1).setValue(v); r[col] = v; } };

      try {
        const formId = formId_(formUrl);
        if (!formId) throw new Error("Paste the form's EDIT link (docs.google.com/forms/d/.../edit), not the share link.");
        const form = FormApp.openById(formId);

        if (!slugOf_(r[C.page])) {
          const slug = uniqueSlug_(name, r[C.date], slugs);
          slugs.push(slug);
          out(C.page, SITE + "/events/" + slug);
        }

        let sheetId = sheetId_(r[C.sheet]);
        if (!sheetId) {
          const list = SpreadsheetApp.create(name + " – entry list (public)");
          list.getSheets()[0].getRange(1, 1, 1, 4).setValues([["Name", "USCF ID", "Rating", "Section"]]).setFontWeight("bold");
          list.getSheets()[0].setFrozenRows(1);
          DriveApp.getFileById(list.getId()).setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
          sheetId = list.getId();
          out(C.sheet, list.getUrl());
        }

        if (watched.indexOf(formId) < 0) {
          ScriptApp.newTrigger("onRegistration").forForm(form).onFormSubmit().create();
          watched.push(formId);
        }

        // Copy earlier registrations once, when the event is first connected.
        // Never again: a player deleted by hand (withdrew) must stay deleted.
        if (String(r[C.status]).indexOf(LIVE) !== 0) {
          form.getResponses().forEach((resp) => addPlayer_(sheetId, readResponse_(resp)));
        }

        out(C.count, Math.max(SpreadsheetApp.openById(sheetId).getSheets()[0].getLastRow() - 1, 0));
        if (String(r[C.status]).indexOf(LIVE) !== 0) out(C.status, LIVE + ": new sign-ups show on the website within a few minutes");
      } catch (err) {
        out(C.status, "Problem: " + (err && err.message ? err.message : err));
      }
    }
  } finally {
    lock.releaseLock();
  }
}

/** Runs on every form submission. */
function onRegistration(e) {
  const formId = e.source.getId();
  const row = registry_(false).getSheets()[0].getDataRange().getValues().slice(1)
    .find((r) => formId_(r[C.form]) === formId);
  const sheetId = row && sheetId_(row[C.sheet]);
  if (!sheetId) return;
  // Two registrations in the same second must not both see "not listed yet".
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try { addPlayer_(sheetId, readResponse_(e.response)); } finally { lock.releaseLock(); }
}

/* ---------------------------------------------------------------- helpers */

function formId_(v) {
  const s = String(v || "").trim();
  if (/\/forms\/d\/e\//.test(s)) return ""; // the public share link cannot be opened for editing
  const m = s.match(/\/forms\/d\/([\w-]{20,})/) || s.match(/^([\w-]{30,})$/);
  return m ? m[1] : "";
}

function sheetId_(v) {
  const m = String(v || "").match(/\/spreadsheets\/d\/([\w-]{20,})/) || String(v || "").match(/^([\w-]{30,})$/);
  return m ? m[1] : "";
}

function slugOf_(v) {
  const m = String(v || "").match(/\/events\/([a-z0-9-]+)/);
  return m ? m[1] : "";
}

/** "January Quad" + 1/17/2027 -> "january-quad-2027". */
function uniqueSlug_(name, date, taken) {
  let base = String(name).toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "event";
  const year = date instanceof Date ? String(date.getFullYear()) : (String(date).match(/\b(20\d\d)\b/) || [])[1];
  if (year && base.indexOf(year) < 0) base += "-" + year;
  let slug = base;
  for (let n = 2; taken.indexOf(slug) >= 0; n += 1) slug = base + "-" + n;
  return slug;
}

/** Pulls only the four public fields out of one form response. */
function readResponse_(response) {
  const player = { name: "", id: "", rating: "", section: "" };
  response.getItemResponses().forEach((ir) => {
    const q = ir.getItem().getTitle().toLowerCase();
    const a = String(ir.getResponse() || "").trim();
    if (!a) return;
    if (!player.name && /(player|full|first|student).*name|^name/.test(q) && !/parent|guardian|school|last/.test(q)) player.name = a;
    else if (!player.id && /uscf|us chess|member/.test(q) && !/expir|rating/.test(q)) player.id = a;
    else if (!player.rating && /rating/.test(q)) player.rating = a;
    else if (!player.section && /section/.test(q)) player.section = a;
  });

  player.name = player.name.replace(/\s+/g, " ").slice(0, 80);
  const digits = player.id.replace(/\D/g, "");
  player.id = digits.length >= 7 ? digits : "";
  // "NA", "none", "unrated" -> Unrated; "1234 (quick)" -> 1234.
  // A longer number is a US Chess ID typed in the wrong box, not a rating:
  // "31017389" must not become 3101. Those show as Unrated for a director to fix.
  const r = player.rating.match(/^\D*(\d{2,4})(?!\d)/);
  player.rating = r ? Number(r[1]) : "Unrated";
  return player;
}

/** Appends the player to the entry list unless already there. */
function addPlayer_(sheetId, player) {
  if (!player.name) return false;
  const sh = SpreadsheetApp.openById(sheetId).getSheets()[0];
  const values = sh.getDataRange().getValues();
  const headers = values[0].map((h) => String(h).trim().toLowerCase());
  const col = (re) => headers.findIndex((h) => re.test(h));
  const c = { name: col(/name|player/), id: col(/uscf|us chess|member|^id$/), rating: col(/rating/), section: col(/section/) };
  if (c.name < 0) throw new Error("The entry list has no Name column");

  // Same US Chess ID, or same name, means this player is already listed.
  const norm = (s) => String(s).toLowerCase().replace(/\s+/g, " ").trim();
  const exists = values.slice(1).some((row) =>
    (player.id && c.id >= 0 && String(row[c.id]).replace(/\D/g, "") === player.id) ||
    norm(row[c.name]) === norm(player.name));
  if (exists) return false;

  const row = new Array(headers.length).fill("");
  row[c.name] = player.name;
  if (c.id >= 0) row[c.id] = player.id;
  if (c.rating >= 0) row[c.rating] = player.rating;
  if (c.section >= 0) row[c.section] = player.section;
  sh.appendRow(row);
  return true;
}
