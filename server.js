/**
 * SOCIABUZZ BRIDGE  (pengganti bridge Saweria)
 *
 * Alur:  Sociabuzz TRIBE Webhook --POST--> bridge ini <--GET /poll-- Script Roblox
 *
 * Endpoint /poll formatnya SAMA dengan bridge lama, jadi script Roblox
 * (SaweriaServer & SaweriaTopServer) tidak perlu diubah selain BRIDGE_URL + ROBLOX_KEY.
 *
 * ENV (isi di Railway > Variables):
 *   ROBLOX_KEY               kunci rahasia, samakan dengan ROBLOX_KEY di script Roblox
 *   SOCIABUZZ_WEBHOOK_TOKEN  token dari dashboard Sociabuzz (Integrations > Webhook)
 *   ACCEPT_TEST              "true" = "Test Notifikasi" Sociabuzz ikut memicu efek di game (default false)
 *   LOG_PAYLOAD              "true" = cetak isi webhook mentah ke log (untuk debug)
 *   PORT                     diisi otomatis oleh Railway
 *
 * Tanpa dependensi (hanya Node.js bawaan, butuh Node 18+).
 */
const http = require("http");
const crypto = require("crypto");

const PORT = Number(process.env.PORT) || 3000;
const ROBLOX_KEY = process.env.ROBLOX_KEY || "";
const WEBHOOK_TOKEN = process.env.SOCIABUZZ_WEBHOOK_TOKEN || "";
const ACCEPT_TEST = process.env.ACCEPT_TEST === "true";
const LOG_PAYLOAD = process.env.LOG_PAYLOAD === "true";
const MAX_EVENTS = 200;
const MAX_BODY = 100 * 1024;

if (!ROBLOX_KEY || !WEBHOOK_TOKEN) {
  console.error("[bridge] WAJIB isi env ROBLOX_KEY dan SOCIABUZZ_WEBHOOK_TOKEN. Server dihentikan.");
  process.exit(1);
}

// ---------- util ----------
const sha = (s) => crypto.createHash("sha256").update(String(s)).digest();
const safeEqual = (a, b) => crypto.timingSafeEqual(sha(a), sha(b));

// seq dimulai dari waktu (detik) supaya selalu naik walau bridge restart
let seq = Math.floor(Date.now() / 1000);
let events = [];
const seen = new Map(); // id donasi -> waktu masuk (anti dobel)

function pushEvent({ name, amount, message }) {
  seq += 1;
  events.push({ seq, t: Date.now(), name, amount, message });
  if (events.length > MAX_EVENTS) events = events.slice(-MAX_EVENTS);
  console.log(`[bridge] +Rp${amount} dari ${name}`);
}

function toIDR(p) {
  const cur = String(p.currency || "IDR").toUpperCase();
  if (cur === "IDR") return Math.floor(Number(p.amount) || 0);
  if (String(p.currency_settled || "").toUpperCase() === "IDR") {
    return Math.floor(Number(p.amount_settled) || 0);
  }
  return 0; // mata uang asing tanpa nilai IDR -> diabaikan
}

const ANON = new Set(["", "anonymous", "anonim", "anon", "someone", "seseorang"]);

function isTest(p) {
  return /test notifikasi/i.test(String(p.message || "")) ||
         /@example\.com$/i.test(String(p.email_supporter || ""));
}

function handleDonation(p) {
  const amount = toIDR(p);
  if (amount <= 0) return { ok: true, note: "ignored (amount/currency)" };

  const test = isTest(p);
  if (test && !ACCEPT_TEST) return { ok: true, note: "test ignored" };

  if (p.id && !test) {
    if (seen.has(p.id)) return { ok: true, note: "duplicate" };
    seen.set(p.id, Date.now());
    const cutoff = Date.now() - 6 * 3600 * 1000;
    for (const [k, v] of seen) if (v < cutoff) seen.delete(k);
  }

  let name = String(p.supporter || "").trim();
  if (ANON.has(name.toLowerCase())) name = "Seseorang";
  pushEvent({ name: name.slice(0, 40), amount, message: String(p.message || "").slice(0, 300) });
  return { ok: true };
}

// ---------- http ----------
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(new Error("body too large")); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function parseBody(raw, contentType) {
  if (!raw) return {};
  try { return JSON.parse(raw); } catch (_) {}
  if (/x-www-form-urlencoded/i.test(contentType || "") || raw.includes("=")) {
    return Object.fromEntries(new URLSearchParams(raw));
  }
  return {};
}

function tokenOk(req, url) {
  const h = req.headers;
  const cands = [
    h["sb-webhook-token"], h["x-webhook-token"], h["x-sociabuzz-token"],
    (h["authorization"] || "").replace(/^Bearer\s+/i, ""),
    url.searchParams.get("token"),
  ].filter(Boolean);
  return cands.some((c) => safeEqual(c, WEBHOOK_TOKEN));
}

const send = (res, code, obj) => {
  const body = typeof obj === "string" ? obj : JSON.stringify(obj);
  res.writeHead(code, { "Content-Type": typeof obj === "string" ? "text/plain" : "application/json" });
  res.end(body);
};

http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  const path = url.pathname.replace(/\/+$/, "") || "/";

  try {
    // cek hidup
    if (req.method === "GET" && (path === "/" || path === "/health")) {
      return send(res, 200, "Sociabuzz bridge aktif");
    }
    if (req.method === "GET" && path === "/webhook/sociabuzz") {
      return send(res, 200, "Webhook Sociabuzz aktif (gunakan POST)");
    }

    // dari Sociabuzz
    if (req.method === "POST" && path === "/webhook/sociabuzz") {
      if (!tokenOk(req, url)) {
        console.warn("[bridge] webhook ditolak: token salah");
        return send(res, 401, { ok: false, error: "invalid token" });
      }
      const raw = await readBody(req);
      if (LOG_PAYLOAD) console.log("[bridge] payload:", raw);
      const result = handleDonation(parseBody(raw, req.headers["content-type"]));
      return send(res, 200, result);
    }

    // dari Roblox
    if (req.method === "GET" && path === "/poll") {
      if (!safeEqual(url.searchParams.get("key") || "", ROBLOX_KEY)) {
        return send(res, 401, { error: "bad key" });
      }
      const after = url.searchParams.get("after");
      if (after === "now" || after === null) return send(res, 200, { last: seq, events: [] });
      const n = Number(after) || 0;
      return send(res, 200, { last: seq, events: events.filter((e) => e.seq > n) });
    }

    // tes cepat tanpa Sociabuzz:  /fake?key=KUNCI&name=Budi&amount=10000&message=halo
    if (req.method === "GET" && path === "/fake") {
      if (!safeEqual(url.searchParams.get("key") || "", ROBLOX_KEY)) return send(res, 401, { error: "bad key" });
      const amount = Math.floor(Number(url.searchParams.get("amount")) || 0);
      if (amount <= 0) return send(res, 400, { error: "amount?" });
      pushEvent({
        name: (url.searchParams.get("name") || "Budi").slice(0, 40),
        amount,
        message: (url.searchParams.get("message") || "tes").slice(0, 300),
      });
      return send(res, 200, { ok: true });
    }

    send(res, 404, { error: "not found" });
  } catch (e) {
    console.error("[bridge] error:", e.message);
    send(res, 400, { ok: false, error: "bad request" });
  }
}).listen(PORT, () => console.log(`[bridge] jalan di port ${PORT}`));
