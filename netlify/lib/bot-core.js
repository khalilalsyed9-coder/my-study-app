/* eslint-disable */
'use strict';
/*
 * bot-core.js - shared logic for the Telegram bot (used by telegram-bot.js and telegram-bot-background.js)
 * Zero required dependencies. `pdf-lib` is optional (used to split big PDFs into 7-page batches like the website does).
 */
const crypto = require('crypto');
let PDFLib = null;
try { PDFLib = require('pdf-lib'); } catch (e) { PDFLib = null; }

/* ---------- configuration ---------- */
const DEF_URL = 'https://rjgpqjmdjszcutguhdnd.supabase.co';
const DEF_KEY = 'sb_publishable_QJ1aDTfojltb6kSWqmvb_A_JeNWAwqE';
const SB_URL = String(process.env.SUPABASE_URL || DEF_URL).replace(/\/rest\/v1\/?$/, '').replace(/\/+$/, '');
const SB_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_KEY || process.env.SUPABASE_ANON_KEY || DEF_KEY;
const ROW = 'admin_main';
const BUCKET = 'pdfs';
const GEMINI_DEF = 'gemini-3-flash-preview';
const CHUNK_PAGES = 7;          /* same batch size as the website */
const CONCURRENCY = 3;
const JOB_BUDGET_MS = 13 * 60 * 1000;   /* background functions stop at 15 min: leave a safety margin */
const MAX_CARDS = 3000;
const TG_FILE_LIMIT = 20 * 1024 * 1024; /* Telegram Bot API: bots cannot download files above 20 MB */

const PDF_PROMPT = "امسح ملف الـ PDF المرفق من البداية إلى النهاية فقرة تلو الأخرى، وقسّمه إلى عناوين/فقرات فرعية، واستخرج من كل فقرة جميع نقاط الحفظ الدقيقة والشاملة (الأرقام، النسب، الخلايا، المستقبلات، الأدوية، الاستثناءات، والحقائق العلمية) بأسلوب حرفي ودقيق دون اختصار أو تفويت أي معلومة، مهما كان عددها كبيراً.\nالتمشيط الحرفي الشامل (إلزامي): امسح كل فقرة وكل جدول (كل صف وكل خلية) وكل ملاحظة جانبية وكل هامش وتعليق شكل وكل مخطط في الصفحات دون أي اختصار، وممنوع دمج عدة معلومات في بطاقة واحدة: كل حقيقة مستقلة (رقم، اسم، آلية، سبب، عرض، استثناء، مقارنة، علاج) في سطر منفصل. اجعل هدفك التقاط 98% إلى 100% من محتوى هذه الصفحات من المرة الأولى، وإن تردّدت بين إدراج معلومة وتركها فأدرجها.\nقواعد الإخراج: أبقِ لغة المحاضرة ومصطلحاتها كما هي دون ترجمة. لا تضف معلومات غير موجودة في الملف. اكتب كل عنوان في سطر يبدأ بعلامات # بحسب مستواه في تسلسل عناوين المحاضرة: \"# \" للعنوان الرئيسي، \"## \" للفكرة الفرعية التابعة له، \"### \" للفرع الأدق من الفرعي (3 مستويات كحد أقصى)، وتحت كل عنوان نقاط الحفظ التابعة له مباشرة كل نقطة في سطر مستقل يبدأ بـ \"- \". اجعل كل نقطة مفهومة وحدها. لا تكتب مقدمة ولا خاتمة ولا جداول.";
const CONTINUE_PROMPT = 'تابع الاستخراج من حيث توقفت تماماً حتى نهاية الملف، بنفس التنسيق ودون تكرار. ابدأ بسطر جديد.';

/* ---------- small helpers ---------- */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
function log() { console.log.apply(console, ['[bot]'].concat([].slice.call(arguments))); }

