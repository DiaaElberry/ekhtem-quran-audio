// Ekhtem AlQur'an: in-app bug reports (owner, 19 Nov 2026, decision 265 in the app repository's docs/OWNER_DECISIONS_3.0.5.md).
//
// POST https://audio.ekhtemalquran.stream/report with JSON
//   {"subject": "...", "message": "...", "email": "optional", "app": {"version", "build", "platform", "system", "device", "language"}}
// is checked (sizes, the email's form, a few reports a minute from one address) and emailed through Cloudflare Email
// Routing's `send_email` binding to the one verified destination address in wrangler.toml, the user's email (when given)
// as Reply-To. Answers: 200 {"ok":true}; 400 invalid; 405 not a POST; 413 too large; 415 not JSON; 429 too many; 502 not
// sent. Limits (owner, 26 Nov 2026): the per-IP rate limit, a global burst cap (BURST, 20 a minute for everyone) and a daily cap
// of 200 emails per UTC day in all (the DailyCap Durable Object: only the day's count; 429 "daily"). Nothing is stored: no database, no log of the text; the IP address is used only as the rate limit's key.
//
// Attachments (owner, 21 Nov 2026, 5.1.16): the same JSON may carry "attachments": [{"name", "type", "data"}] (base64, no
// "data:" prefix), up to 3 files and 10 MB decoded in all, of type image/jpeg, image/png, application/pdf or text/plain (the
// apps convert HEIC to JPEG first). JSON with base64 was chosen over multipart/form-data so the old JSON shape keeps working
// unchanged (older apps send no "attachments"), one parser and one validation path, and the apps' existing JSON writers. The
// cost is 4/3 more bytes on the wire (13.4 MB at most), far under the Workers request limit. They are emailed as real attachments
// through the same binding: `env.MAIL.send({..., attachments: [{content, filename, type, disposition}]})` is part of
// Cloudflare's Email Service Workers API (developers.cloudflare.com/email-service/api/send-emails/workers-api/: content is a
// string, ArrayBuffer or ArrayBufferView, up to 32 and 25 MiB in all), so no hand-built MIME message is needed. The content is
// the decoded bytes (a Uint8Array), never the base64 string: a string was encoded a second time, so the first real reports'
// files arrived as base64 text (owner, 22 Nov 2026: a 1290x2796 PNG came as a 3.4 MB file Windows could not open).
// A request without attachments still may not exceed 16 KB (413), as before.
// Deployed by .github/workflows/deploy-report-worker.yml; the rules below are tested by test.mjs before each deploy.
//
// POST https://audio.ekhtemalquran.stream/delete-request with JSON {"name": "optional", "email": "...", "lang": "ar"|"en"|"fr"|"de"|"es"|"tr"|"ru"|"it"}
// (the privacy page's "Request to delete my data" form, decision 274: for people who can no longer open the app to use Delete
// account) is checked the same way and emailed to the same address, the requester's email as Reply-To, so the developer can
// confirm it with them and delete the account. Same answers and rate limit; nothing stored.

export const LIMITS = {
  subject: 120, message: 4000, email: 254, field: 80,
  /** A request without attachments. */
  body: 16 * 1024,
  attachments: 3,
  /** Decoded bytes of all the attachments together. */
  attachmentBytes: 10 * 1024 * 1024,
  /** A request with attachments: 10 MB as base64 (4/3) and the text around it. */
  bodyWithAttachments: Math.ceil((10 * 1024 * 1024 * 4) / 3) + 64 * 1024,
  name: 80,
};
export const ATTACHMENT_TYPES = { "image/jpeg": "jpg", "image/png": "png", "application/pdf": "pdf", "text/plain": "txt" };
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const EMAIL_FORM = /^[^\s@<>()",;:]+@[^\s@<>()",;:]+\.[^\s@<>()",;:]+$/;
const PLATFORMS = new Set(["android", "ios"]);
const LANGUAGES = new Set(["ar", "en"]);
// The privacy page's languages: its deletion form sends its section's code (14 Dec 2026, the page gained fr, de, es, tr, ru
// and it). Only the page's list grew (owner: the privacy page, not the app); the app's reports keep LANGUAGES.
const PAGE_LANGUAGES = new Set(["ar", "en", "fr", "de", "es", "tr", "ru", "it"]);

// Characters that must never reach a header line or the plain-text body as controls (CR/LF are kept in the message only).
const CONTROLS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

function text(value) {
  return typeof value === "string" ? value.replace(CONTROLS, "").trim() : "";
}

function oneLine(value) {
  return text(value).replace(/[\r\n\u2028\u2029]+/g, " ");
}

/** A file name safe for a header and a disk: no path, controls or odd characters, at most LIMITS.name, never empty. */
export function safeName(value, type) {
  const ext = ATTACHMENT_TYPES[type] || "bin";
  let name = typeof value === "string" ? value : "";
  name = name.split(/[\\/]/).pop().replace(/[\u0000-\u001F\u007F\u2028\u2029]/g, "");
  name = name.replace(/[^\p{L}\p{N}._ ()-]/gu, "_").replace(/^[. ]+/, "").trim();
  if (name.length > LIMITS.name) {
    const dot = name.lastIndexOf(".");
    const tail = dot > 0 && name.length - dot <= 8 ? name.slice(dot) : "";
    name = name.slice(0, LIMITS.name - tail.length) + tail;
  }
  return name || `attachment.${ext}`;
}

/** The decoded size of a base64 string without decoding it, or -1 when it is not well formed base64. */
export function base64Bytes(data) {
  if (typeof data !== "string" || data.length === 0 || data.length % 4 !== 0 || !BASE64.test(data)) return -1;
  const pad = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  return (data.length / 4) * 3 - pad;
}

/** The bytes of a well formed base64 string (checked by base64Bytes first). */
export function decodeBase64(data) {
  // The built-in decoder where the runtime has it (fast, native); otherwise byte by byte (about 24 ms for 10 MB).
  if (typeof Uint8Array.fromBase64 === "function") return Uint8Array.fromBase64(data);
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** The attachments from the parsed JSON, or {error}: none is fine; at most 3, 10 MB decoded in all, allowed types only. */
export function validateAttachments(list) {
  if (list === undefined || list === null) return { attachments: [] };
  if (!Array.isArray(list) || list.length > LIMITS.attachments) return { error: "invalid" };
  const attachments = [];
  let total = 0;
  for (const item of list) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) return { error: "invalid" };
    const type = typeof item.type === "string" ? item.type.trim().toLowerCase() : "";
    if (!Object.hasOwn(ATTACHMENT_TYPES, type)) return { error: "invalid" };
    const bytes = base64Bytes(item.data);
    if (bytes <= 0) return { error: "invalid" };
    total += bytes;
    if (total > LIMITS.attachmentBytes) return { error: "invalid" };
    attachments.push({ name: safeName(item.name, type), type, data: item.data, bytes });
  }
  return { attachments };
}

