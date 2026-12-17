// Hourly sweep (9am-7pm Central) for the clear-to-close client survey.
//
// 1. TRIGGER   Loan hits Clear to Close in Jungo (Encompass-synced status
//              "Clear to Close" or Clear_to_Close_Date__c).
// 2. CHECK-IN  ONE short post in the loan's RingCentral team chat, @team:
//              "OK to send? Reply YES, or NO + why." Survey is held 24 hours.
//                "NO <why>" (or older "OPT OUT <1-5> [note]") -> reason picked
//                from the why, saved to the Loan in Jungo, survey cancelled.
//                "YES"/"SEND" -> undoes a chat opt-out. Latest reply wins.
//              Replies are honored at any point in the cadence. No follow-up
//              posts go to the thread (Ethan, 12/15/2026); outcomes are Jungo Tasks.
// 3. CADENCE   After the hold, text the borrowers from 414-488-0438.
//              Two borrowers with an existing group thread -> one group text.
//              Otherwise -> individual text to each borrower.
//              Greetings use each person's preferred name and are built from
//              the Contact that owns the destination number; borrowers who
//              share a number get one text greeting both. A number no linked
//              Contact owns is not texted (Ethan is flagged). See lib/people.mjs.
//              3 touches (default days 0, 2, 5 after the hold); stops as soon
//              as the survey is submitted or the loan is opted out.
//
// A Survey Opt-Out Reason set directly in Jungo always wins.
// Jungo fields are REUSED existing Loan fields (relabeled); see F in salesforce.mjs.
// Env (besides Salesforce/RingCentral): SURVEY_START_DATE (YYYY-MM-DD),
// SURVEY_ENABLED ("true"), SURVEY_HOLD_HOURS (default 24),
// SURVEY_CADENCE_DAYS (default "0,2,5").
import crypto from "node:crypto";
import { query, updateLoan, claimLoan, createTask, LOAN, F, REASON_VALUES, parseState, fmtState } from "../lib/salesforce.mjs";
import { planTexts, safeToSend, joinNames, last10, reviewPersons, PEOPLE_FIELDS } from "../lib/people.mjs";
import { sendSms, hasGroupThread, findLoanChat, postToChat, postsSince, getPost } from "../lib/ringcentral.mjs";

export const config = { schedule: "7 * * * *" };

const SITE = "https://www.ethanbrooks.mortgage";
const MAX_NEW_PER_RUN = 10;
const MAX_SENDS_PER_RUN = 6; // keeps each run short
const TAG = "📋";
const OLD_TAG = "[Survey]"; // posts from before 12/15/2026

export const REASONS = Object.fromEntries(REASON_VALUES.map((v, i) => [i + 1, v]));

const today = () => new Date().toISOString().slice(0, 10);

