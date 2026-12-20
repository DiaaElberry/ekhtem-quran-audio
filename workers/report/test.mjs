// The bug-report Worker's rules (decision 265), run by the deploy workflow before each deploy: node --test test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import worker, { validate, buildEmail, LIMITS, validateDeletion, buildDeletionEmail, safeName, base64Bytes, decodeBase64 } from "./src/index.js";

const app = { version: "4.7.15", build: "15", platform: "android", system: "Android 16", device: "Google Pixel 9", language: "ar" };

test("a valid report is trimmed and kept", () => {
  const { report, error } = validate({ subject: "  الصفحة ٥  ", message: " نص\r\nسطر ثان ", email: " a@b.co ", app });
  assert.equal(error, undefined);
  assert.equal(report.subject, "الصفحة ٥");
  assert.equal(report.message, "نص\nسطر ثان");
  assert.equal(report.email, "a@b.co");
  assert.equal(report.app.platform, "android");
});

test("the email is optional", () => {
  assert.equal(validate({ subject: "s", message: "m", app }).report.email, null);
  assert.equal(validate({ subject: "s", message: "m", email: "  ", app }).report.email, null);
});

test("required fields, limits and the email's form", () => {
  assert.equal(validate({ subject: "", message: "m", app }).error, "invalid");
  assert.equal(validate({ subject: "s", message: "   ", app }).error, "invalid");
  assert.equal(validate({ subject: "x".repeat(LIMITS.subject + 1), message: "m", app }).error, "invalid");
  assert.equal(validate({ subject: "x".repeat(LIMITS.subject), message: "m", app }).error, undefined);
  assert.equal(validate({ subject: "s", message: "x".repeat(LIMITS.message + 1), app }).error, "invalid");
  assert.equal(validate({ subject: "s", message: "x".repeat(LIMITS.message), app }).error, undefined);
  for (const bad of ["a", "a@b", "a b@c.d", "a@b.c\nBcc: x@y.z", "<a@b.c>"]) {
    assert.equal(validate({ subject: "s", message: "m", email: bad, app }).error, "invalid", bad);
  }
  assert.equal(validate({ subject: "s", message: "m", app: { ...app, platform: "web" } }).error, "invalid");
  assert.equal(validate(null).error, "invalid");
  assert.equal(validate([]).error, "invalid");
});

test("no line breaks or controls reach a header", () => {
  const { report } = validate({ subject: "a\r\nBcc: x@y.z\u0007", message: "m", app });
  assert.equal(report.subject, "a Bcc: x@y.z");
  const mail = buildEmail(report, { to: "t@x.y", from: "f@x.y" });
  assert.ok(!mail.subject.includes("\n"));
});

test("the email's shape", () => {
  const { report } = validate({ subject: "Crash", message: "Steps", email: "u@e.co", app: { ...app, platform: "ios" } });
  const mail = buildEmail(report, { to: "t@x.y", from: "report@x.y" });
  assert.equal(mail.to, "t@x.y");
  assert.deepEqual(mail.from, { email: "report@x.y", name: "Ekhtem AlQur'an bug report" });
  assert.equal(mail.subject, "[Ekhtem bug] Crash");
  assert.equal(mail.replyTo, "u@e.co");
  assert.match(mail.text, /iOS app/);
  assert.match(mail.text, /Steps/);
  const noEmail = buildEmail(validate({ subject: "s", message: "m", app }).report, { to: "t", from: "f" });
  assert.equal(noEmail.replyTo, undefined);
});

function request(body, { method = "POST", type = "application/json" } = {}) {
  return new Request("https://audio.ekhtemalquran.stream/report", {
    method,
    headers: { "content-type": type, "cf-connecting-ip": "203.0.113.9" },
    body: method === "POST" ? body : undefined,
  });
}

function env(send, allowed = true) {
  return { REPORT_TO: "t@x.y", REPORT_FROM: "f@x.y", MAIL: { send }, REPORTS: { limit: async () => ({ success: allowed }) } };
}