/** The report from the parsed JSON, or {error} when it breaks a rule. Lengths count characters as the apps do (UTF-16 units). */
export function validate(body) {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return { error: "invalid" };
  const subject = oneLine(body.subject);
  const message = text(body.message).replace(/\r\n?/g, "\n");
  const email = oneLine(body.email);
  if (!subject || subject.length > LIMITS.subject) return { error: "invalid" };
  if (!message || message.length > LIMITS.message) return { error: "invalid" };
  if (email && (email.length > LIMITS.email || !EMAIL_FORM.test(email))) return { error: "invalid" };
  const raw = body.app && typeof body.app === "object" && !Array.isArray(body.app) ? body.app : {};
  const app = {};
  for (const key of ["version", "build", "platform", "system", "device", "language"]) {
    app[key] = oneLine(raw[key]).slice(0, LIMITS.field);
  }
  if (!PLATFORMS.has(app.platform)) return { error: "invalid" };
  if (app.language && !LANGUAGES.has(app.language)) app.language = "";
  const { attachments, error } = validateAttachments(body.attachments);
  if (error) return { error };
  return { report: { subject, message, email: email || null, app, attachments } };
}

/** The email for a valid report: to the one verified address, from the zone's address, the user's email as Reply-To. */
export function buildEmail(report, { to, from }) {
  const a = report.app;
  const platform = a.platform === "ios" ? "iOS app" : "Android app";
  const lines = [
    `Subject: ${report.subject}`,
    `Reply to: ${report.email ?? "(no email given)"}`,
    `App: Ekhtem AlQur'an ${a.version || "?"} (${a.build || "?"}), ${platform}`,
    `System: ${a.system || "?"}`,
    `Device: ${a.device || "?"}`,
    `App language: ${a.language || "?"}`,
    "",
    "Message:",
    report.message,
    "",
  ];
  const files = report.attachments || [];
  if (files.length) {
    lines.push(`Attachments (${files.length}):`);
    for (const f of files) lines.push(`- ${f.name} (${f.type}, ${f.bytes} bytes)`);
    lines.push("");
  }
  const mail = {
    to,
    from: { email: from, name: "Ekhtem AlQur'an bug report" },
    subject: `[Ekhtem bug] ${report.subject}`,
    text: lines.join("\n"),
  };
  if (report.email) mail.replyTo = report.email;
  if (files.length) {
    mail.attachments = files.map((f) => ({ content: decodeBase64(f.data), filename: f.name, type: f.type, disposition: "attachment" }));
  }
  return mail;
}

/** At most this many emails per UTC day in all (reports and deletion requests together). */
export const DAILY_CAP = 200;

/** The UTC day as YYYY-MM-DD. */
export function utcDay(now = new Date()) {
  return now.toISOString().slice(0, 10);
}

/**
 * The one global, exact counter (object id "daily"): a SQLite-backed Durable Object holding only the day's date and its count.
 * reserve() takes a place when the day is under the cap (false at the cap); release() gives it back when the send failed, so the
 * count is the number of emails actually sent. No IP, no text. A Durable Object runs one call at a time, so it is exact.
 */
