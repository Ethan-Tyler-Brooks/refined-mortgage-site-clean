// Run: node --test netlify/tests/
// Fictional people and 555 numbers only. Never put client data in this repo.
import test from "node:test";
import assert from "node:assert/strict";
import { planTexts, safeToSend, greetName, joinNames, greetingForLoan, whoOnLoan, reviewPersons } from "../lib/people.mjs";
import { smsText, googleReminderText } from "../functions/survey-sweep.mjs";

const A = "414-555-0101", B = "(262) 555-0102";
const pat = { Id: "c1", Name: "Patricia Doe", FirstName: "Patricia", LastName: "Doe", Preferred_Name__c: "Pat", MobilePhone: A };
const sam = { Id: "c2", Name: "Samantha Doe", FirstName: "Samantha", LastName: "Doe", Preferred_Name__c: "Sami", MobilePhone: B };
const loan = (o) => ({ Borrower_Cell_LOS__c: A, Co_Borrower_Cell_LOS__c: B, MtgPlanner_CRM__Borrower_Name__r: pat, Co_Borrower__r: sam, ...o });
const greet = (l, opt) => planTexts(l, opt).sends.map((s) => [s.to.join("+"), smsText(1, s.names, "L").split(",")[0]]);

test("different numbers: each person gets their own preferred name", () => {
  assert.deepEqual(greet(loan()), [["+14145550101", "Hi Pat"], ["+12625550102", "Hi Sami"]]);
});

test("12/17 bug: one co-borrower lookup repeats the borrower, the other holds the real co-borrower", () => {
  const l = loan({ Jungo_LOS_S__Coborrower__r: pat });
  assert.deepEqual(greet(l), [["+14145550101", "Hi Pat"], ["+12625550102", "Hi Sami"]]);
  assert.equal(greetingForLoan(l), "Pat & Sami");
  assert.equal(whoOnLoan(l), "Patricia Doe & Samantha Doe");
});

test("shared number: exactly one text greeting both", () => {
  const l = loan({ Co_Borrower_Cell_LOS__c: "1 (414) 555-0101", Co_Borrower__r: { ...sam, MobilePhone: "+14145550101" } });
  const p = planTexts(l);
  assert.equal(p.sends.length, 1);
  assert.deepEqual(p.sends[0].to, ["+14145550101"]);
  assert.ok(smsText(1, p.sends[0].names, "L").startsWith("Hi Pat & Sami, "));
  assert.ok(smsText(1, p.sends[0].names, "L").includes("one of you"));
  assert.ok(googleReminderText(p.sends[0].names, "L").startsWith("Hi Pat & Sami, "));
});

test("shared number, co-borrower cell blank on the loan: still one text greeting both", () => {
  const l = loan({ Co_Borrower_Cell_LOS__c: null, Co_Borrower__r: { ...sam, MobilePhone: A } });
  assert.deepEqual(greet(l), [["+14145550101", "Hi Pat & Sami"]]);
});

test("preferred name blank: FirstName (first word) is used", () => {
  const l = loan({ MtgPlanner_CRM__Borrower_Name__r: { ...pat, Preferred_Name__c: null, FirstName: "MARY ANN" }, Co_Borrower__r: { ...sam, Preferred_Name__c: "  " } });
  assert.deepEqual(greet(l), [["+14145550101", "Hi Mary"], ["+12625550102", "Hi Samantha"]]);
  assert.equal(greetName({ FirstName: "McKenna" }), "McKenna");
});

test("single borrower: one text, preferred name", () => {
  const l = { Borrower_Cell_LOS__c: A, MtgPlanner_CRM__Borrower_Name__r: pat };
  assert.deepEqual(greet(l), [["+14145550101", "Hi Pat"]]);
  assert.ok(!smsText(1, ["Pat"], "L").includes("one of you"));
});

test("number no linked contact owns: not texted, reported as blocked", () => {
  const l = loan({ Co_Borrower__r: null, Jungo_LOS_S__Coborrower__r: pat }); // co cell on loan, but only the borrower is linked
  const p = planTexts(l);
  assert.deepEqual(p.sends.map((s) => s.to[0]), ["+14145550101"]);
  assert.deepEqual(p.blocked, ["+12625550102"]);
});