test("the Worker's answers", async () => {
  const sent = [];
  const ok = env(async (m) => { sent.push(m); return { messageId: "1" }; });
  const good = JSON.stringify({ subject: "s", message: "m", app });
  let r = await worker.fetch(request(good), ok);
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { ok: true });
  assert.equal(sent.length, 1);
  assert.equal((await worker.fetch(request(good, { method: "GET" }), ok)).status, 405);
  assert.equal((await worker.fetch(request(good, { type: "text/plain" }), ok)).status, 415);
  assert.equal((await worker.fetch(request("{"), ok)).status, 400);
  assert.equal((await worker.fetch(request(JSON.stringify({ subject: "s", message: "x".repeat(20000), app })), ok)).status, 413);
  assert.equal((await worker.fetch(request(good), env(async () => ({}), false))).status, 429);
  r = await worker.fetch(request(good), env(async () => { const e = new Error("no"); e.code = "E_DELIVERY_FAILED"; throw e; }));
  assert.equal(r.status, 502);
  assert.deepEqual(await r.json(), { ok: false, error: "send" });
});

test("the app's reports name each of the eight languages; any other code is \"?\"", () => {
  for (const language of ["ar", "en", "fr", "de", "es", "tr", "ru", "it"]) {
    const { report } = validate({ subject: "s", message: "m", app: { ...app, language } });
    assert.equal(report.app.language, language);
    assert.match(buildEmail(report, { to: "t@x.y", from: "f@x.y" }).text, new RegExp(`App language: ${language}\\b`));
  }
  const { report: other } = validate({ subject: "s", message: "m", app: { ...app, language: "xx" } });
  assert.equal(other.app.language, "");
  assert.match(buildEmail(other, { to: "t@x.y", from: "f@x.y" }).text, /App language: \?/);
});

test("deletion requests: the email required and well formed, the name optional", () => {
  const { request: r } = validateDeletion({ name: "  Ali  ", email: " a@b.co ", lang: "ar" });
  assert.deepEqual(r, { name: "Ali", email: "a@b.co", lang: "ar" });
  assert.equal(validateDeletion({ email: "a@b.co" }).request.name, null);
  for (const lang of ["ar", "en", "fr", "de", "es", "tr", "ru", "it"]) assert.equal(validateDeletion({ email: "a@b.co", lang }).request.lang, lang);
  assert.equal(validateDeletion({ email: "a@b.co", lang: "xx" }).request.lang, "");
  for (const bad of ["", "a", "a@b", "a@b.c\nBcc: x@y.z"]) assert.equal(validateDeletion({ email: bad }).error, "invalid", bad);
  assert.equal(validateDeletion({ name: "x".repeat(121), email: "a@b.co" }).error, "invalid");
  assert.equal(validateDeletion(null).error, "invalid");
  const mail = buildDeletionEmail(r, { to: "t@x.y", from: "f@x.y" });
  assert.equal(mail.subject, "[Ekhtem delete] a@b.co");
  assert.equal(mail.replyTo, "a@b.co");
  assert.match(mail.text, /Name: Ali/);
  assert.ok(!mail.subject.includes("\n"));
});

test("the /delete-request route", async () => {
  const sent = [];
  const ok = env(async (m) => { sent.push(m); return { messageId: "1" }; });
  const post = (body) => new Request("https://audio.ekhtemalquran.stream/delete-request", {
    method: "POST", headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.9" }, body,
  });
  const r = await worker.fetch(post(JSON.stringify({ name: "", email: "u@e.co", lang: "en" })), ok);
  assert.equal(r.status, 200);
  assert.equal(sent[0].subject, "[Ekhtem delete] u@e.co");
  assert.equal((await worker.fetch(post(JSON.stringify({ email: "nope" })), ok)).status, 400);
  // A bug report sent to this route is not a deletion request.
  assert.equal((await worker.fetch(post(JSON.stringify({ subject: "s", message: "m", app })), ok)).status, 400);
  assert.equal((await worker.fetch(new Request("https://audio.ekhtemalquran.stream/delete-request"), ok)).status, 405);
});

