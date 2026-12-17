// Who is on a loan, what each person goes by, and which phone is whose.
//
// Rules (Ethan, 12/17/2026):
//  1. Every client message greets the person by the name they go by:
//     Contact.Preferred_Name__c, falling back to FirstName only when blank.
//  2. A greeting is built from the Contact(s) whose own phone matches the
//     destination number. Never from "borrower slot 1 / slot 2" on the loan:
//     the co-borrower lookups can point at the wrong Contact.
//  3. One text per phone number. Borrowers who share a number get ONE text
//     that greets all of them ("Hi A & B, ...").
//  4. If no linked Contact owns the destination number, nothing is sent
//     there; the caller logs it and flags Ethan.
// Pure functions only (no network), so they can be unit tested.

export const BORROWER_REL = "MtgPlanner_CRM__Borrower_Name__r";
export const CO_RELS = ["Jungo_LOS_S__Coborrower__r", "Co_Borrower__r"];
const CONTACT_FIELDS = ["Id", "Name", "FirstName", "LastName", "Preferred_Name__c", "MobilePhone", "Phone", "HomePhone", "OtherPhone"];

// SOQL field list for everything in this file. Add to a Loan SELECT.
export const PEOPLE_FIELDS = [
  "Borrower_Cell_LOS__c", "Co_Borrower_Cell_LOS__c",
  ...[BORROWER_REL, ...CO_RELS].flatMap((r) => CONTACT_FIELDS.map((f) => `${r}.${f}`)),
].join(", ");

// Last 10 digits, or null if there aren't 10.
export function last10(raw) {
  const d = String(raw || "").replace(/\D/g, "");
  return d.length >= 10 ? d.slice(-10) : null;
}
const e164 = (ten) => `+1${ten}`;