function fetchT(url, opts, ms) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms || 30000);
  return fetch(url, Object.assign({}, opts, { signal: ctl.signal })).finally(() => clearTimeout(t));
}
function header(event, name) {
  const h = (event && event.headers) || {}, low = name.toLowerCase();
  for (const k of Object.keys(h)) if (k.toLowerCase() === low) return h[k];
  return '';
}
function bodyText(event) {
  const b = event && event.body;
  if (!b) return '';
  return event.isBase64Encoded ? Buffer.from(b, 'base64').toString('utf8') : String(b);
}
function sign(secret, text) { return crypto.createHmac('sha256', 'dwp:' + secret).update(text).digest('hex'); }
function verify(secret, text, sig) {
  if (!sig) return false;
  const a = Buffer.from(sign(secret, text)), b = Buffer.from(String(sig));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function norm(s) {
  return String(s || '').toLowerCase().replace(/[\u064B-\u0652\u0640]/g, '').replace(/[أإآ]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه')
    .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

/* ---------- Supabase (plain REST, no SDK) ---------- */
function sbHeaders(extra) {
  const h = { apikey: SB_KEY };
  if (/^eyJ/.test(SB_KEY)) h.Authorization = 'Bearer ' + SB_KEY;   /* legacy JWT keys only */
  return Object.assign(h, extra || {});
}
async function readSettings() {
  const r = await fetchT(SB_URL + '/rest/v1/app_data?id=eq.' + ROW + '&select=settings:data->settings', { headers: sbHeaders() }, 8000);
  if (!r.ok) throw new Error('Supabase ' + r.status);
  const rows = await r.json();
  return (rows && rows[0] && rows[0].settings && typeof rows[0].settings === 'object') ? rows[0].settings : {};
}
async function readMain() {
  const r = await fetchT(SB_URL + '/rest/v1/app_data?id=eq.' + ROW + '&select=id,data', { headers: sbHeaders() }, 60000);
  if (!r.ok) throw new Error('Supabase ' + r.status + ' ' + (await r.text()).slice(0, 200));
  const rows = await r.json();
  return rows && rows[0] ? rows[0] : null;
}
/* read -> change -> compare-and-set on the row's _at stamp (the website uses the same rule, so nobody overwrites anybody) */
async function updateMain(mutator) {
  let lastErr = null;
  for (let attempt = 0; attempt < 8; attempt++) {
    const row = await readMain();
    if (!row || !row.data || !row.data.study || !Array.isArray(row.data.study.subjects)) { const e = new Error('NO_DATA'); e.code = 'NO_DATA'; throw e; }
    const data = row.data, oldRev = data._at;
    const result = mutator(data);
    data._at = Date.now();
    let q = SB_URL + '/rest/v1/app_data?id=eq.' + ROW;
    if (oldRev != null) q += '&' + encodeURIComponent('data->>_at') + '=eq.' + encodeURIComponent(String(oldRev));
    const r = await fetchT(q, { method: 'PATCH', headers: sbHeaders({ 'Content-Type': 'application/json', Prefer: 'return=representation' }), body: JSON.stringify({ data: data, updated_at: new Date().toISOString() }) }, 90000);
    if (!r.ok) { lastErr = new Error('Supabase ' + r.status + ' ' + (await r.text()).slice(0, 200)); throw lastErr; }
    const rows = await r.json();
    if (Array.isArray(rows) && rows.length) return result;
    await sleep(500 + Math.random() * 1000);   /* someone (the website) wrote first: read again and redo */
  }
  throw new Error('تعذّر الحفظ بسبب تعارض متكرر مع الموقع، أعد إرسال الملف.');
}
async function uploadPdf(path, buf) {
  const r = await fetchT(SB_URL + '/storage/v1/object/' + BUCKET + '/' + path, {
    method: 'POST', headers: sbHeaders({ 'Content-Type': 'application/pdf', 'x-upsert': 'true' }), body: buf
  }, 120000);
  if (!r.ok) throw new Error('Storage ' + r.status + ' ' + (await r.text()).slice(0, 160));
  return SB_URL + '/storage/v1/object/public/' + BUCKET + '/' + path;
}

/* ---------- Telegram ---------- */
function botToken(settings) { return String(process.env.TELEGRAM_BOT_TOKEN || (settings && settings.token) || '').trim(); }
async function tg(token, method, body, ms) {
  try {
    const r = await fetchT('https://api.telegram.org/bot' + token + '/' + method, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) }, ms || 10000);
    return await r.json().catch(() => ({ ok: false, description: 'bad json' }));
  } catch (e) { return { ok: false, description: String((e && e.message) || e) }; }
}
async function say(token, chatId, text) {
  const t = String(text);
  for (let i = 0; i < t.length; i += 4000) { await tg(token, 'sendMessage', { chat_id: chatId, text: t.slice(i, i + 4000), disable_web_page_preview: true }); }
}
function allowedIds(settings) {
  const ids = new Set();
  String(process.env.TELEGRAM_ALLOWED_CHAT_IDS || '').split(/[,\s]+/).filter(Boolean).forEach((x) => ids.add(x));
  ((settings && settings.dests) || []).forEach((d) => { if (d && /^-?\d+$/.test(String(d.chat || '').trim())) ids.add(String(d.chat).trim()); });
  return ids;
}
function isAllowed(ids, msg) {
  const c = msg.chat && String(msg.chat.id), f = msg.from && String(msg.from.id);
  return ids.has(c) || (f && ids.has(f));
}
async function downloadTelegramFile(token, fileId) {
  const g = await tg(token, 'getFile', { file_id: fileId }, 15000);
  if (!g.ok || !g.result || !g.result.file_path) throw new Error(/too big/i.test(g.description || '') ? 'الملف أكبر من 20MB، وتيليجرام لا يسمح للبوتات بتحميله. قسّمه إلى ملفات أصغر.' : 'تعذّر جلب الملف من تيليجرام: ' + (g.description || '?'));
  const r = await fetchT('https://api.telegram.org/file/bot' + token + '/' + g.result.file_path, {}, 120000);
  if (!r.ok) throw new Error('تعذّر تحميل الملف من تيليجرام (HTTP ' + r.status + ')');
  return Buffer.from(await r.arrayBuffer());
}

/* ---------- Gemini: key vault with automatic failover ---------- */
function buildKeys(settings) {
  const out = [], add = (k) => { k = String(k || '').trim(); if (k && out.indexOf(k) < 0) out.push(k); };
  const gk = Array.isArray(settings && settings.gkeys) ? settings.gkeys : [];
  const act = gk.find((k) => k && k.id === settings.gact);
  if (act) add(act.key);
  gk.forEach((k) => add(k && k.key));
  add(process.env.GEMINI_API_KEY);
  add(settings && settings.gkey);   /* older single-key data */
  return out;
}
function classify(status, em, j) {
  const st = (j && j.error && j.error.status) || '', m = String(em || '');
  if (status === 429 || st === 'RESOURCE_EXHAUSTED' || /quota|exhaust|rate.?limit/i.test(m)) return 'quota';
  if (status === 401 || status === 403 || st === 'PERMISSION_DENIED' || st === 'UNAUTHENTICATED' || /api key not valid|api_key_invalid|api key expired|key.*(suspended|leaked|invalid)|permission denied/i.test(m)) return 'bad';
  if (status === 400 && /api key/i.test(m)) return 'bad';
  return null;
}
class KeyPool {
  constructor(keys) { this.keys = keys; this.cool = keys.map(() => 0); this.bad = keys.map(() => false); this.i = 0; this.switches = 0; }
  pick() {
    const now = Date.now();
    for (let n = 0; n < this.keys.length; n++) { const k = (this.i + n) % this.keys.length; if (!this.bad[k] && this.cool[k] <= now) return k; }
    return -1;
  }
  waitMs() {
    let w = null; const now = Date.now();
    for (let k = 0; k < this.keys.length; k++) if (!this.bad[k]) { const d = Math.max(0, this.cool[k] - now); if (w === null || d < w) w = d; }
    return w;
  }
}
async function gemini(pool, model, contents, opt) {
  opt = opt || {};
  const cfg = { temperature: opt.temperature != null ? opt.temperature : 0.2 };
  if (/gemini-(3|flash)/.test(model)) cfg.thinkingConfig = { thinkingLevel: 'low' };
  let lastErr = null, net = 0, svc = 0;
  for (let attempt = 0; attempt < 14; attempt++) {
    const k = pool.pick();
    if (k < 0) {
      const w = pool.waitMs();
      if (w === null || Date.now() + w > (opt.deadline || Infinity)) throw lastErr || new Error('لا يوجد مفتاح Gemini صالح');
      await sleep(w + 500); continue;
    }
    if (k !== pool.i) { pool.i = k; pool.switches++; log('switched to Gemini key #' + (k + 1)); }
    let r, j;
    try {
      r = await fetchT('https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(model) + ':generateContent', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': pool.keys[k] },
        body: JSON.stringify({ contents: contents, generationConfig: cfg })
      }, opt.timeout || 240000);
      j = await r.json().catch(() => ({}));
    } catch (e) { lastErr = e; if (++net > 3) throw e; await sleep(1500 * net); continue; }
    if (!r.ok) {
      const em = (j.error && j.error.message ? j.error.message : 'HTTP ' + r.status).slice(0, 300);
      lastErr = new Error(em);
      if (cfg.thinkingConfig && r.status === 400 && /think/i.test(em)) { delete cfg.thinkingConfig; continue; }
      const kind = classify(r.status, em, j);
      if (kind === 'bad') { pool.bad[k] = true; continue; }
      if (kind === 'quota') { pool.cool[k] = Date.now() + (/per ?day|daily|PerDay/i.test(JSON.stringify(j)) ? 6 * 3600e3 : 65e3); continue; }
      if (r.status >= 500 || r.status === 408) { if (++svc > 4) throw lastErr; await sleep(3000 * svc); continue; }
      throw lastErr;
    }
    const c = j.candidates && j.candidates[0], parts = (c && c.content && c.content.parts) || [];
    const text = parts.filter((p) => !p.thought).map((p) => p.text || '').join('');
    if (!text) { lastErr = new Error((c && c.finishReason) || (j.promptFeedback && j.promptFeedback.blockReason) || 'empty reply'); if (++svc > 3) throw lastErr; continue; }
    return { text: text, finish: (c && c.finishReason) || '' };
  }
  throw lastErr || new Error('فشل الاتصال بـ Gemini');
}
function describeGeminiError(e, pool) {
  const m = String((e && e.message) || e || '');
  if (!pool.keys.length) return 'لا يوجد أي مفتاح Gemini. أضف مفتاحاً في خزنة الموقع (تبويب تيليجرام) أو ضع GEMINI_API_KEY في Netlify.';
  if (pool.bad.every(Boolean)) return 'كل مفاتيح Gemini غير صالحة. افحصها من الخزنة في الموقع.';
  if (/quota|exhaust|rate/i.test(m)) return 'انتهى رصيد كل مفاتيح Gemini مؤقتاً (Quota Exceeded). أضف مفتاحاً جديداً أو انتظر ثم أعد الإرسال.';
  return m;
}