// ---- Attachments (owner, 21 Nov 2026, 5.1.16) ----
const b64 = (n) => Buffer.alloc(n, 65).toString("base64");
const file = (n, over = {}) => ({ name: "shot.jpg", type: "image/jpeg", data: b64(n), ...over });
const withFiles = (attachments) => ({ subject: "s", message: "m", app, attachments });

test("base64's decoded size, without decoding", () => {
  assert.equal(base64Bytes(b64(1)), 1);
  assert.equal(base64Bytes(b64(2)), 2);
  assert.equal(base64Bytes(b64(3)), 3);
  assert.equal(base64Bytes(b64(1000)), 1000);
  for (const bad of ["", "abc", "ab=c", "a@bc", "AAAA AAAA", 5, null]) assert.equal(base64Bytes(bad), -1, String(bad));
});

test("the old shape, with no attachments, still works", () => {
  assert.deepEqual(validate({ subject: "s", message: "m", app }).report.attachments, []);
  assert.deepEqual(validate({ subject: "s", message: "m", app, attachments: [] }).report.attachments, []);
  assert.deepEqual(validate({ subject: "s", message: "m", app, attachments: null }).report.attachments, []);
});

test("attachments: count, total size, types", () => {
  const types = ["image/jpeg", "image/png", "application/pdf", "text/plain"];
  for (const type of types) assert.equal(validate(withFiles([file(10, { type })])).error, undefined, type);
  assert.equal(validate(withFiles([file(10), file(10), file(10)])).error, undefined);
  assert.equal(validate(withFiles([file(10), file(10), file(10), file(10)])).error, "invalid");
  // exactly 10 MB in all passes, one byte more does not
  const max = LIMITS.attachmentBytes;
  assert.equal(validate(withFiles([file(max)])).error, undefined);
  assert.equal(validate(withFiles([file(max + 1)])).error, "invalid");
  assert.equal(validate(withFiles([file(max - 5), file(3), file(2)])).error, undefined);
  assert.equal(validate(withFiles([file(max - 5), file(3), file(3)])).error, "invalid");
  for (const type of ["video/mp4", "audio/mpeg", "image/heic", "image/gif", "application/zip", "text/html", "", undefined]) {
    assert.equal(validate(withFiles([file(10, { type })])).error, "invalid", String(type));
  }
  assert.equal(validate(withFiles([file(10, { data: "not base64!" })])).error, "invalid");
  assert.equal(validate(withFiles([file(10, { data: "" })])).error, "invalid");
  assert.equal(validate(withFiles([file(10, { data: undefined })])).error, "invalid");
  assert.equal(validate(withFiles("x")).error, "invalid");
  assert.equal(validate(withFiles([null])).error, "invalid");
  assert.equal(validate(withFiles({ 0: file(10) })).error, "invalid");
});

test("attachment names are made safe", () => {
  assert.equal(safeName("photo 1.JPG", "image/jpeg"), "photo 1.JPG");
  assert.equal(safeName("../../etc/passwd", "text/plain"), "passwd");
  assert.equal(safeName("C:\\Users\\a\\x.pdf", "application/pdf"), "x.pdf");
  assert.equal(safeName("a\r\nBcc: x@y.z.png", "image/png"), "aBcc_ x_y.z.png");
  assert.equal(safeName("bad\"name<>.txt", "text/plain"), "bad_name__.txt");
  assert.equal(safeName(".hidden", "text/plain"), "hidden");
  assert.equal(safeName("...", "application/pdf"), "attachment.pdf");
  assert.equal(safeName("", "image/png"), "attachment.png");
  assert.equal(safeName(42, "image/jpeg"), "attachment.jpg");
  assert.equal(safeName("تقرير.pdf", "application/pdf"), "تقرير.pdf");
  const long = safeName("x".repeat(300) + ".jpg", "image/jpeg");
  assert.equal(long.length, LIMITS.name);
  assert.ok(long.endsWith(".jpg"));
  assert.ok(!/[\r\n\/"]/.test(validate(withFiles([file(10, { name: "a\r\nb/c\\d\".jpg" })])).report.attachments[0].name));
});

