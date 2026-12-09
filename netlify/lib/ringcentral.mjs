// RingCentral helpers: SMS + Team Chat (JWT auth).
// Env: RC_CLIENT_ID, RC_CLIENT_SECRET
//      RC_JWT       JWT of the user who owns the sending number (SMS)
//      RC_FROM      sending number, e.g. +16089214943
//      RC_CHAT_JWT  JWT of a user who is a member of every loan chat (Ethan).
//                   Optional: falls back to RC_JWT. Posts appear as this user.
// Optional: RC_SERVER (defaults to production)

const SERVER = () => process.env.RC_SERVER || "https://platform.ringcentral.com";
const cache = {};

async function rcAuth(jwt) {
  const hit = cache[jwt];
  if (hit && hit.exp > Date.now()) return hit.token;
  const { RC_CLIENT_ID, RC_CLIENT_SECRET } = process.env;
  if (!RC_CLIENT_ID || !RC_CLIENT_SECRET || !jwt) throw new Error("RingCentral env vars missing");
  const res = await fetch(`${SERVER()}/restapi/oauth/token`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Authorization: "Basic " + Buffer.from(`${RC_CLIENT_ID}:${RC_CLIENT_SECRET}`).toString("base64"),
    },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: jwt }),
  });
  if (!res.ok) throw new Error(`RingCentral auth failed (${res.status})`);
  const j = await res.json();
  cache[jwt] = { token: j.access_token, exp: Date.now() + (j.expires_in - 120) * 1000 };
  return cache[jwt].token;
}

async function rc(jwt, path, init = {}) {
  const token = await rcAuth(jwt);
  const res = await fetch(`${SERVER()}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...(init.headers || {}) },
  });
  if (!res.ok) throw new Error(`RingCentral ${init.method || "GET"} ${path.split("?")[0]} failed (${res.status})`);
  return res.status === 204 ? null : res.json();
}

const chatJwt = () => process.env.RC_CHAT_JWT || process.env.RC_JWT;

// Returns +1XXXXXXXXXX or null for anything that isn't a 10-digit US number.
export function toE164(raw) {
  const d = String(raw || "").replace(/\D/g, "");
  if (d.length === 10) return `+1${d}`;
  if (d.length === 11 && d.startsWith("1")) return `+${d}`;
  return null;
}

// `to` is one E.164 number, or an array of them for a group text
// (RingCentral threads a multi-recipient send as a group conversation).
export function sendSms(to, text, from = process.env.RC_FROM) {
  const list = (Array.isArray(to) ? to : [to]).map((n) => ({ phoneNumber: n }));
  return rc(process.env.RC_JWT, "/restapi/v1.0/account/~/extension/~/sms", {
    method: "POST",
    body: JSON.stringify({ from: { phoneNumber: from }, to: list, text }),
  });
}

// True if the sending line already has a group text thread whose other
// participants are exactly these numbers (e.g. both borrowers). Looks back
// `days` days in the sending user's message store.
export async function hasGroupThread(numbers, days = 365) {
  const want = [...new Set(numbers)].sort().join(",");
  const self = toE164(process.env.RC_FROM);
  const dateFrom = new Date(Date.now() - days * 864e5).toISOString();
  let page = 1;
  for (; page <= 5; page++) {
    const q = new URLSearchParams({ messageType: "SMS", phoneNumber: numbers[0], dateFrom, perPage: "250", page: String(page) });
    const j = await rc(process.env.RC_JWT, `/restapi/v1.0/account/~/extension/~/message-store?${q}`);
    for (const m of j.records || []) {
      const parts = new Set([m.from && m.from.phoneNumber, ...(m.to || []).map((t) => t.phoneNumber)].map(toE164).filter(Boolean));
      parts.delete(self);
      if ([...parts].sort().join(",") === want) return true;
    }
    if (!j.navigation || !j.navigation.nextPage) break;
  }
  return false;
}

// Loan chats are named "Borrower - Address - LoanNumber". Finds the team whose
// name ends with the loan number: checks recently active chats first (a loan
// at clear to close is almost always active), then scans all teams.
export async function findLoanChat(loanNumber, maxPages = 20) {
  const num = String(loanNumber || "").trim();
  if (!/^\d{6,}$/.test(num)) return null;
  const re = new RegExp(`(^|\\D)${num}\\s*$`);
  const pick = (recs) => (recs || []).find((c) => c.status !== "Archived" && re.test(String(c.name || "").trim()));
  try {
    const recent = await rc(chatJwt(), `/team-messaging/v1/recent/chats?type=Team&recordCount=250`);
    const hit = pick(recent.records);
    if (hit) return hit.id;
  } catch { /* fall through to full scan */ }
  let pageToken = "";
  for (let i = 0; i < maxPages; i++) {
    const q = new URLSearchParams({ type: "Team", recordCount: "250" });
    if (pageToken) q.set("pageToken", pageToken);
    const j = await rc(chatJwt(), `/team-messaging/v1/chats?${q}`);
    const hit = pick(j.records);
    if (hit) return hit.id;
    pageToken = j.navigation && j.navigation.nextPageToken;
    if (!pageToken) break;
  }
  return null;
}

export function postToChat(chatId, text) {
  return rc(chatJwt(), `/team-messaging/v1/chats/${chatId}/posts`, { method: "POST", body: JSON.stringify({ text }) });
}

// Posts in a chat created at/after `sinceIso`, oldest first.
export async function getPost(chatId, postId) {
  return rc(chatJwt(), `/team-messaging/v1/chats/${chatId}/posts/${postId}`);
}

export async function postsSince(chatId, sinceIso) {
  const since = Date.parse(sinceIso);
  const out = [];
  let pageToken = "";
  for (let i = 0; i < 4; i++) {
    const q = new URLSearchParams({ recordCount: "100" });
    if (pageToken) q.set("pageToken", pageToken);
    const j = await rc(chatJwt(), `/team-messaging/v1/chats/${chatId}/posts?${q}`);
    const recs = j.records || [];
    let older = false;
    for (const p of recs) {
      if (Date.parse(p.creationTime) >= since) out.push(p);
      else older = true;
    }
    pageToken = j.navigation && j.navigation.nextPageToken;
    if (older || !pageToken) break;
  }
  return out.sort((a, b) => Date.parse(a.creationTime) - Date.parse(b.creationTime));
}