export class DailyCap {
  constructor(state) {
    this.sql = state.storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS cap (day TEXT PRIMARY KEY, n INTEGER NOT NULL)");
  }

  reserve(cap = DAILY_CAP, day = utcDay()) {
    // Older days are of no use: the table holds one row.
    this.sql.exec("DELETE FROM cap WHERE day <> ?", day);
    const row = this.sql.exec("SELECT n FROM cap WHERE day = ?", day).toArray()[0];
    const n = row ? row.n : 0;
    if (n >= cap) return false;
    this.sql.exec("INSERT INTO cap (day, n) VALUES (?, 1) ON CONFLICT(day) DO UPDATE SET n = n + 1", day);
    return true;
  }

  release(day = utcDay()) {
    this.sql.exec("UPDATE cap SET n = n - 1 WHERE day = ? AND n > 0", day);
  }
}

export const DELETE_LIMITS = { name: 120, email: 254 };

/** The deletion request from the parsed JSON, or {error}: the email is required and well formed, the name optional. */
export function validateDeletion(body) {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return { error: "invalid" };
  const name = oneLine(body.name);
  const email = oneLine(body.email);
  if (name.length > DELETE_LIMITS.name) return { error: "invalid" };
  if (!email || email.length > DELETE_LIMITS.email || !EMAIL_FORM.test(email)) return { error: "invalid" };
  const lang = PAGE_LANGUAGES.has(body.lang) ? body.lang : "";
  return { request: { name: name || null, email, lang } };
}

/** The email for a deletion request: to the one verified address, the requester's email as Reply-To. */
export function buildDeletionEmail(request, { to, from }) {
  const lines = [
    "Request to delete an Ekhtem AlQur'an account and its synced data (the privacy page's form).",
    "",
    `Name: ${request.name ?? "(not given)"}`,
    `Signed-in email: ${request.email}`,
    `Page language: ${request.lang || "?"}`,
    "",
    "Confirm it with the requester (reply to this email), then delete the account in Firebase (project ekhtem-ea2b3):",
    "Authentication > the user with this email, and Firestore > users/{uid}. Answer within 30 days.",
    "",
  ];
  return {
    to,
    from: { email: from, name: "Ekhtem AlQur'an deletion request" },
    subject: `[Ekhtem delete] ${request.email}`,
    text: lines.join("\n"),
    replyTo: request.email,
  };
}

function answer(status, ok, error) {
  const body = ok ? { ok: true } : { ok: false, error };
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

export default {
  async fetch(request, env) {
    if (request.method !== "POST") return answer(405, false, "method");
    if (!(request.headers.get("content-type") || "").toLowerCase().startsWith("application/json")) return answer(415, false, "type");
    const declared = Number(request.headers.get("content-length") || "0");
    if (declared > LIMITS.bodyWithAttachments) return answer(413, false, "size");
    const ip = request.headers.get("cf-connecting-ip") || "unknown";
    if (env.REPORTS) {
      const { success } = await env.REPORTS.limit({ key: ip });
      if (!success) return answer(429, false, "rate");
    }
    const raw = await request.text();
    if (raw.length > LIMITS.bodyWithAttachments) return answer(413, false, "size");
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return answer(400, false, "invalid");
    }
    // Only a bug report may be large, and only with attachments (the deletion form and old apps stay at 16 KB).
    const withFiles = parsed !== null && typeof parsed === "object" && Array.isArray(parsed.attachments) && parsed.attachments.length > 0;
    if (raw.length > LIMITS.body && !(withFiles && new URL(request.url).pathname !== "/delete-request")) return answer(413, false, "size");
    const deletion = new URL(request.url).pathname === "/delete-request";
    let mail;
    if (deletion) {
      const { request: wanted, error } = validateDeletion(parsed);
      if (error) return answer(400, false, error);
      mail = buildDeletionEmail(wanted, { to: env.REPORT_TO, from: env.REPORT_FROM });
    } else {
      const { report, error } = validate(parsed);
      if (error) return answer(400, false, error);
      mail = buildEmail(report, { to: env.REPORT_TO, from: env.REPORT_FROM });
    }
    // The global burst cap (all callers together), then a place in today's cap (exact, in the Durable Object).
    if (env.BURST) {
      const { success } = await env.BURST.limit({ key: "all" });
      if (!success) return answer(429, false, "rate");
    }
    const day = utcDay();
    let counter = null;
    if (env.CAP) {
      try {
        counter = env.CAP.get(env.CAP.idFromName("daily"));
        if (!(await counter.reserve(DAILY_CAP, day))) return answer(429, false, "daily");
      } catch (e) {
        // A counter that cannot answer must not stop every report: send, and say so in the log.
        console.error("cap unavailable", String(e && e.name));
        counter = null;
      }
    }
    try {
      await env.MAIL.send(mail);
    } catch (e) {
      if (counter) {
        try { await counter.release(day); } catch { /* the count may stay one too high for the day */ }
      }
      // The code only (E_...), never the report's text.
      console.error("send failed", e && e.code ? e.code : String(e && e.name));
      return answer(502, false, "send");
    }
    return answer(200, true);
  },
};