test("the email carries real attachments", () => {
  const { report } = validate(withFiles([file(10), file(20, { name: "n.pdf", type: "application/pdf" })]));
  const mail = buildEmail(report, { to: "t@x.y", from: "f@x.y" });
  assert.equal(mail.attachments.length, 2);
  // the content is the file's bytes, not its base64 text (a string was encoded again: the files arrived as base64 text)
  const first = mail.attachments[0];
  assert.ok(first.content instanceof Uint8Array);
  assert.deepEqual(Buffer.from(first.content), Buffer.alloc(10, 65));
  assert.deepEqual({ ...first, content: undefined }, { content: undefined, filename: "shot.jpg", type: "image/jpeg", disposition: "attachment" });
  assert.equal(mail.attachments[1].filename, "n.pdf");
  assert.match(mail.text, /Attachments \(2\):/);
  assert.match(mail.text, /- n\.pdf \(application\/pdf, 20 bytes\)/);
  // none: no attachments key, as before
  const plain = buildEmail(validate({ subject: "s", message: "m", app }).report, { to: "t", from: "f" });
  assert.equal(plain.attachments, undefined);
  assert.doesNotMatch(plain.text, /Attachments/);
});

test("the Worker with attachments", async () => {
  const sent = [];
  const ok = env(async (m) => { sent.push(m); return { messageId: "1" }; });
  let r = await worker.fetch(request(JSON.stringify(withFiles([file(300_000), file(200_000, { type: "application/pdf", name: "a.pdf" })]))), ok);
  assert.equal(r.status, 200);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].attachments.length, 2);
  assert.equal(sent[0].attachments[1].type, "application/pdf");
  assert.equal(sent[0].attachments[0].content.length, 300_000);
  assert.equal(sent[0].attachments[1].content.length, 200_000);
  // a bad file: 400 and nothing sent
  r = await worker.fetch(request(JSON.stringify(withFiles([file(10, { type: "video/mp4" })]))), ok);
  assert.equal(r.status, 400);
  r = await worker.fetch(request(JSON.stringify(withFiles([file(10), file(10), file(10), file(10)]))), ok);
  assert.equal(r.status, 400);
  r = await worker.fetch(request(JSON.stringify(withFiles([file(LIMITS.attachmentBytes + 1)]))), ok);
  assert.equal(r.status, 400);
  assert.equal(sent.length, 1);
  // exactly 10 MB goes through
  r = await worker.fetch(request(JSON.stringify(withFiles([file(LIMITS.attachmentBytes)]))), ok);
  assert.equal(r.status, 200);
  assert.equal(sent.length, 2);
  // far too large: 413
  const huge = JSON.stringify(withFiles([file(LIMITS.attachmentBytes), file(LIMITS.attachmentBytes)]));
  assert.equal((await worker.fetch(request(huge), ok)).status, 413);
  // big text without attachments is still 413 (the old 16 KB limit)
  assert.equal((await worker.fetch(request(JSON.stringify({ subject: "s", message: "x".repeat(20000), app, attachments: [] })), ok)).status, 413);
  // the deletion route never takes attachments' size
  const del = new Request("https://audio.ekhtemalquran.stream/delete-request", {
    method: "POST", headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.9" },
    body: JSON.stringify({ email: "u@e.co", attachments: [file(100_000)] }),
  });
  assert.equal((await worker.fetch(del, ok)).status, 413);
  assert.equal(sent.length, 2);
});

test("base64 decodes to the exact bytes (a real PNG header, all byte values, padding)", () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52]);
  assert.deepEqual(Buffer.from(decodeBase64(png.toString("base64"))), png);
  const all = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
  for (const n of [1, 2, 3, 255, 256]) {
    const slice = all.subarray(0, n);
    const out = decodeBase64(slice.toString("base64"));
    assert.ok(out instanceof Uint8Array);
    assert.deepEqual(Buffer.from(out), slice, String(n));
  }
});

// The daily and burst caps (owner, 26 Nov 2026).
function fakeCap(counts = {}) {
  const calls = { reserve: 0, release: 0 };
  return { counts, calls, ns: {
    idFromName: (n) => n,
    get: () => ({
      reserve: async (cap, day) => { calls.reserve++; const n = counts[day] || 0; if (n >= cap) return false; counts[day] = n + 1; return true; },
      release: async (day) => { calls.release++; if (counts[day] > 0) counts[day]--; },
    }),
  } };
}