/* ---------- parsing (same rules as the website) ---------- */
function parseImport(text) {
  const out = [];
  String(text).split(/\r?\n/).forEach((raw) => {
    const line = raw.replace(/^(?:\s|#+|[-+•●▪◦‣·–—>]|\*(?!\*))+/, '').trim();
    if (!/[\p{L}\p{N}]/u.test(line)) return;
    out.push({ id: uid(), t: line.slice(0, 2000), r: '' });
  });
  return out;
}
function parseSections(text) {
  const out = []; out.levels = {};
  let title = '';
  String(text).split(/\r?\n/).forEach((raw) => {
    const line = raw.trim(), m = /^(#{1,6})\s*(.+)$/.exec(line);
    if (m) { title = m[2].replace(/\*\*/g, '').trim().slice(0, 140); if (title) out.levels[title] = Math.min(3, m[1].length); return; }
    if (!title || /^```/.test(line)) return;
    parseImport(line).forEach((c) => { c.g = title; out.push(c); });
  });
  return out;
}
function jsonFrom(text) {
  const t = String(text || '').replace(/```json|```/g, '');
  const a = t.indexOf('{'), b = t.lastIndexOf('}');
  if (a < 0 || b < a) return null;
  try { return JSON.parse(t.slice(a, b + 1)); } catch (e) { return null; }
}

/* ---------- PDF ---------- */
function countPagesRegex(buf) {
  const s = buf.toString('latin1');
  const m = s.match(/\/Type\s*\/Page(?![A-Za-z])/g);
  let n = m ? m.length : 0;
  const re = /\/Type\s*\/Pages[^>]{0,300}?\/Count\s+(\d+)|\/Count\s+(\d+)[^>]{0,300}?\/Type\s*\/Pages/g;
  let x; while ((x = re.exec(s))) n = Math.max(n, +(x[1] || x[2]) || 0);
  return n;
}
/* returns { pages, count, part(i) -> base64 } : 7-page batches with pdf-lib, or the whole file when pdf-lib is unavailable */
async function pdfSource(buf) {
  const whole = () => ({ pages: countPagesRegex(buf), count: 1, part: async () => buf.toString('base64') });
  if (!PDFLib) return whole();
  try {
    const doc = await PDFLib.PDFDocument.load(buf, { ignoreEncryption: true, updateMetadata: false });
    const n = doc.getPageCount();
    if (n <= CHUNK_PAGES) return { pages: n, count: 1, part: async () => buf.toString('base64') };
    return {
      pages: n, count: Math.ceil(n / CHUNK_PAGES),
      part: async (i) => {
        const from = i * CHUNK_PAGES, to = Math.min(n, from + CHUNK_PAGES), idx = [];
        for (let k = from; k < to; k++) idx.push(k);
        const out = await PDFLib.PDFDocument.create();
        (await out.copyPages(doc, idx)).forEach((p) => out.addPage(p));
        return out.saveAsBase64();
      }
    };
  } catch (e) { log('pdf-lib could not read the file, sending it whole:', e && e.message); return whole(); }
}
async function extractPart(pool, model, b64, deadline) {
  const first = { role: 'user', parts: [{ inlineData: { mimeType: 'application/pdf', data: b64 } }, { text: PDF_PROMPT }] };
  let all = '', rounds = 0;
  for (;;) {
    const contents = [first];
    if (all) contents.push({ role: 'model', parts: [{ text: all }] }, { role: 'user', parts: [{ text: CONTINUE_PROMPT }] });
    let r;
    try { r = await gemini(pool, model, contents, { deadline: deadline, timeout: 240000 }); }
    catch (e) { if (all) return { text: all, partial: true }; throw e; }
    rounds++;
    const cut = r.finish === 'MAX_TOKENS';
    let piece = r.text; if (cut) piece = piece.slice(0, piece.lastIndexOf('\n') + 1);
    all += (all && !/\n$/.test(all) ? '\n' : '') + piece;
    if (cut && piece && rounds < 10) continue;
    return { text: all, partial: r.finish !== 'STOP' };
  }
}

/* ---------- subject / lecture decision ---------- */
function parseCaption(caption) {
  const parts = String(caption || '').split(/[|\n]/).map((x) => x.trim()).filter(Boolean);
  return { subject: parts[0] || '', lecture: parts[1] || '', doc: parts[2] || '' };
}
function findSubject(subjects, hint) {
  const h = norm(hint); if (!h) return null;
  let best = null;
  subjects.forEach((s) => {
    const names = [s.id, s.name && s.name.ar, s.name && s.name.en].map(norm).filter(Boolean);
    names.forEach((n) => { if (n === h || (h.length >= 3 && (n.indexOf(h) >= 0 || h.indexOf(n) >= 0))) best = best || s; });
  });
  return best;
}
function findLecture(subject, name) {
  const n = norm(name); if (!n) return null;
  let hit = null;
  (subject.lectures || []).forEach((l) => { const ln = norm(l.name); if (!hit && (ln === n || (n.length >= 6 && ln.length >= 6 && (ln.indexOf(n) >= 0 || n.indexOf(ln) >= 0)))) hit = l; });
  return hit;
}
async function classifyLecture(pool, model, subjects, fileName, text, deadline) {
  const list = subjects.map((s) => '[' + s.id + '] ' + ((s.name && s.name.ar) || s.id) + ': ' + (s.lectures || []).map((l) => l.name).join(' | ').slice(0, 2500)).join('\n');
  const prompt = 'أنت مساعد يصنّف محاضرات طبية داخل مواد دراسية. هذه المواد (بين الأقواس معرّف المادة) ومحاضراتها الحالية:\n' + list + '\n\n' +
    'اسم الملف: ' + fileName + '\n\nنص من بداية المحاضرة:\n' + String(text).slice(0, 5000) + '\n\n' +
    'اختر المادة الأنسب. إن كانت هذه المحاضرة هي نفسها إحدى المحاضرات الموجودة في تلك المادة فاكتب اسمها حرفياً كما هو في القائمة، وإلا فاكتب عنواناً قصيراً وواضحاً لها بلغة المحاضرة. إن ظهر اسم الدكتور فاكتبه. أعد كائن JSON فقط دون شرح: {"subject":"معرّف المادة","lecture":"اسم المحاضرة","doc":"اسم الدكتور أو فارغ"}';
  const r = await gemini(pool, model, [{ role: 'user', parts: [{ text: prompt }] }], { deadline: deadline, timeout: 90000, temperature: 0 });
  return jsonFrom(r.text) || {};
}

/* ---------- the whole PDF job (runs in the background function) ---------- */
async function processPdf(job, settings, token) {
  const started = Date.now(), deadline = started + JOB_BUDGET_MS;
  const chat = job.chat_id, notes = [];
  const pool = new KeyPool(buildKeys(settings));
  const model = String(settings.gmodel || process.env.GEMINI_MODEL || GEMINI_DEF).replace(/^models\//, '');
  try {
    if (!pool.keys.length) throw new Error(describeGeminiError(null, pool));
    const fileName = String(job.file_name || 'lecture.pdf');
    const tag = 'tg_' + String(job.file_unique_id || job.file_id).replace(/[^A-Za-z0-9_-]/g, '');

    /* 0) the cloud row must exist; and the same file must not be added twice */
    const row = await readMain();
    if (!row || !row.data || !row.data.study || !Array.isArray(row.data.study.subjects)) throw new Error('لا توجد بيانات في السحابة بعد. افتح الموقع مرة واحدة (سجّل الدخول) ثم أعد إرسال الملف.');
    const dup = (row.data.study.subjects.reduce((a, s) => a.concat(s.lectures || []), [])).find((l) => l && typeof l.pdfUrl === 'string' && l.pdfUrl.indexOf(tag + '.pdf') >= 0 && (l.cards || []).length);
    if (dup) { await say(token, chat, 'ℹ️ هذا الملف أُضيف سابقاً (المحاضرة: ' + dup.name + ' · ' + dup.cards.length + ' بطاقة). لم أكرر الإضافة.'); return; }

    /* 1) download + page count + upload to Supabase Storage */
    const buf = await downloadTelegramFile(token, job.file_id);
    const src = await pdfSource(buf);
    log('downloaded', fileName, buf.length, 'bytes,', src.pages, 'pages,', src.count, 'batches');
    let pdfUrl = '';
    try { pdfUrl = (await uploadPdf('admin/' + tag + '.pdf', buf)) + '?v=' + Date.now() + '&tg=' + tag; }
    catch (e) { notes.push('⚠️ تعذّر رفع الملف إلى Storage (' + String((e && e.message) || e).slice(0, 120) + ')، أُضيفت البطاقات بدونه.'); }

    /* 2) extraction with Gemini, 3 batches at a time, keys rotate automatically */
    const results = new Array(src.count), errors = [];
    let next = 0, partial = false;
    async function worker() {
      while (next < src.count) {
        const i = next++;
        if (Date.now() > deadline - 120000) { partial = true; continue; }
        try { results[i] = await extractPart(pool, model, await src.part(i), deadline); if (results[i].partial) partial = true; }
        catch (e) { errors.push(e); partial = true; log('batch', i + 1, 'failed:', e && e.message); }
      }
    }
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, src.count) }, worker));
    const texts = results.filter(Boolean).map((r) => r.text);
    if (!texts.length) throw new Error(describeGeminiError(errors[0], pool));
    if (partial) notes.push('⚠️ الاستخراج لم يكتمل لكل الصفحات، قد تنقص معلومات من أجزاء من الملف. راجع المحاضرة.');

    const cards = [], seen = {}, levels = {};
    texts.forEach((t) => {
      const ps = parseSections(t);
      ps.forEach((c) => { const k = c.g + '|' + c.t; if (!seen[k]) { seen[k] = 1; cards.push(c); } });
      Object.keys(ps.levels).forEach((k) => { if (!(levels[k] >= 1)) levels[k] = ps.levels[k]; });
    });
    if (!cards.length) throw new Error('لم يُستخرج أي بطاقة من هذا الملف.');

    /* 3) which subject and lecture? caption first ("المادة | المحاضرة | الدكتور"), otherwise Gemini decides */
    const subjects = row.data.study.subjects;
    const cap = parseCaption(job.caption);
    let subject = findSubject(subjects, cap.subject), lecName = subject ? cap.lecture : '', doc = subject ? cap.doc : '';
    if (!subject || !lecName) {
      try {
        const c = await classifyLecture(pool, model, subjects, fileName, texts[0], deadline);
        if (!subject) subject = subjects.find((s) => s.id === c.subject) || findSubject(subjects, c.subject);
        if (!lecName) lecName = String(c.lecture || '').trim();
        if (!doc) doc = String(c.doc || '').trim();
      } catch (e) { log('classification failed:', e && e.message); }
    }
    if (!subject) { subject = findSubject(subjects, fileName) || subjects[0]; notes.push('ℹ️ لم أتأكد من المادة فوضعتها في «' + ((subject.name && subject.name.ar) || subject.id) + '». غيّرها لاحقاً، أو اكتب في تعليق الملف: المادة | المحاضرة.'); }
    if (!lecName) lecName = fileName.replace(/\.pdf$/i, '').replace(/[_-]+/g, ' ').trim() || 'محاضرة جديدة';

    /* 4) write into admin_main (compare-and-set; re-reads and retries if the website wrote in between) */
    const outcome = await updateMain((data) => {
      const subs = data.study.subjects;
      const sub = subs.find((s) => s.id === subject.id);
      if (!sub) throw new Error('المادة لم تعد موجودة في بياناتك.');
      if (!Array.isArray(sub.lectures)) sub.lectures = [];
      const already = sub.lectures.find((l) => l && typeof l.pdfUrl === 'string' && l.pdfUrl.indexOf(tag + '.pdf') >= 0 && (l.cards || []).length);
      if (already) return { dup: already };
      let lec = findLecture(sub, lecName), isNew = false;
      if (!lec) {
        if (sub.lectures.length >= 300) throw new Error('وصلت المادة إلى الحد الأقصى (300 محاضرة).');
        lec = { id: uid(), name: lecName.slice(0, 140), doc: doc.slice(0, 80), pages: Math.max(1, src.pages || 1), url: '', log: [], cards: [], figs: {}, imgs: {}, fast: {}, maps: [], lv: {}, pdfUrl: '' };
        sub.lectures.push(lec); isNew = true;
      }
      if (!Array.isArray(lec.cards)) lec.cards = [];
      const have = {}; lec.cards.forEach((c) => { have[(c.g || '') + '|' + c.t] = 1; });
      let added = 0;
      cards.forEach((c) => { const k = c.g + '|' + c.t; if (have[k] || lec.cards.length >= MAX_CARDS) return; have[k] = 1; lec.cards.push({ id: uid(), t: c.t, r: '', g: c.g }); added++; });
      if (!lec.lv || typeof lec.lv !== 'object') lec.lv = {};
      Object.keys(levels).forEach((k) => { if (!(lec.lv[k] >= 1)) lec.lv[k] = levels[k]; });
      if (src.pages > 0) lec.pages = Math.min(src.pages, 10000);
      if (pdfUrl) lec.pdfUrl = pdfUrl;
      return { lec: lec, sub: sub, isNew: isNew, added: added, total: lec.cards.length };
    });
    if (outcome.dup) { await say(token, chat, 'ℹ️ هذا الملف أُضيف سابقاً. لم أكرر الإضافة.'); return; }
    if (pool.switches) notes.push('🔄 تم التبديل تلقائياً بين مفاتيح Gemini ' + pool.switches + ' مرة أثناء المعالجة.');
    if (outcome.total >= MAX_CARDS) notes.push('⚠️ بلغت المحاضرة الحد الأقصى ' + MAX_CARDS + ' بطاقة.');

    const secs = Math.round((Date.now() - started) / 1000);
    await say(token, chat, [
      '✅ تمت إضافة المحاضرة إلى موقعك',
      '📚 المادة: ' + ((outcome.sub.name && outcome.sub.name.ar) || outcome.sub.id),
      '📖 المحاضرة: ' + outcome.lec.name + (outcome.isNew ? ' (جديدة)' : ' (أُضيفت إلى محاضرة موجودة)'),
      '🗂️ البطاقات المضافة: ' + outcome.added + (outcome.total !== outcome.added ? ' (المجموع الآن ' + outcome.total + ')' : ''),
      '📄 الصفحات: ' + (src.pages || '؟') + ' · ⏱️ ' + secs + ' ثانية'
    ].concat(notes).join('\n'));
  } catch (e) {
    console.error('[bot] job failed:', e);
    await say(token, chat, '❌ فشلت معالجة المحاضرة:\n' + String((e && e.message) || e).slice(0, 500));
  }
}

module.exports = { header, bodyText, sign, verify, readSettings, botToken, tg, say, allowedIds, isAllowed, processPdf, TG_FILE_LIMIT, log,
  _t: { pdfSource, parseSections, parseImport, classify, KeyPool, buildKeys, countPagesRegex, findSubject, findLecture, norm } };
