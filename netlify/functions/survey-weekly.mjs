// Weekly client-survey summary, posted to the EBMT Production RingCentral team.
// Fridays ~3pm Central (21:03 UTC; 2pm during daylight time).
// Lists every survey submitted in the last 7 days: rating, what they wrote,
// and whether they posted to Google. Env: SURVEY_SUMMARY_CHAT_ID (optional,
// defaults to EBMT Production), SURVEY_ENABLED.
import { query, LOAN, F, parseState } from "../lib/salesforce.mjs";
import { postToChat } from "../lib/ringcentral.mjs";

export const config = { schedule: "3 21 * * 5" };

const CHAT = () => process.env.SURVEY_SUMMARY_CHAT_ID || "86204039174"; // EBMT Production
const fmtDay = (ms) => new Intl.DateTimeFormat("en-US", { month: "numeric", day: "numeric", timeZone: "America/Chicago" }).format(new Date(ms));

export function googleLabel(score, status, google) {
  if (status === "Survey complete; review added to Google" || google === "P") return "✅ Posted to Google";
  if (score < 8) return "— No Google ask (under 8)";
  if (google === "N") return "🔎 Possible Google review, confirming";
  if (google === "R") return "⏳ Not yet (reminder sent)";
  return "⏳ Not yet";
}

export function buildSummary(rows, fromMs, toMs) {
  const list = rows.filter((r) => r.submittedAt >= fromMs && r.submittedAt < toMs).sort((a, b) => b.score - a.score || a.submittedAt - b.submittedAt);
  const head = `**Weekly Client Survey Summary (${fmtDay(fromMs)} to ${fmtDay(toMs)})**`;
  if (!list.length) return `${head}\nNo surveys came in this week.`;
  const avg = (list.reduce((s, r) => s + r.score, 0) / list.length).toFixed(1);
  const posted = list.filter((r) => r.label.startsWith("✅")).length;
  const lines = [head, `${list.length} survey${list.length === 1 ? "" : "s"} · average **${avg}/10** · ${posted} posted to Google`, ""];
  for (const r of list) {
    lines.push(`**${r.score}/10, ${r.who}** (${fmtDay(r.submittedAt)})`);
    lines.push(r.comment ? `> ${r.comment.replace(/\s+/g, " ").trim()}` : "_No comment left_");
    lines.push(r.label, "");
  }
  return lines.join("\n").trim();
}

export async function loadRows() {
  const loans = await query(`SELECT Id, Name, ${F.score}, ${F.comment}, ${F.state}, Survey_Review_Status__c,
      MtgPlanner_CRM__Borrower_Name__r.Name, Jungo_LOS_S__Coborrower__r.Name, Co_Borrower__r.Name,
      (SELECT Description FROM Tasks WHERE Subject LIKE 'Survey%' ORDER BY CreatedDate DESC LIMIT 1)
    FROM ${LOAN} WHERE ${F.score} != null AND ${F.state} LIKE '%|%' ORDER BY LastModifiedDate DESC LIMIT 200`);
  return loans.map((l) => {
    const st = parseState(l[F.state]) || {};
    const b = (l.MtgPlanner_CRM__Borrower_Name__r || {}).Name;
    const c = (l.Jungo_LOS_S__Coborrower__r || l.Co_Borrower__r || {}).Name;
    const who = [b, c && c !== b ? c : null].filter(Boolean).join(" & ") || String(l.Name || "").split(" - ")[0];
    const t = l.Tasks && l.Tasks.records && l.Tasks.records[0];
    const full = t && t.Description && t.Description !== "(no comment left)" ? t.Description : l[F.comment] || "";
    const score = Number(l[F.score]);
    return { who, score, comment: full, submittedAt: st.submittedAt || 0, label: googleLabel(score, l.Survey_Review_Status__c, st.google) };
  });
}

export default async () => {
  if (process.env.SURVEY_ENABLED !== "true") return new Response("disabled");
  if (Date.now() < Date.parse("2026-12-17T00:00:00Z")) return new Response("first summary posted by hand 12/11"); // starts 12/18
  const to = Date.now();
  const text = buildSummary(await loadRows(), to - 7 * 864e5, to);
  await postToChat(CHAT(), text);
  return new Response("posted");
};