function centralHour() {
  return Number(new Intl.DateTimeFormat("en-US", { hour: "numeric", hour12: false, timeZone: "America/Chicago" }).format(new Date()));
}
function centralWhen(d) {
  return new Intl.DateTimeFormat("en-US", { weekday: "short", hour: "numeric", minute: "2-digit", timeZone: "America/Chicago" }).format(d);
}
// 10:00 AM Central on the day after `ymd` (YYYY-MM-DD), as a Date. Handles CST/CDT.
export function dayAfterClosing(ymd) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(ymd || "")) return null;
  const d = new Date(`${ymd}T16:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  const off = new Intl.DateTimeFormat("en-US", { timeZone: "America/Chicago", timeZoneName: "shortOffset" })
    .formatToParts(d).find((x) => x.type === "timeZoneName").value; // "GMT-6" / "GMT-5"
  const h = 10 - Number(off.replace("GMT", "") || -6); // 10am local in UTC hours
  d.setUTCHours(h, 0, 0, 0);
  return d;
}
// First text goes out the day after closing (per Ethan), never sooner than the hold.
function firstSendAt(loan, holdMs, from = Date.now()) {
  const after = dayAfterClosing(loan.MtgPlanner_CRM__Closing_Date__c);
  return new Date(Math.max(from + holdMs, after ? after.getTime() : 0));
}

function cadence() {
  const d = String(process.env.SURVEY_CADENCE_DAYS || "0,2,5").split(",").map(Number).filter((n) => n >= 0);
  return d.length === 3 ? d : [0, 2, 5];
}

// ---------- Copy (needs Fairway review) ----------
export function smsText(touch, names, link, kind = "") {
  const hi = names.length ? `Hi ${joinNames(names)}, ` : "Hi, ";
  const you = names.length >= 2 ? "one of you" : "you";
  if (touch === 1 && kind === "PC") return `${hi}it's Ethan Brooks with Refined Mortgage Group! Hope all is well at home. Would ${you} take 60 seconds to tell us how we did on your loan? We'd love to hear from you! ${link}`;
  if (touch === 1) return `${hi}it's Ethan Brooks with Refined Mortgage Group. You're clear to close! Would ${you} take 60 seconds to tell us how we did? ${link}`;
  if (touch === 2) return `${hi}quick reminder from Ethan Brooks: your feedback on your loan experience takes about a minute and really helps our team. ${link}`;
  return `${hi}last note from me on this. If you have a minute, I'd love to hear how we did: ${link} Thank you for trusting us with your home loan!`;
}

// One short line (Ethan, 12/15/2026: team found the long post noisy). The send
// time still follows the closing date; it just isn't spelled out in chat.
function holdPost(chatId, sendAt) {
  return `${TAG} ![:Team](${chatId}) Client survey goes out after closing. OK to send? Reply YES, or NO + why.`;
}

