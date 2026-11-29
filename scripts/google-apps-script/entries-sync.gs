/**
 * Lightning Square: copy new registrations onto the public entry lists.
 *
 * When someone submits a registration form, this copies ONLY their name,
 * US Chess ID, rating and section into that event's public entry sheet.
 * Email, phone, school, photo permission and anything else stay in the
 * private form responses and are never copied.
 *
 * The website reads the public entry sheet, so a new registration shows on
 * lightningsquarechess.org/events/... about a minute after it is submitted.
 *
 * Withdrawals are handled by hand: delete the player's row from the entry
 * sheet. (Do not run "backfill" afterwards, or it will add them back.)
 *
 * SETUP (once, about 3 minutes):
 *   1. Go to https://script.google.com, signed in as an account that can
 *      edit the forms and entry sheets. New project. Name it "Entry list sync".
 *   2. Delete what is there, paste this whole file, and save.
 *   3. In the function menu at the top pick "setup", press Run, and allow
 *      the permissions Google asks for (it needs to read the forms and
 *      edit the entry sheets).
 *   4. Optional: pick "backfill" and Run, to add anyone who registered
 *      before this was set up and is missing from the sheet. It never adds
 *      the same player twice.
 *
 * NEW EVENT: add a line to EVENTS below, then run "setup" again.
 */

// Registration form ID -> public entry sheet ID. Both IDs are the long
// string in the URL between /d/ and /edit (for a form, the EDIT link, not
// the /e/.../viewform link).
const EVENTS = [
  { name: "All Girls Winter Festival 2026", form: "1D9n4iHI7b7FnOezL56DaP47dK7opTVSdiieeIDzE_Yc", sheet: "1iDYYQIkG4VdFy6b_uqasb6qZ-jdoEmYAvcZoxJwbTtM" },
];

/* ------------------------------------------------------------------ */

/** Run once. Attaches a submit trigger to every form in EVENTS. */
function setup() {
  ScriptApp.getProjectTriggers()
    .filter((t) => t.getHandlerFunction() === "onRegistration")
    .forEach((t) => ScriptApp.deleteTrigger(t));
  const done = [];
  EVENTS.forEach((ev) => {
    ScriptApp.newTrigger("onRegistration").forForm(ev.form).onFormSubmit().create();
    done.push("Watching: " + ev.name);
  });
  Logger.log(done.join("\n"));
}

/** Runs on every form submission. */
function onRegistration(e) {
  const formId = e.source.getId();
  const ev = EVENTS.find((x) => x.form === formId);
  if (!ev) return;
  addPlayer(ev, readResponse(e.response));
}

/** Adds anyone in the form responses who is missing from the entry sheet. */
function backfill() {
  EVENTS.forEach((ev) => {
    let added = 0;
    FormApp.openById(ev.form).getResponses().forEach((r) => {
      if (addPlayer(ev, readResponse(r))) added += 1;
    });
    Logger.log(ev.name + ": added " + added);
  });
}

/* ------------------------------------------------------------------ */

/** Pulls only the four public fields out of one form response. */
function readResponse(response) {
  const player = { name: "", id: "", rating: "", section: "" };
  response.getItemResponses().forEach((ir) => {
    const q = ir.getItem().getTitle().toLowerCase();
    const a = String(ir.getResponse() || "").trim();
    if (!a) return;
    if (!player.name && /(player|full|first).*name|^name/.test(q) && !/parent|guardian|school/.test(q)) player.name = a;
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

/** Appends the player to the entry sheet unless already there. */
function addPlayer(ev, player) {
  if (!player.name) return false;
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    const sh = SpreadsheetApp.openById(ev.sheet).getSheets()[0];
    const values = sh.getDataRange().getValues();
    const headers = values[0].map((h) => String(h).trim().toLowerCase());
    const col = (re) => headers.findIndex((h) => re.test(h));
    const c = { name: col(/name|player/), id: col(/uscf|us chess|member|^id$/), rating: col(/rating/), section: col(/section/) };
    if (c.name < 0) throw new Error(ev.name + ": entry sheet has no Name column");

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
  } finally {
    lock.releaseLock();
  }
}
