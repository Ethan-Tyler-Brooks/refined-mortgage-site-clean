// /api/survey
//   GET  ?t=TOKEN               -> { ok, firstName, completed, score?, comment? }
//   POST { t, score, comment }  -> writes score/comment to the Loan in Jungo
// Every response is also logged as a completed Task with the full comment.
// Low scores (0-8) create a High-priority Task for the loan owner and,
// if ALERT_SMS_TO is set, text an alert (no client details in the text).
import { query, updateLoan, createTask, LOAN, F, parseState, fmtState } from "../lib/salesforce.mjs";
import { sendSms } from "../lib/ringcentral.mjs";

export const config = { path: "/api/survey" };

const TOKEN_RE = /^[a-f0-9]{32}$/;
const today = () => new Date().toISOString().slice(0, 10);
const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });

async function findLoan(t) {
  if (!TOKEN_RE.test(t || "")) return null; // hex only, so safe inside LIKE
  const rows = await query(
    `SELECT Id, OwnerId, ${F.score}, ${F.comment}, ${F.state}, Borrower_First_Name__c, MtgPlanner_CRM__Borrower_First_Name__c
     FROM ${LOAN} WHERE ${F.state} LIKE '${t}|%' LIMIT 1`
  );
  return rows[0] || null;
}

export default async (req) => {
  try {
    if (req.method === "GET") {
      const loan = await findLoan(new URL(req.url).searchParams.get("t"));
      if (!loan) return json({ ok: false }, 404);
      const first = (loan.Borrower_First_Name__c || loan.MtgPlanner_CRM__Borrower_First_Name__c || "").trim().split(/\s+/)[0];
      const done = loan[F.score] != null;
      // Completed surveys reopen in "share" mode (used by the Google reminder text).
      return json({ ok: true, firstName: first || null, completed: done,
        score: done ? Number(loan[F.score]) : null, comment: done ? loan[F.comment] || "" : null });
    }

    if (req.method === "POST") {
      const body = await req.json().catch(() => ({}));
      if (body.website) return json({ ok: true }); // honeypot
      const score = Number(body.score);
      if (!Number.isInteger(score) || score < 0 || score > 10) return json({ ok: false, error: "score" }, 400);
      const comment = String(body.comment || "").trim().slice(0, 5000);

      const loan = await findLoan(body.t);
      if (!loan) return json({ ok: false }, 404);
      if (loan[F.score] != null) return json({ ok: false, error: "completed" }, 409);

      const st = parseState(loan[F.state]);
      await updateLoan(loan.Id, {
        ...(st ? { [F.state]: fmtState({ ...st, submittedAt: Date.now(), google: "" }) } : {}),
        [F.score]: String(score),
        [F.comment]: comment.length > 255 ? comment.slice(0, 252) + "..." : comment || null,
        Survey_Review_Status__c: "Survey complete; review not yet added",
      });
      const low = score <= 8;
      await createTask({
        WhatId: loan.Id, OwnerId: loan.OwnerId, ActivityDate: today(),
        Priority: low ? "High" : "Normal", Status: low ? "Not Started" : "Completed",
        Subject: low ? `Survey alert: ${score}/10, follow up` : `Survey response: ${score}/10`,
        Description: comment || "(no comment left)",
      });
      if (low && process.env.ALERT_SMS_TO) {
        await sendSms(process.env.ALERT_SMS_TO, `Client survey alert: a client scored us ${score}/10. Check your Jungo tasks to follow up.`).catch(() => {});
      }
      return json({ ok: true });
    }
    return json({ ok: false }, 405);
  } catch {
    return json({ ok: false, error: "server" }, 500);
  }
};