// Latest command in the replies wins. null | {type:"send"} | {type:"optout", code, note}
// Answers: YES / SEND -> send. NO + why (or the older OPT OUT 1-5 [note]) -> opt out,
// with the reason picked from the "why". Casual "no worries / no problem" chatter is ignored.
const CASUAL_NO = /^no\s*(worries|worry|problem|prob|probs|rush|need|biggie|clue|idea|way|luck|word|news|change|changes|update|updates|issue|issues|response|reply|answer|one|more|longer|thanks|thank)\b/i;
function reasonCode(note) {
  if (/do not contact|dnc|asked not|don'?t contact|no contact|not be contacted/i.test(note)) return 1;
  if (/complain|dispute|upset|unhappy|angry|mad\b/i.test(note)) return 2;
  if (/hostile|abusive|threat|rude/i.test(note)) return 3;
  if (/compliance|legal|attorney|lawyer|lawsuit/i.test(note)) return 4;
  return 5;
}
export function parseCommand(posts, holdPostId) {
  let cmd = null;
  for (const p of posts) {
    if (p.id === holdPostId) continue;
    let text = String(p.text || "").replace(/\*|_/g, "").trim();
    if (!text || text.startsWith(TAG) || text.startsWith(OLD_TAG)) continue;
    text = text.replace(/^(!\[:[^\]]*\]\([^)]*\)[\s,]*)+/, "").trim(); // drop leading @mentions
    const m = text.match(/\bopt[\s-]?out\b[\s:\-\u2013\u2014#]*([1-5])?[\s:\-\u2013\u2014.)]*([\s\S]*)$/i);
    const no = !m && !CASUAL_NO.test(text) && text.match(/^(?:no|nope|skip|don'?t send|do not send)\b[\s,:.!\-\u2013\u2014]*([\s\S]*)$/i);
    if (m) {
      const note = (m[2] || "").trim();
      cmd = { type: "optout", code: m[1] ? Number(m[1]) : reasonCode(note), note: note.slice(0, 1000) };
    } else if (no) {
      const note = (no[1] || "").replace(/^(because|bc|b\/c|since)\s+/i, "").trim();
      cmd = { type: "optout", code: reasonCode(note), note: (note || "no reason given").slice(0, 1000) };
    } else if (/^(yes|yep|yeah|send|ok|okay|go ahead)\b/i.test(text)) {
      cmd = { type: "send" };
    }
  }
  return cmd;
}

// ---------- Actions ----------
async function task(loan, subject, description, priority = "Normal", status = "Not Started") {
  await createTask({ WhatId: loan.Id, OwnerId: loan.OwnerId, Priority: priority, Status: status, Subject: subject, Description: description, ActivityDate: today() });
}
// Ethan (12/15/2026): no follow-up posts in the loan thread after the one check-in.
// Outcomes are still logged as Jungo Tasks / Survey fields.
const chatNote = () => null;

async function recordOptOut(loan, cmd) {
  const reason = REASONS[cmd.code];
  const note = cmd.code === 5 ? cmd.note || "(no note given)" : cmd.note || null;
  await updateLoan(loan.Id, {
    [F.reason]: reason,
    [F.comment]: note ? note.slice(0, 255) : null,
    Survey_Review_Status__c: "Survey complete; review not applicable",
  });
  await task(loan, `Survey opted out: ${reason}`, `${note ? `Note: ${note}\n` : ""}Recorded from the RingCentral loan chat.`, "Normal", "Completed");
  await chatNote(loan, `Got it. Survey **opted out**: ${reason}${note ? ` (“${note}”)` : ""}. Saved to the loan in Jungo.${loan._st.touches ? " No more texts will go out." : ""}`);
}

// Names for matching Google reviews (legal and preferred first names).
const people = (loan) => reviewPersons(loan);

// Who gets texted and how. All naming and number-matching rules live in
// lib/people.mjs (preferred name, one text per number, verified owner).
// Returns { sends: [{ to: string[], names: string[], contactIds }], blocked: string[], none }
async function recipients(loan) {
  const solo = planTexts(loan);
  if (solo.sends.length === 2 && !solo.blocked.length) {
    const nums = solo.sends.flatMap((s) => s.to);
    if (await hasGroupThread(nums)) return planTexts(loan, { group: true });
  }
  return solo;
}

// Sends one message to everyone on the loan. Each text is re-checked right
// before it leaves: the greeted names must belong to Contacts who own the
// destination number, and no number is texted twice. Anything that fails is
// held, never sent with a guess.
async function deliver(loan, textFor) {
  const plan = await recipients(loan);
  const sent = [], failed = [], held = [...plan.blocked];
  let ok = 0;
  for (const g of plan.sends) {
    if (!safeToSend(g, loan, sent)) { held.push(...g.to); continue; }
    sent.push(...g.to.map(last10)); // counted even if the send errors: never retry a number in the same run
    try { await sendSms(g.to.length === 1 ? g.to[0] : g.to, textFor(g.names)); ok++; }
    catch { failed.push(g.to.length > 1 ? "group text" : g.to[0].slice(-4)); }
  }
  return { plan, ok, failed, held, group: plan.sends.length === 1 && plan.sends[0].to.length > 1 };
}

// A number was held because no linked Contact owns it. Jungo Task + a text to
// Ethan's cell (he doesn't work from Jungo tasks). Last 4 digits only.
async function flagHeld(loan, held, what) {
  if (!held.length) return;
  const name = String(loan.Name || "").split(" - ")[0] || `loan ${loan.MtgPlanner_CRM__Loan_1st_TD__c || "?"}`;
  const tails = held.map((n) => n.slice(-4)).join(", ");
  await task(loan, `${what} held: cell not on a linked contact`,
    `No text went to the cell ending ${tails}: no Borrower/Co-Borrower Contact linked to this loan has that number, so the greeting name couldn't be verified. Link the right Contact to the loan (or add the mobile to it) and the next text will go out normally.`, "High");
  if (process.env.ALERT_SMS_TO) {
    await sendSms(process.env.ALERT_SMS_TO, `${what} held for ${name}: cell ending ${tails} isn't on a linked contact in Jungo, so nothing was sent there. Fix the contact link and the next text goes out.`).catch(() => {});
  }
}

async function sendTouch(loan, touch) {
  const st = loan._st;
  // Rule: a DPA 2nd is the same loan as its 1st. Never text from both records.
  if (touch === 1 && (await isDpaSecond(loan))) {
    await updateLoan(loan.Id, { [F.state]: "DPA2|X" });
    return "skipped";
  }
  if (planTexts(loan).none) {
    await updateLoan(loan.Id, { [F.state]: fmtState({ ...st, touches: "X" }), Survey_Review_Status__c: "Survey incomplete" });
    await task(loan, "Survey not sent: no valid borrower cell",
      "No valid Borrower or Co-Borrower Cell (LOS). Fix the number in Encompass, then clear the Survey Tracking field on this loan to restart.");
    await chatNote(loan, "Survey **not sent**: no valid borrower cell in Encompass.");
    return "skipped";
  }
  // Claim the touch BEFORE sending (atomic vs. overlapping runs) so nothing double-texts.
  if (!(await claimLoan(loan.Id, loan[F.state], { [F.state]: fmtState({ ...st, touches: touch }), Survey_Review_Status__c: "Survey incomplete" }))) return "claimed";
  const link = `${SITE}/feedback/?t=${st.token}`;
  const { plan, ok, failed, held, group } = await deliver(loan, (names) => smsText(touch, names, link, st.kind));
  await flagHeld(loan, held, `Survey text ${touch} of 3`);
  if (failed.length) {
    await task(loan, `Survey text ${touch} of 3 failed`,
      `RingCentral rejected ${failed.length} send(s) (${failed.join(", ")}; last 4 digits shown). The borrower may have replied STOP, or the number can't take texts. The cadence continues on schedule for anyone else.`);
  }
  const how = group ? "group text to both borrowers" : plan.sends.length === 2 ? "individual texts to both borrowers" : "text to the borrower";
  if (ok) await chatNote(loan, `Survey text **${touch} of 3** sent (${how}).`);
  return ok ? "sent" : "failed";
}

// ---------- Google review check + one reminder (8+ scores only, per Ethan) ----------
// Reads the latest 50 Google reviews from the public Featurable widget feed
// (refreshes about every 48h on the free plan). Env: FEATURABLE_WIDGET_ID,
// SURVEY_GOOGLE_REMINDER_DAYS (default 3).
const norm = (x) => String(x || "").toLowerCase().normalize("NFD").replace(/[^a-z ]/g, " ").trim().split(/\s+/).filter(Boolean);
// Common short forms, so "Deb Szablewski" matches Deborah.
const NICK = { deb: "deborah", debbie: "deborah", liz: "elizabeth", beth: "elizabeth", betsy: "elizabeth", mike: "michael", matt: "matthew",
  chris: "christopher", sam: "samuel", alex: "alexander", ken: "kenneth", kenny: "kenneth", steph: "stephanie", jess: "jessica",
  pat: "patrick", phil: "philip", dan: "daniel", dave: "david", jim: "james", bob: "robert", rob: "robert", bill: "william", will: "william",
  tom: "thomas", tony: "anthony", nick: "nicholas", jen: "jennifer", jenny: "jennifer", kate: "katherine", katie: "katherine", ash: "ashley", zack: "zachary" };
const canon = (n) => NICK[n] || n;
export function matchReview(reviews, persons, sinceMs, surveyComment = "") {
  let near = null;
  // Their own survey comment pasted into Google is a sure match, whatever the display name.
  const sc = norm(surveyComment).join(" ").slice(0, 40);
  for (const r of reviews) {
    if (Date.parse(r.createTime) < sinceMs) continue;
    if (sc.length >= 25 && norm(r.comment || r.text || "").join(" ").includes(sc)) return { type: "match", name: (r.reviewer && r.reviewer.displayName) || "their comment" };
  }
  for (const r of reviews) {
    if (Date.parse(r.createTime) < sinceMs) continue;
    const a = norm(r.reviewer && r.reviewer.displayName);
    if (!a.length) continue;
    const af = canon(a[0]), al = a[a.length - 1];
    for (const p of persons) {
      const pf = canon(norm(p.first)[0]), plast = norm(p.last), pl = plast[plast.length - 1];
      if (!pf) continue;
      if (af === pf && pl && (al === pl || plast.includes(al))) return { type: "match", name: r.reviewer.displayName };
      if ((af === pf && (a.length === 1 || (pl && al[0] === pl[0]))) || (pl && al === pl && af[0] === pf[0])) near = near || { type: "near", name: r.reviewer.displayName };
    }
  }
  return near;
}

export function googleReminderText(names, link) {
  const hi = names.length ? `Hi ${joinNames(names)}, ` : "Hi, ";
  return `${hi}thanks again for the kind words! If you have a minute, a Google review helps other Wisconsin families find us: ${link}`;
}

async function fetchGoogleReviews() {
  const id = process.env.FEATURABLE_WIDGET_ID || "ea2be386-8232-423c-a0fa-7d581d435d77";
  const res = await fetch(`https://api.featurable.com/v1/widgets/${id}`);
  if (!res.ok) throw new Error(`Featurable ${res.status}`);
  const j = await res.json();
  if (!j.success || !Array.isArray(j.reviews)) throw new Error("Featurable bad payload");
  return j.reviews;
}

async function googleStage(stats) {
  const loans = await query(`SELECT ${FIELDS}, ${F.score}, ${F.comment} FROM ${LOAN}
    WHERE ${F.score} IN ('8','9','10') AND ${F.reason} = null ${TEST_FILTER}
      AND Survey_Review_Status__c = 'Survey complete; review not yet added'
      AND ${F.state} != null AND (NOT ${F.state} LIKE '%|P') AND (NOT ${F.state} LIKE '%|N')
    ORDER BY LastModifiedDate ASC LIMIT 50`);
  const pending = loans.map((l) => ({ l, st: parseState(l[F.state]) })).filter((x) => x.st && x.st.submittedAt);
  if (!pending.length) return;
  const reviews = await fetchGoogleReviews();
  const days = Number(process.env.SURVEY_GOOGLE_REMINDER_DAYS);
  const waitMs = (Number.isFinite(days) && days >= 0 && String(process.env.SURVEY_GOOGLE_REMINDER_DAYS ?? "").trim() !== "" ? days : 3) * 864e5;
  for (const { l: loan, st } of pending) {
    try {
      loan._st = st;
      const persons = people(loan);
      const m = matchReview(reviews, persons, st.submittedAt - 2 * 864e5, loan[F.comment]);
      if (m && m.type === "match") {
        if (!(await claimLoan(loan.Id, loan[F.state], { [F.state]: fmtState({ ...st, google: "P" }), Survey_Review_Status__c: "Survey complete; review added to Google" }))) continue;
        await chatNote(loan, `Google review **posted** (${m.name}). Thank you!`);
        stats.googleFound++;
        continue;
      }
      if (m && m.type === "near") {
        if (!(await claimLoan(loan.Id, loan[F.state], { [F.state]: fmtState({ ...st, google: "N" }) }))) continue; // one task, even with overlapping runs
        await task(loan, "Google review: possible match, please confirm",
          `A new Google review from "${m.name}" may be from this client. If it is, set Survey/Review Status to "Survey complete; review added to Google". If not, clear the last "|N" from Survey Tracking to allow the Google reminder.`);
        stats.googleNear++;
        continue;
      }
      if (st.google === "R" || Date.now() < st.submittedAt + waitMs) continue;
      if (Date.now() > st.submittedAt + 30 * 864e5) continue; // too old to remind
      if (!(await claimLoan(loan.Id, loan[F.state], { [F.state]: fmtState({ ...st, google: "R" }) }))) continue; // claim first: never double-text
      const link = `${SITE}/feedback/?t=${st.token}`;
      const { ok, held } = await deliver(loan, (names) => googleReminderText(names, link));
      await flagHeld(loan, held, "Google review reminder");
      if (ok) { await chatNote(loan, "Google review **reminder** sent (not posted yet after 3 days)."); stats.googleReminders++; }
    } catch { stats.errors++; }
  }
}

// ---------- DPA 2nd mortgages (per Ethan) ----------
// A down-payment-assistance 2nd ("SECOND ..." program) on the same borrower and
// property as a 1st mortgage is one client and one loan: survey the 1st only.
const esc = (x) => String(x || "").replace(/\\/g, "\\\\").replace(/'/g, "\\'");
export async function isDpaSecond(loan) {
  if (!/^\s*SECOND\b/i.test(loan.MtgPlanner_CRM__Loan_Program_1st_TD__c || "")) return false;
  if (!loan.MtgPlanner_CRM__Borrower_Name__c) return false;
  const sib = await query(`SELECT Id FROM ${LOAN}
    WHERE Id != '${loan.Id}' AND MtgPlanner_CRM__Borrower_Name__c = '${esc(loan.MtgPlanner_CRM__Borrower_Name__c)}'
      AND MtgPlanner_CRM__Property_Address__c = '${esc(loan.MtgPlanner_CRM__Property_Address__c)}'
      AND (NOT MtgPlanner_CRM__Loan_Program_1st_TD__c LIKE 'SECOND%') LIMIT 1`);
  return sib.length > 0;
}

// ---------- Sweep ----------
const FIELDS = `Id, OwnerId, Name, MtgPlanner_CRM__Closing_Date__c, MtgPlanner_CRM__Loan_1st_TD__c, ${F.state},
  MtgPlanner_CRM__Loan_Program_1st_TD__c, MtgPlanner_CRM__Borrower_Name__c, MtgPlanner_CRM__Property_Address__c,
  ${PEOPLE_FIELDS}`;
const REASON_LIST = REASON_VALUES.map((v) => `'${v}'`).join(",");
// SURVEY_TEST_LOAN_IDS (optional, comma-separated Loan record Ids): when set,
// the sweep touches ONLY those loans. Used for safe testing; remove to go live.
const TEST_IDS = String(process.env.SURVEY_TEST_LOAN_IDS || "").split(",").map((x) => x.trim()).filter((x) => /^[a-zA-Z0-9]{15,18}$/.test(x));
const TEST_FILTER = TEST_IDS.length ? `AND Id IN (${TEST_IDS.map((x) => `'${x}'`).join(",")})` : "";
const ELIGIBLE = `(${F.reason} = null OR ${F.reason} NOT IN (${REASON_LIST})) ${TEST_FILTER}
  AND ${F.score} = null
  AND Borrower_added_to_GatherUp__c = false
  AND MtgPlanner_CRM__Status__c NOT IN ('Cancelled','Suspended')`;

export default async () => {
  if (process.env.SURVEY_ENABLED !== "true") return new Response("disabled");
  const h = centralHour();
  if (h < 9 || h >= 19) return new Response("outside hours");
  const start = process.env.SURVEY_START_DATE;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(start || "")) return new Response("SURVEY_START_DATE not set", { status: 500 });
  const holdRaw = Number(process.env.SURVEY_HOLD_HOURS);
  const holdMs = (Number.isFinite(holdRaw) && holdRaw >= 0 && String(process.env.SURVEY_HOLD_HOURS ?? "").trim() !== "" ? holdRaw : 24) * 3600e3;
  const days = cadence();
  const stats = { checkIns: 0, optedOut: 0, touches: 0, skipped: 0, googleFound: 0, googleNear: 0, googleReminders: 0, dpaSkipped: 0, errors: 0 };

  // 1-2. New Clear to Close -> @team check-in, start the 24-hour hold.
  const fresh = await query(`SELECT ${FIELDS} FROM ${LOAN}
    WHERE ${ELIGIBLE} AND ${F.state} = null
      AND (Clear_to_Close_Date__c >= ${start}
           OR (MtgPlanner_CRM__Status__c = 'Clear to Close' AND LastModifiedDate >= ${start}T00:00:00Z))
      AND (Clear_to_Close_Date__c = null OR Clear_to_Close_Date__c = LAST_N_DAYS:14)
    LIMIT ${MAX_NEW_PER_RUN}`);
  for (const loan of fresh) {
    try {
      if (await isDpaSecond(loan)) {
        await updateLoan(loan.Id, { [F.state]: "DPA2|X" }); // same client as the 1st mortgage: survey once, on the 1st
        stats.dpaSkipped++;
        continue;
      }
      const sendAt = firstSendAt(loan, holdMs);
      const chatId = await findLoanChat(loan.MtgPlanner_CRM__Loan_1st_TD__c);
      let postId = null;
      if (chatId) postId = (await postToChat(chatId, holdPost(chatId, sendAt)))?.id || null;
      else await task(loan, `Survey goes out ${centralWhen(sendAt)} CT`,
        `No RingCentral chat was found for this loan number, so the team wasn't asked in chat. To stop the survey texts, set Survey Opt-Out Reason on this loan before ${centralWhen(sendAt)} CT.`);
      const token = crypto.randomBytes(16).toString("hex");
      await updateLoan(loan.Id, { [F.state]: fmtState({ token, chatId, postId, sendAfter: sendAt.getTime(), touches: 0 }) });
      stats.checkIns++;
      // Heads-up to Ethan's cell: chat posts appear as him, so RingCentral never notifies him of them.
      if (process.env.ALERT_SMS_TO) {
        const name = String(loan.Name || "").split(" - ")[0] || `loan ${loan.MtgPlanner_CRM__Loan_1st_TD__c}`;
        await sendSms(process.env.ALERT_SMS_TO, `Survey check-in: ${name}. Texts go out ${centralWhen(sendAt)} CT. To stop, reply NO + why ${chatId ? "in the loan chat" : "in Jungo (Survey Opt-Out Reason); no loan chat found"}.`).catch(() => {});
      }
    } catch { stats.errors++; }
  }

  // 2-3. Held or mid-cadence -> honor chat replies; send the next touch when due.
  const active = await query(`SELECT ${FIELDS} FROM ${LOAN}
    WHERE ${ELIGIBLE} AND ${F.state} != null
      AND (NOT ${F.state} LIKE '%|3') AND (NOT ${F.state} LIKE '%|X')
    ORDER BY LastModifiedDate ASC LIMIT 50`);
  for (const loan of active) {
    try {
      const st = parseState(loan[F.state]);
      if (!st || st.touches === "X" || st.touches >= 3) continue;
      loan._st = st;
      if (st.chatId && st.postId) {
        let since = new Date(st.sendAfter - holdMs - 60e3).toISOString();
        try { const hp = await getPost(st.chatId, st.postId); if (hp && hp.creationTime) since = new Date(Date.parse(hp.creationTime) - 60e3).toISOString(); } catch {}
        const cmd = parseCommand(await postsSince(st.chatId, since), st.postId);
        if (cmd && cmd.type === "optout") { await recordOptOut(loan, cmd); stats.optedOut++; continue; }
      }
      // Before the first text: follow the closing date if it moved later.
      if (st.touches === 0 && st.kind !== "PC") {
        const after = dayAfterClosing(loan.MtgPlanner_CRM__Closing_Date__c);
        if (after && after.getTime() > st.sendAfter) {
          await updateLoan(loan.Id, { [F.state]: fmtState({ ...st, sendAfter: after.getTime() }) });
          st.sendAfter = after.getTime();
          loan[F.state] = fmtState(st);
          await chatNote(loan, `Closing moved, so the survey text now goes out after **${centralWhen(after)} CT**.`);
        }
      }
      const dueAt = st.sendAfter + days[st.touches] * 864e5;
      if (Date.now() < dueAt) continue;
      if (stats.touches + stats.skipped >= MAX_SENDS_PER_RUN) continue; // rest go next hour
      const r = await sendTouch(loan, st.touches + 1);
      if (r !== "claimed") stats[r === "sent" ? "touches" : "skipped"]++;
    } catch { stats.errors++; }
  }

  try { await googleStage(stats); } catch { stats.errors++; }

  return new Response(JSON.stringify(stats));
};