test("stale co-borrower contact with a different number is never greeted", () => {
  const ex = { Id: "c9", FirstName: "Alex", LastName: "Roe", MobilePhone: "608-555-0199" };
  const l = loan({ Co_Borrower_Cell_LOS__c: null, Co_Borrower__r: ex });
  assert.deepEqual(greet(l), [["+14145550101", "Hi Pat"]]);
});

test("mobile match beats other phone fields", () => {
  const l = loan({ MtgPlanner_CRM__Borrower_Name__r: { ...pat, HomePhone: B } });
  assert.deepEqual(greet(l), [["+14145550101", "Hi Pat"], ["+12625550102", "Hi Sami"]]);
});

test("group thread: one group text, both names, borrower first", () => {
  const p = planTexts(loan(), { group: true });
  assert.equal(p.sends.length, 1);
  assert.deepEqual(p.sends[0].to, ["+14145550101", "+12625550102"]);
  assert.deepEqual(p.sends[0].names, ["Pat", "Sami"]);
  assert.ok(safeToSend(p.sends[0], loan()));
});

test("no cell at all", () => {
  assert.equal(planTexts({ MtgPlanner_CRM__Borrower_Name__r: pat }).none, true);
});

test("safety check refuses a wrong name, a wrong number, and a repeat number", () => {
  const l = loan(), [s1, s2] = planTexts(l).sends;
  assert.ok(safeToSend(s1, l) && safeToSend(s2, l, ["4145550101"]));
  assert.equal(safeToSend({ ...s2, names: ["Pat"] }, l), false);           // someone else's name
  assert.equal(safeToSend({ ...s2, names: ["Pat"], contactIds: ["c1"] }, l), false); // Pat doesn't own B
  assert.equal(safeToSend(s1, l, ["4145550101"]), false);                  // already texted this run
  assert.equal(safeToSend({ ...s1, names: [] , contactIds: [] }, l), false);
});

test("helpers", () => {
  assert.equal(joinNames(["A", "B", "C"]), "A, B & C");
  assert.deepEqual(reviewPersons(loan()).map((p) => p.first), ["Patricia", "Pat", "Samantha", "Sami"]);
});

test("titles: Pastor / Dr. get title + preferred first + last", () => {
  const c = (o) => ({ FirstName: "Christopher", LastName: "Doe", ...o });
  assert.equal(greetName(c({ Preferred_Name__c: "Pastor Chris Doe" })), "Pastor Chris Doe");
  assert.equal(greetName(c({ Preferred_Name__c: "Pastor" })), "Pastor Christopher Doe");
  assert.equal(greetName(c({ Preferred_Name__c: "Pastor Chris" })), "Pastor Chris Doe");
  assert.equal(greetName(c({ Preferred_Name__c: "Pastor/Chris" })), "Pastor Chris Doe");
  assert.equal(greetName(c({ Preferred_Name__c: "Pastor Do" , LastName: "Doe" })), "Pastor Do Doe");
  assert.equal(greetName(c({ Preferred_Name__c: "Pastor Doee" })), "Pastor Christopher Doe"); // misspelled last name
  assert.equal(greetName(c({ Salutation: "Dr.", FirstName: "Amy Lynn", Preferred_Name__c: null })), "Dr. Amy Doe");
  assert.equal(greetName(c({ Salutation: "dr", Preferred_Name__c: "Chris" })), "Dr. Chris Doe");
  assert.equal(greetName(c({ Salutation: "Mr.", Preferred_Name__c: "Chris" })), "Chris");
  assert.equal(greetName(c({ Preferred_Name__c: "Drew" })), "Drew");
  const l = loan({ MtgPlanner_CRM__Borrower_Name__r: { ...pat, Preferred_Name__c: "Pastor Pat Doe" } });
  assert.ok(smsText(1, planTexts(l).sends[0].names, "L").startsWith("Hi Pastor Pat Doe, "));
  assert.ok(safeToSend(planTexts(l).sends[0], l));
  assert.deepEqual(reviewPersons(l).map((p) => p.first).slice(0, 2), ["Patricia", "Pat"]);
});