// "MATT" / "matt" -> "Matt"; mixed case ("McKenna", "DeShawn") is left alone.
function tidy(s) {
  const t = String(s || "").replace(/["“”()]/g, "").replace(/\s+/g, " ").trim();
  if (!t) return "";
  if (t !== t.toUpperCase() && t !== t.toLowerCase()) return t;
  return t.toLowerCase().replace(/(^|[\s-])([a-z])/g, (m, a, b) => a + b.toUpperCase());
}

// Titles (Ethan, 12/17/2026): pastors and doctors are greeted as
// "Pastor Chris Johnson" / "Dr. Amy Smith": title + preferred first + last.
// In Jungo the Preferred Name should hold that full form. This also repairs
// short entries ("Pastor", "Pastor Mark", "Pastor/Jim") and a Dr./Pastor Salutation.
const TITLES = { pastor: "Pastor", dr: "Dr.", doctor: "Dr." };
const titleOf = (w) => TITLES[String(w || "").toLowerCase().replace(/\.$/, "")] || "";
const firstWord = (s) => tidy(String(s || "").trim().split(/\s+/)[0]);

// The name a Contact goes by: preferred name first, else legal first name.
export function greetName(contact) {
  if (!contact) return "";
  const pref = tidy(contact.Preferred_Name__c), legal = firstWord(contact.FirstName), last = tidy(contact.LastName);
  const words = pref.split(/[\s/]+/).filter(Boolean);
  const title = titleOf(words[0]) || titleOf(contact.Salutation);
  if (!title) return pref || legal;
  const rest = titleOf(words[0]) ? words.slice(1) : words;
  if (rest.length >= 2) return [title, ...rest].join(" ");            // already "Title First Last"
  // One word after the title: a first name, unless it is (a spelling of) the last name.
  const isLast = rest[0] && last && rest[0].slice(0, 3).toLowerCase() === last.slice(0, 3).toLowerCase();
  const first = rest[0] && !isLast ? rest[0] : legal;
  return [title, first, last].filter(Boolean).join(" ");
}

// First name only, no title (for matching Google reviewer names).
function plainPreferred(contact) {
  const words = tidy(contact.Preferred_Name__c).split(/[\s/]+/).filter(Boolean);
  return titleOf(words[0]) ? words[1] || "" : words[0] || "";
}

// Distinct Contacts linked to the loan, borrower first. The two co-borrower
// lookups often disagree (one may even repeat the borrower); de-duped by Id.
export function loanContacts(loan) {
  const out = [];
  for (const rel of [BORROWER_REL, ...CO_RELS]) {
    const c = loan && loan[rel];
    if (!c || !c.Id) continue;
    if (!out.some((x) => x.Id === c.Id)) out.push(c);
  }
  return out;
}

// Contacts that own this number. A mobile match wins; other phone fields are
// only used when nobody has the number as their mobile.
function ownersOf(ten, contacts) {
  const named = contacts.filter((c) => greetName(c));
  const mobile = named.filter((c) => last10(c.MobilePhone) === ten);
  if (mobile.length) return mobile;
  return named.filter((c) => [c.Phone, c.HomePhone, c.OtherPhone].some((p) => last10(p) === ten));
}

// Plan the texts for a loan.
// Returns { sends: [{ to: "+1..."[], names: string[], contactIds: string[] }],
//           blocked: ["+1..."]   numbers no linked Contact owns (not texted),
//           none: boolean }      true when the loan has no usable cell at all
// `group` = true merges two verified numbers into one group text.
export function planTexts(loan, { group = false } = {}) {
  const contacts = loanContacts(loan);
  const dests = [...new Set([last10(loan.Borrower_Cell_LOS__c), last10(loan.Co_Borrower_Cell_LOS__c)].filter(Boolean))];
  const sends = [], blocked = [];
  for (const ten of dests) {
    const owners = ownersOf(ten, contacts);
    if (!owners.length) { blocked.push(e164(ten)); continue; }
    sends.push({ to: [e164(ten)], names: owners.map(greetName), contactIds: owners.map((c) => c.Id) });
  }
  if (group && sends.length === 2 && !blocked.length) {
    const ids = [], names = [];
    for (const c of contacts) { // borrower first
      if (!sends.some((s) => s.contactIds.includes(c.Id)) || ids.includes(c.Id)) continue;
      ids.push(c.Id); names.push(greetName(c));
    }
    return { sends: [{ to: sends.flatMap((s) => s.to), names, contactIds: ids }], blocked, none: false };
  }
  return { sends, blocked, none: dests.length === 0 };
}

// Last check before a text leaves: every greeted name must belong to a linked
// Contact whose own phone is one of the destination numbers, and no number
// may appear twice across the batch. Returns true only when safe to send.
export function safeToSend(send, loan, alreadySent = []) {
  if (!send || !send.to || !send.to.length || !send.names || !send.names.length) return false;
  const tens = send.to.map(last10);
  if (tens.some((t) => !t) || new Set(tens).size !== tens.length) return false;
  if (tens.some((t) => alreadySent.includes(t))) return false;
  const contacts = loanContacts(loan);
  if (send.names.length !== send.contactIds.length) return false;
  return send.contactIds.every((id, i) => {
    const c = contacts.find((x) => x.Id === id);
    if (!c || greetName(c) !== send.names[i]) return false;
    return [c.MobilePhone, c.Phone, c.HomePhone, c.OtherPhone].some((p) => tens.includes(last10(p)));
  });
}

// "Matt" / "Matt & Sami" / "A, B & C"
export function joinNames(names) {
  const n = (names || []).filter(Boolean);
  if (n.length <= 1) return n[0] || "";
  return `${n.slice(0, -1).join(", ")} & ${n[n.length - 1]}`;
}

// Everyone a survey link might be opened by, as they like to be called.
export function greetingForLoan(loan) {
  const seen = [], names = [];
  for (const s of planTexts(loan).sends) s.contactIds.forEach((id, i) => { if (!seen.includes(id)) { seen.push(id); names.push(s.names[i]); } });
  return joinNames(names);
}

// Full names for internal notes ("Pat Doe & Sam Doe").
export function whoOnLoan(loan) {
  return loanContacts(loan).map((c) => c.Name || [c.FirstName, c.LastName].filter(Boolean).join(" ")).filter(Boolean).join(" & ");
}

// Legal AND preferred first names with last name, for matching Google reviews.
export function reviewPersons(loan) {
  const out = [];
  for (const c of loanContacts(loan)) {
    const last = String(c.LastName || "");
    const legal = tidy(String(c.FirstName || "").trim().split(/\s+/)[0]);
    const pref = plainPreferred(c);
    if (legal) out.push({ first: legal, last });
    if (pref && pref.toLowerCase() !== legal.toLowerCase()) out.push({ first: pref, last });
  }
  return out;
}
