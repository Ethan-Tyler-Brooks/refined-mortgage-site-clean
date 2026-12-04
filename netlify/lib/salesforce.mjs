// Salesforce (Jungo) helpers for the client survey.
// Auth: OAuth 2.0 client credentials flow against an External Client App
// whose "Run As" user is a dedicated integration user.
// Env: SF_DOMAIN (My Domain URL, e.g. https://yourorg.my.salesforce.com),
//      SF_CLIENT_ID, SF_CLIENT_SECRET
// No client data is ever logged.

const API = "v62.0";
export const LOAN = "MtgPlanner_CRM__Transaction_Property__c";

// Survey data lives in EXISTING Loan fields that were relabeled (no new fields).
// API names never change; only the labels do.
export const F = {
  reason: "Hero_s_Profession__c",           // Picklist        -> "Survey Opt-Out Reason"
  score: "LM_Score__c",                     // Text(20)        -> "Survey Score" ("0".."10")
  comment: "Overall_Experience__c",         // Text Area(255)  -> "Survey Comment or Opt-Out Note"
  state: "Realtor_Buying_Agent_Email__c",   // Text(100)       -> "Survey Tracking (system)"
};

export const REASON_VALUES = [
  "Client asked not to be contacted",
  "Active complaint or dispute",
  "Hostile or abusive conduct",
  "Compliance or legal hold",
  "Other (note on file)",
];

// Survey Tracking format: token|chatId|postId|sendAfterEpochMs|touches[|submittedAtMs|google]
// touches: 0-3, or "X" = could not send (no valid cell).
// google: "" (pending), "R" (Google reminder sent), "P" (review found on Google),
//         "N" (possible match, Ethan asked to confirm)
export function parseState(s) {
  const p = String(s || "").split("|");
  if ((p.length !== 5 && p.length !== 7) || !/^[a-f0-9]{32}$/.test(p[0])) return null;
  return {
    // chatId "PC" marks a past-client backfill (no team chat, past-client wording).
    token: p[0], chatId: p[1] && p[1] !== "PC" ? p[1] : null, postId: p[2] || null, kind: p[1] === "PC" ? "PC" : "",
    sendAfter: Number(p[3]) || 0, touches: p[4] === "X" ? "X" : Number(p[4]) || 0,
    submittedAt: Number(p[5]) || 0, google: p[6] || "",
  };
}
export function fmtState({ token, chatId, postId, sendAfter, touches, submittedAt, google, kind }) {
  const base = [token, kind === "PC" ? "PC" : chatId || "", postId || "", sendAfter, touches];
  return (submittedAt || google ? base.concat([submittedAt || 0, google || ""]) : base).join("|");
}

let cached = null; // { token, instanceUrl, exp }

export async function sfAuth() {
  if (cached && cached.exp > Date.now()) return cached;
  const { SF_DOMAIN, SF_CLIENT_ID, SF_CLIENT_SECRET } = process.env;
  if (!SF_DOMAIN || !SF_CLIENT_ID || !SF_CLIENT_SECRET) {
    throw new Error("Salesforce env vars missing");
  }
  const res = await fetch(`${SF_DOMAIN.replace(/\/$/, "")}/services/oauth2/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: SF_CLIENT_ID,
      client_secret: SF_CLIENT_SECRET,
    }),
  });
  if (!res.ok) throw new Error(`Salesforce auth failed (${res.status})`);
  const j = await res.json();
  cached = { token: j.access_token, instanceUrl: j.instance_url, exp: Date.now() + 20 * 60 * 1000 };
  return cached;
}

async function sf(path, init = {}) {
  const { token, instanceUrl } = await sfAuth();
  const res = await fetch(`${instanceUrl}/services/data/${API}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...(init.headers || {}) },
  });
  if (!res.ok) throw new Error(`Salesforce ${init.method || "GET"} failed (${res.status})`);
  return res.status === 204 ? null : res.json();
}

export async function query(soql) {
  const j = await sf(`/query?q=${encodeURIComponent(soql)}`);
  return j.records || [];
}

export function updateLoan(id, fields) {
  return sf(`/sobjects/${LOAN}/${id}`, { method: "PATCH", body: JSON.stringify(fields) });
}

// Concurrency-safe write: only succeeds if the loan's Survey Tracking is still
// `expected` AND nobody modified the record since we re-read it. Two overlapping
// sweep runs can no longer both claim (and text) the same touch.
export async function claimLoan(id, expected, fields) {
  await new Promise((r) => setTimeout(r, Math.floor(Math.random() * 1500)));
  const [cur] = await query(`SELECT ${F.state}, LastModifiedDate FROM ${LOAN} WHERE Id = '${id}'`);
  if (!cur || (cur[F.state] || "") !== (expected || "")) return false;
  const { token, instanceUrl } = await sfAuth();
  const res = await fetch(`${instanceUrl}/services/data/${API}/sobjects/${LOAN}/${id}`, {
    method: "PATCH",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "If-Unmodified-Since": new Date(cur.LastModifiedDate).toUTCString() },
    body: JSON.stringify(fields),
  });
  if (res.status === 412) return false;
  if (!res.ok) throw new Error(`Salesforce PATCH failed (${res.status})`);
  return true;
}

export function createTask(fields) {
  return sf(`/sobjects/Task`, { method: "POST", body: JSON.stringify(fields) });
}