test("the daily cap: 200 emails a day in all, then 429 daily; nothing sent over it", async () => {
  const { DAILY_CAP, utcDay } = await import("./src/index.js");
  assert.equal(DAILY_CAP, 200);
  const sent = [];
  const cap = fakeCap({ [utcDay()]: DAILY_CAP - 2 });
  const e = { ...env(async (m) => { sent.push(m); return {}; }), CAP: cap.ns };
  const good = JSON.stringify({ subject: "s", message: "m", app });
  assert.equal((await worker.fetch(request(good), e)).status, 200);
  const del = () => new Request("https://audio.ekhtemalquran.stream/delete-request", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "u@e.co" }),
  });
  assert.equal((await worker.fetch(del(), e)).status, 200);
  for (const r of [await worker.fetch(request(good), e), await worker.fetch(del(), e)]) {
    assert.equal(r.status, 429);
    assert.deepEqual(await r.json(), { ok: false, error: "daily" });
  }
  assert.equal(sent.length, 2);
  // a malformed request is still its own 4xx and takes no place
  assert.equal((await worker.fetch(request("{"), e)).status, 400);
  assert.equal(cap.calls.reserve, 4);
});

test("a failed send gives its place back; a counter that fails does not stop the reports", async () => {
  const { utcDay } = await import("./src/index.js");
  const cap = fakeCap();
  const good = JSON.stringify({ subject: "s", message: "m", app });
  const bad = { ...env(async () => { throw new Error("x"); }), CAP: cap.ns };
  assert.equal((await worker.fetch(request(good), bad)).status, 502);
  assert.equal(cap.counts[utcDay()], 0);
  const sent = [];
  const broken = { ...env(async (m) => { sent.push(m); return {}; }), CAP: { idFromName: () => "d", get: () => ({ reserve: async () => { throw new Error("down"); } }) } };
  assert.equal((await worker.fetch(request(good), broken)).status, 200);
  assert.equal(sent.length, 1);
});

test("the global burst cap answers 429 rate", async () => {
  const sent = [];
  const e = { ...env(async (m) => { sent.push(m); return {}; }), BURST: { limit: async () => ({ success: false }) } };
  const r = await worker.fetch(request(JSON.stringify({ subject: "s", message: "m", app })), e);
  assert.equal(r.status, 429);
  assert.deepEqual(await r.json(), { ok: false, error: "rate" });
  assert.equal(sent.length, 0);
});

test("DailyCap (SQLite): counts per UTC day, refuses at the cap, releases, drops old days", async () => {
  const { DailyCap } = await import("./src/index.js");
  const rows = new Map();
  const sql = { exec(q, ...a) {
    if (q.startsWith("CREATE")) return { toArray: () => [] };
    if (q.startsWith("DELETE")) { for (const k of [...rows.keys()]) if (k !== a[0]) rows.delete(k); return { toArray: () => [] }; }
    if (q.startsWith("SELECT")) return { toArray: () => (rows.has(a[0]) ? [{ n: rows.get(a[0]) }] : []) };
    if (q.startsWith("INSERT")) { rows.set(a[0], (rows.get(a[0]) || 0) + 1); return { toArray: () => [] }; }
    if (q.startsWith("UPDATE")) { if (rows.get(a[0]) > 0) rows.set(a[0], rows.get(a[0]) - 1); return { toArray: () => [] }; }
    throw new Error(q);
  } };
  const c = new DailyCap({ storage: { sql } });
  for (let i = 0; i < 3; i++) assert.equal(c.reserve(3, "2026-11-26"), true);
  assert.equal(c.reserve(3, "2026-11-26"), false);
  c.release("2026-11-26");
  assert.equal(c.reserve(3, "2026-11-26"), true);
  assert.equal(c.reserve(3, "2026-11-27"), true);
  assert.deepEqual([...rows.keys()], ["2026-11-27"]);
});
