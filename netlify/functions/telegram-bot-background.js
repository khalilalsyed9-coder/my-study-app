'use strict';
/* =====================================================================
   Telegram -> Gemini -> Supabase lecture sorter
   Netlify Background Function (runs up to 15 minutes, Telegram gets 202 at once)
   Send a PDF to your bot: it counts the pages, uploads the file to the
   'pdfs' bucket, sorts it into subject / section / lecture with Gemini,
   extracts the cards in the planner's own structure and updates
   app_data.admin_main, then replies in Telegram.
   ===================================================================== */
const { PDFDocument } = require('pdf-lib');

const E = process.env;
const TG_TOKEN = E.TELEGRAM_BOT_TOKEN || '';
const GEMINI_KEY = E.GEMINI_API_KEY || '';
const GEMINI_MODEL = (E.GEMINI_MODEL || 'gemini-3-flash-preview').replace(/^models\//, '');
const SB_URL = (E.SUPABASE_URL || '').replace(/\/rest\/v1\/?$/, '').replace(/\/+$/, '');
const SB_KEY = E.SUPABASE_KEY || E.SUPABASE_SERVICE_KEY || '';
const ROW = E.APP_ROW || 'admin_main';
const ALLOWED = (E.TELEGRAM_ALLOWED_CHAT_ID || '').split(',').map(function (s) { return s.trim(); }).filter(Boolean);
const SECRET = E.TELEGRAM_WEBHOOK_SECRET || '';
const CHUNK_PAGES = Math.max(1, parseInt(E.PDF_CHUNK, 10) || 7);          /* same 7-page batches as the app */
const CONCURRENCY = Math.max(1, parseInt(E.GEMINI_CONCURRENCY, 10) || 3);
const LOW_THINK = E.GEMINI_FAST !== '0';
const BUDGET_MS = 13 * 60 * 1000;                                          /* stop scheduling new batches after 13 min */
const MAX_TG_FILE = 20 * 1024 * 1024;                                      /* Telegram Bot API download limit */
const MAX_CARDS = 3000;                                                    /* same cap as the app */

/* subjects the bot may create if the app has not saved them to the cloud yet (same ids as the app) */
const DEFAULT_SUBJECTS = [
  { id: 'neurology', name: { ar: 'الداخلية العصبية 🧠', en: 'Neurology 🧠' } },
  { id: 'preventive', name: { ar: 'الطب الوقائي 🛡️', en: 'Preventive Medicine 🛡️' } }
];

/* the exact extraction prompt used inside the app (PDF_PROMPT) */
const PDF_PROMPT = 'امسح ملف الـ PDF المرفق من البداية إلى النهاية فقرة تلو الأخرى، وقسّمه إلى عناوين/فقرات فرعية، واستخرج من كل فقرة جميع نقاط الحفظ الدقيقة والشاملة (الأرقام، النسب، الخلايا، المستقبلات، الأدوية، الاستثناءات، والحقائق العلمية) بأسلوب حرفي ودقيق دون اختصار أو تفويت أي معلومة، مهما كان عددها كبيراً.\n' +
    'التمشيط الحرفي الشامل (إلزامي): امسح كل فقرة وكل جدول (كل صف وكل خلية) وكل ملاحظة جانبية وكل هامش وتعليق شكل وكل مخطط في الصفحات دون أي اختصار، وممنوع دمج عدة معلومات في بطاقة واحدة: كل حقيقة مستقلة (رقم، اسم، آلية، سبب، عرض، استثناء، مقارنة، علاج) في سطر منفصل. اجعل هدفك التقاط 98% إلى 100% من محتوى هذه الصفحات من المرة الأولى، وإن تردّدت بين إدراج معلومة وتركها فأدرجها.\n' +
    'قواعد الإخراج: أبقِ لغة المحاضرة ومصطلحاتها كما هي دون ترجمة. لا تضف معلومات غير موجودة في الملف. اكتب كل عنوان في سطر يبدأ بعلامات # بحسب مستواه في تسلسل عناوين المحاضرة: "# " للعنوان الرئيسي، "## " للفكرة الفرعية التابعة له، "### " للفرع الأدق من الفرعي (3 مستويات كحد أقصى)، وتحت كل عنوان نقاط الحفظ التابعة له مباشرة كل نقطة في سطر مستقل يبدأ بـ "- ". اجعل كل نقطة مفهومة وحدها. لا تكتب مقدمة ولا خاتمة ولا جداول.';

/* ------------------------------ small helpers ------------------------------ */
function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
function uid() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 7); }
function norm(s) {
  return String(s || '').toLowerCase().replace(/[\u064B-\u0652\u0640]/g, '').replace(/[أإآ]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه')
    .replace(/(^|\s)د\.?\s*/g, ' ').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}
function same(a, b) { a = norm(a); b = norm(b); if (!a || !b) return false; return a === b || (Math.min(a.length, b.length) >= 4 && (a.indexOf(b) > -1 || b.indexOf(a) > -1)); }
function parseJson(t) {
  t = String(t || '').replace(/```json|```/gi, '').trim();
  try { return JSON.parse(t); } catch (e) {}
  const a = t.indexOf('{'), b = t.lastIndexOf('}');
  if (a > -1 && b > a) { try { return JSON.parse(t.slice(a, b + 1)); } catch (e) {} }
  return {};
}
function errText(e) { return String((e && e.message) || e || '?').slice(0, 220); }

/* ------------------------------- Telegram ------------------------------- */
async function tg(method, body) {
  const r = await fetch('https://api.telegram.org/bot' + TG_TOKEN + '/' + method, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return r.json().catch(function () { return {}; });
}
async function say(chat, text) {
  const r = await tg('sendMessage', { chat_id: chat, text: String(text).slice(0, 4000), disable_web_page_preview: true }).catch(function () { return {}; });
  return r && r.result ? r.result.message_id : null;
}
function makeProgress(chat, msgId) {
  let last = 0;
  return async function (text, force) {
    const now = Date.now();
    if (!force && now - last < 6000) return;
    last = now;
    if (msgId) await tg('editMessageText', { chat_id: chat, message_id: msgId, text: String(text).slice(0, 4000) }).catch(function () {});
    else await say(chat, text);
  };
}
async function downloadTgFile(fileId) {
  const info = await tg('getFile', { file_id: fileId });
  if (!info.ok) throw new Error('getFile: ' + (info.description || 'failed'));
  const r = await fetch('https://api.telegram.org/file/bot' + TG_TOKEN + '/' + info.result.file_path);
  if (!r.ok) throw new Error('Telegram download HTTP ' + r.status);
  return Buffer.from(await r.arrayBuffer());
}

/* ------------------------------- Supabase (plain REST) ------------------------------- */
function sbH(extra) { return Object.assign({ apikey: SB_KEY, Authorization: 'Bearer ' + SB_KEY }, extra || {}); }
async function getMain() {
  const r = await fetch(SB_URL + '/rest/v1/app_data?id=eq.' + encodeURIComponent(ROW) + '&select=data', { headers: sbH() });
  if (!r.ok) throw new Error('DB read ' + r.status + ' ' + (await r.text()).slice(0, 160));
  const a = await r.json();
  const m = a && a[0] && a[0].data;
  if (!m || !Array.isArray(m.days) || !m.study || !Array.isArray(m.study.subjects))
    throw new Error('الصف ' + ROW + ' غير جاهز: افتح التطبيق مرة واحدة وسجّل الدخول ليحفظ بياناته في السحابة ثم أعد إرسال الملف.');
  return m;
}
/* compare-and-set: the update only lands if the row still carries the _at stamp we read */
async function casWrite(oldAt, data) {
  const filter = oldAt ? 'data->>_at=eq.' + encodeURIComponent(String(oldAt)) : 'data->>_at=is.null';
  const r = await fetch(SB_URL + '/rest/v1/app_data?id=eq.' + encodeURIComponent(ROW) + '&' + filter + '&select=id', {
    method: 'PATCH', headers: sbH({ 'Content-Type': 'application/json', Prefer: 'return=representation' }),
    body: JSON.stringify({ data: data, updated_at: new Date().toISOString() })
  });
  if (!r.ok) throw new Error('DB write ' + r.status + ' ' + (await r.text()).slice(0, 160));
  const a = await r.json();
  return Array.isArray(a) && a.length > 0;
}
async function uploadPdf(buf, lecId) {
  const path = 'admin/lec_' + lecId + '.pdf';       /* same naming as the app's own uploads (key lec:<id>) */
  const r = await fetch(SB_URL + '/storage/v1/object/pdfs/' + path, { method: 'POST', headers: sbH({ 'Content-Type': 'application/pdf', 'x-upsert': 'true' }), body: buf });
  if (!r.ok) throw new Error('Storage ' + r.status + ' ' + (await r.text()).slice(0, 160));
  return SB_URL + '/storage/v1/object/public/pdfs/' + path + '?v=' + Date.now();
}

/* ------------------------------- Gemini ------------------------------- */
async function gemini(contents, opts) {
  opts = opts || {};
  const cfg = { temperature: opts.temperature == null ? 0.2 : opts.temperature };
  if (opts.json) cfg.responseMimeType = 'application/json';
  if (opts.fast !== false && LOW_THINK && /gemini-(3|flash)/.test(GEMINI_MODEL)) cfg.thinkingConfig = { thinkingLevel: 'low' };
  let lastErr = null;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const r = await fetch('https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(GEMINI_MODEL) + ':generateContent', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': GEMINI_KEY },
        body: JSON.stringify({ contents: contents, generationConfig: cfg }), signal: AbortSignal.timeout(opts.timeout || 280000)
      });
      const j = await r.json().catch(function () { return {}; });
      if (!r.ok) {
        const msg = (j.error && j.error.message) || ('HTTP ' + r.status);
        if (r.status === 400 && cfg.thinkingConfig && /think/i.test(msg)) { delete cfg.thinkingConfig; continue; }
        if (r.status === 400 && cfg.responseMimeType && /mime|json/i.test(msg)) { delete cfg.responseMimeType; continue; }
        const err = new Error(msg.slice(0, 200)); err.status = r.status;
        if (r.status === 429 || r.status >= 500) { lastErr = err; await sleep(Math.min(30000, 2500 * Math.pow(2, attempt)) + Math.random() * 1000); continue; }
        throw err;
      }
      const c = j.candidates && j.candidates[0], parts = (c && c.content && c.content.parts) || [];
      const text = parts.filter(function (p) { return !p.thought; }).map(function (p) { return p.text || ''; }).join('');
      if (!text) throw new Error((c && c.finishReason) || (j.promptFeedback && j.promptFeedback.blockReason) || 'empty reply');
      return { text: text, finish: (c && c.finishReason) || '' };
    } catch (e) {
      if (e && e.status && e.status < 500 && e.status !== 429) throw e;   /* real client error: no point retrying */
      lastErr = e; await sleep(2000 * (attempt + 1));
    }
  }
  throw lastErr || new Error('Gemini failed');
}

/* ------------------------------- PDF slicing (pdf-lib) ------------------------------- */
async function sliceB64(doc, from, to) {
  const out = await PDFDocument.create(), idx = [];
  for (let k = from; k < to; k++) idx.push(k);
  const pages = await out.copyPages(doc, idx);
  pages.forEach(function (p) { out.addPage(p); });
  return out.saveAsBase64();
}
async function pieces(doc, from, to) {                      /* split further when a batch is too heavy for one request */
  const b64 = await sliceB64(doc, from, to);
  if (b64.length > 18e6) {
    if (to - from <= 1) throw new Error('صفحة واحدة أكبر من الحد المسموح لـ Gemini');
    const mid = from + Math.ceil((to - from) / 2);
    return (await pieces(doc, from, mid)).concat(await pieces(doc, mid, to));
  }
  return [{ from: from, to: to, b64: b64 }];
}

/* ------------------------------- the planner's data model ------------------------------- */
function ensureDefaults(main) {
  DEFAULT_SUBJECTS.forEach(function (d) {
    if (!main.study.subjects.some(function (s) { return s.id === d.id; }) && main.study.subjects.length < 12)
      main.study.subjects.push({ id: d.id, name: { ar: d.name.ar, en: d.name.en }, qTotal: 500, qLog: [], lectures: [] });
  });
}
function buildCatalog(main) {
  return main.study.subjects.map(function (s) {
    const docs = [], map = {};
    s.lectures.forEach(function (l) {
      const k = l.doc || '';
      if (!map[k]) { map[k] = { section: k, lectures: [] }; docs.push(map[k]); }
      map[k].lectures.push({ id: l.id, name: l.name });
    });
    return { id: s.id, name_ar: s.name.ar, name_en: s.name.en, sections: docs };
  });
}
function resolveDoc(sub, doc) {
  doc = String(doc || '').trim();
  if (!doc) return '';
  for (const l of sub.lectures) if (l.doc && same(l.doc, doc)) return l.doc;
  return doc.slice(0, 80);
}
function findLecture(sub, id, name, doc) {
  let hit = id ? sub.lectures.find(function (l) { return l.id === id; }) : null;
  if (hit) return hit;
  const byName = sub.lectures.filter(function (l) { return same(l.name, name); });
  hit = byName.find(function (l) { return same(l.doc, doc) || (!l.doc && !doc); });
  if (hit) return hit;
  return byName.length === 1 && !doc ? byName[0] : null;
}

/* same parsing as the app's parseSections/parseImport: "#"/"##"/"###" = sub-topic titles (levels 1-3), "- " = one card each */
function parseSections(text, startTitle) {
  const cards = [], levels = {};
  let title = startTitle || '';
  String(text).split(/\r?\n/).forEach(function (raw) {
    const line = raw.trim(), m = /^(#{1,6})\s*(.+)$/.exec(line);
    if (m) { title = m[2].replace(/\*\*/g, '').trim().slice(0, 140); if (title) levels[title] = Math.min(3, m[1].length); return; }
    if (!title || /^```/.test(line)) return;
    const t = raw.replace(/^(?:\s|#+|[-+•●▪◦‣·–—>]|\*(?!\*))+/, '').trim();
    if (!/[\p{L}\p{N}]/u.test(t)) return;
    cards.push({ id: uid(), t: t.slice(0, 2000), r: '', g: title });
  });
  return { cards: cards, levels: levels, lastTitle: title };
}

/* ------------------------------- step 1: smart sorting (file name + first pages) ------------------------------- */
async function classify(fileName, caption, headB64, catalog) {
  const prompt =
    'أنت مساعد فرز لمحاضرات الطب البشري. المرفق الصفحات الأولى من ملف PDF اسمه: "' + fileName + '"' + (caption ? ' وكتب صاحبه معه الملاحظة: "' + caption + '"' : '') + '.\n\n' +
    'هذه المواد الموجودة في قاعدة بيانات الطالب (id = المعرّف، sections = الأقسام الفرعية أي أسماء الدكاترة أو الوحدات، وتحت كل قسم المحاضرات الموجودة):\n' + JSON.stringify(catalog) + '\n\n' +
    'حدّد بدقة اعتماداً على اسم الملف أولاً (غالباً بالشكل: اختصار المادة - الدكتور أو الوحدة - عنوان المحاضرة) ثم على العناوين الداخلية للملف وصفحته الأولى:\n' +
    '1) subject_id: معرّف أنسب مادة من القائمة حرفياً (مثلاً "عصبية" أو "عصبي" تعني neurology، و"وقائي" تعني preventive). إن لم تناسب أي مادة اجعله null.\n' +
    '2) doc: القسم الفرعي (اسم الدكتور أو الوحدة). إن كان يطابق قسماً موجوداً داخل تلك المادة فاكتبه حرفياً كما في القائمة (تجاهل الفروق البسيطة مثل "د." والهمزات)، وإلا فاستخرجه من اسم الملف أو الصفحة الأولى. إن لم تجد اسماً فاكتب "".\n' +
    '3) lecture_id: معرّف المحاضرة الموجودة في القائمة إن كان هذا الملف هو نفس تلك المحاضرة (ولو اختلفت الصياغة قليلاً)، وإلا null.\n' +
    '4) lecture_name: عنوان المحاضرة النهائي نظيفاً: دون اسم الدكتور ودون امتداد .pdf ودون اختصار المادة، ومتوافقاً مع عنوانها الداخلي.\n' +
    '5) confidence من 0 إلى 1، و reason جملة قصيرة بالعربية.\n' +
    'أعد كائن JSON فقط دون أي شرح: {"subject_id":...,"doc":...,"lecture_id":...,"lecture_name":...,"confidence":...,"reason":...}';
  const r = await gemini([{ role: 'user', parts: [{ inlineData: { mimeType: 'application/pdf', data: headB64 } }, { text: prompt }] }], { json: true, timeout: 120000 });
  const o = parseJson(r.text);
  return {
    subject_id: typeof o.subject_id === 'string' ? o.subject_id.trim() : null,
    doc: typeof o.doc === 'string' ? o.doc.trim() : '',
    lecture_id: typeof o.lecture_id === 'string' && o.lecture_id.trim() ? o.lecture_id.trim() : null,
    lecture_name: typeof o.lecture_name === 'string' ? o.lecture_name.trim() : '',
    confidence: Number(o.confidence),
    reason: typeof o.reason === 'string' ? o.reason : ''
  };
}

/* ------------------------------- step 2: card extraction (same prompt + 7-page batches as the app) ------------------------------- */
async function extractPiece(b64) {
  const first = { role: 'user', parts: [{ inlineData: { mimeType: 'application/pdf', data: b64 } }, { text: PDF_PROMPT }] };
  let all = '';
  for (let round = 0; round < 6; round++) {
    const contents = [first];
    if (all) contents.push({ role: 'model', parts: [{ text: all }] }, { role: 'user', parts: [{ text: 'تابع الاستخراج من حيث توقفت تماماً حتى نهاية الملف، بنفس التنسيق ودون تكرار. ابدأ بسطر جديد.' }] });
    const r = await gemini(contents, {});
    let piece = r.text;
    const cut = r.finish === 'MAX_TOKENS';
    if (cut) piece = piece.slice(0, piece.lastIndexOf('\n') + 1);
    all += (all && !/\n$/.test(all) ? '\n' : '') + piece;
    if (!cut || !piece) break;
  }
  return all;
}
async function pool(n, items, fn) {
  let i = 0; const out = new Array(items.length);
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async function () {
    for (;;) { const k = i++; if (k >= items.length) return; try { out[k] = await fn(items[k], k); } catch (e) { out[k] = { error: errText(e) }; } }
  }));
  return out;
}

/* ------------------------------- step 3: update the database (retries on conflict) ------------------------------- */
async function commit(plan, lecId, lecName, pages, pdfUrl, cards, levels) {
  for (let attempt = 0; attempt < 8; attempt++) {
    const main = await getMain(), oldAt = main._at ? String(main._at) : null;
    ensureDefaults(main);
    const sub = main.study.subjects.find(function (s) { return s.id === plan.subject_id; });
    if (!sub) throw new Error('المادة ' + plan.subject_id + ' غير موجودة في القاعدة');
    const doc = resolveDoc(sub, plan.doc);
    let lec = findLecture(sub, lecId, lecName, doc), created = false;
    if (!lec) {
      lec = { id: lecId, name: lecName.slice(0, 140), doc: doc, pages: Math.max(1, Math.min(pages, 10000)), url: '', log: [], cards: [], figs: {}, imgs: {}, fast: {}, maps: [], lv: {}, pdfUrl: '' };
      sub.lectures.push(lec); created = true;
    }
    lec.pages = Math.max(1, Math.min(pages, 10000));                 /* real page count from pdf-lib */
    if (pdfUrl) lec.pdfUrl = pdfUrl.slice(0, 500);
    if (!lec.cards) lec.cards = [];
    if (!lec.lv) lec.lv = {};
    const seen = {};
    lec.cards.forEach(function (c) { seen[(c.g || '') + '|' + c.t] = 1; });
    let added = 0, dup = 0;
    cards.forEach(function (c) {
      const k = c.g + '|' + c.t;
      if (seen[k]) { dup++; return; }
      if (lec.cards.length >= MAX_CARDS) return;
      seen[k] = 1; lec.cards.push({ id: c.id, t: c.t, r: '', g: c.g }); added++;
    });
    Object.keys(levels).forEach(function (k) { if (!(lec.lv[k] >= 1)) lec.lv[k] = levels[k]; });
    main._at = Math.max(Date.now(), (Number(main._at) || 0) + 1);
    if (await casWrite(oldAt, main)) return { sub: sub, lec: lec, doc: doc, created: created, added: added, dup: dup, total: lec.cards.length };
    await sleep(400 + Math.random() * 800);                          /* the app (or another file) wrote first: re-read and apply again */
  }
  throw new Error('تعذّر الحفظ بسبب تعارض متكرر في قاعدة البيانات، أعد إرسال الملف.');
}

/* ------------------------------- the whole pipeline for one PDF ------------------------------- */
async function processPdf(chat, d, caption) {
  const T0 = Date.now();
  const fileName = d.file_name || 'lecture.pdf';
  const progress = makeProgress(chat, await say(chat, '📥 استلمت: ' + fileName + '\n⏳ جاري التحميل...'));
  if (d.file_size && d.file_size > MAX_TG_FILE) return progress('⚠️ الملف أكبر من 20MB وهذا حد تيليجرام للبوتات. قسّمه أو اضغطه ثم أعد إرساله.', true);

  const buf = await downloadTgFile(d.file_id);
  let pdf;
  try { pdf = await PDFDocument.load(buf, { ignoreEncryption: true, updateMetadata: false }); }
  catch (e) { return progress('✗ تعذّر فتح ملف PDF (تالف أو محمي).', true); }
  const pages = pdf.getPageCount();

  /* sort: file name + first pages against the subjects/sections/lectures already in the database */
  await progress('🧭 جاري فرز الملف (' + pages + ' صفحة)...', true);
  const main0 = await getMain(); ensureDefaults(main0);
  const plan = await classify(fileName, caption, await sliceB64(pdf, 0, Math.min(pages, 3)), buildCatalog(main0));
  const sub0 = main0.study.subjects.find(function (s) { return s.id === plan.subject_id; });
  if (!sub0 || !(plan.confidence >= 0.35) || !plan.lecture_name) {
    return progress('❓ لم أستطع تحديد المادة بثقة كافية' + (plan.reason ? ' (' + plan.reason + ')' : '') + '.\nأعد إرسال الملف باسم يبدأ باسم المادة، مثل:\nعصبية - د. فلان - السكتة الدماغية.pdf\nأو: وقائي - الوبائيات.pdf', true);
  }
  const doc0 = resolveDoc(sub0, plan.doc);
  const existing = findLecture(sub0, plan.lecture_id, plan.lecture_name, doc0);
  const lecId = existing ? existing.id : uid();
  const lecName = existing ? existing.name : plan.lecture_name;

  /* cloud upload of the PDF */
  let pdfUrl = '', warn = [];
  try { pdfUrl = await uploadPdf(buf, lecId); } catch (e) { warn.push('⚠️ تعذّر رفع الملف إلى التخزين: ' + errText(e)); }

  /* extraction in 7-page batches */
  const jobs = [];
  for (let p = 0; p < pages; p += CHUNK_PAGES) jobs.push([p, Math.min(pages, p + CHUNK_PAGES)]);
  await progress('✅ المادة: ' + sub0.name.ar + (doc0 ? ' · ' + doc0 : '') + '\n📚 المحاضرة: ' + lecName + '\n🧠 جاري استخراج البطاقات (0/' + jobs.length + ')...', true);
  let done = 0;
  const results = await pool(CONCURRENCY, jobs, async function (j) {
    if (Date.now() - T0 > BUDGET_MS) return { skipped: true };
    const text = (await Promise.all((await pieces(pdf, j[0], j[1])).map(function (pc) { return extractPiece(pc.b64); }))).join('\n');
    done++;
    await progress('✅ المادة: ' + sub0.name.ar + (doc0 ? ' · ' + doc0 : '') + '\n📚 المحاضرة: ' + lecName + '\n🧠 جاري استخراج البطاقات (' + done + '/' + jobs.length + ')...');
    return { text: text };
  });

  /* parse in page order so a sub-topic that continues across batches keeps its title */
  const cards = [], levels = {}, seen = {}, bad = [];
  let title = lecName.slice(0, 140);
  results.forEach(function (r, i) {
    if (!r || r.error || r.skipped) { bad.push((jobs[i][0] + 1) + '-' + jobs[i][1]); return; }
    const ps = parseSections(r.text, title);
    title = ps.lastTitle || title;
    Object.keys(ps.levels).forEach(function (k) { if (!(levels[k] >= 1)) levels[k] = ps.levels[k]; });
    ps.cards.forEach(function (c) { const k = c.g + '|' + c.t; if (!seen[k]) { seen[k] = 1; cards.push(c); } });
  });
  if (!cards.length) return progress('✗ لم تُستخرج أي بطاقة من الملف' + (results[0] && results[0].error ? ': ' + results[0].error : '') + '.', true);

  /* update the database */
  const res = await commit(plan, lecId, lecName, pages, pdfUrl, cards, levels);
  const lines = ['تم فرز الملف ✅ | المادة: ' + res.sub.name.ar + ' | القسم: ' + (res.doc || 'بدون قسم') + ' | المحاضرة: ' + res.lec.name + ' | عدد الصفحات: ' + pages + ' | البطاقات المستخرجة: ' + res.added];
  lines.push(res.created ? '🆕 أُنشئت محاضرة جديدة ضمن هذا القسم.' : '🔁 المحاضرة موجودة مسبقاً: أُضيفت البطاقات الجديدة فقط' + (res.dup ? ' وتخطّيت ' + res.dup + ' مكررة' : '') + ' (المجموع الآن ' + res.total + ').');
  if (pdfUrl) lines.push('☁️ رُفع الملف إلى حاوية pdfs.');
  if (bad.length) lines.push('⚠️ لم تكتمل الصفحات: ' + bad.join('، ') + ' — أعد إرسال الملف لإكمالها (لن تتكرر البطاقات).');
  warn.forEach(function (w) { lines.push(w); });
  lines.push('⏱️ ' + Math.round((Date.now() - T0) / 1000) + ' ثانية');
  await progress(lines.join('\n'), true);
}

/* ------------------------------- Telegram update router ------------------------------- */
const HELP = 'أرسل لي ملف PDF لمحاضرة وسأفرزها وأستخرج بطاقاتها تلقائياً.\nسمِّ الملف هكذا ليكون الفرز أدق:\nعصبية - د. فلان - السكتة الدماغية.pdf\nوقائي - الوبائيات.pdf';
async function handleUpdate(u) {
  const m = u && (u.message || u.edited_message);
  if (!m || !m.chat) return;
  const chat = m.chat.id, who = String((m.from && m.from.id) || chat);
  if (!ALLOWED.length || (ALLOWED.indexOf(String(chat)) < 0 && ALLOWED.indexOf(who) < 0)) {
    await say(chat, '🔒 هذا البوت خاص.\nرقم محادثتك: ' + chat + '\nضع هذا الرقم في متغير TELEGRAM_ALLOWED_CHAT_ID على Netlify ثم أعد النشر.');
    return;
  }
  if (!SB_URL || !SB_KEY || !GEMINI_KEY || !TG_TOKEN) { await say(chat, '⚠️ متغيرات البيئة ناقصة على Netlify (TELEGRAM_BOT_TOKEN / GEMINI_API_KEY / SUPABASE_URL / SUPABASE_KEY).'); return; }
  const d = m.document;
  if (!d) { await say(chat, HELP); return; }
  if (!(d.mime_type === 'application/pdf' || /\.pdf$/i.test(d.file_name || ''))) { await say(chat, 'أرسل ملف PDF فقط.'); return; }
  try { await processPdf(chat, d, (m.caption || '').slice(0, 300)); }
  catch (e) { console.error(e); await say(chat, '✗ فشلت المعالجة: ' + errText(e)); }
}

exports.handler = async function (event) {
  try {
    const h = event.headers || {};
    if (SECRET && h['x-telegram-bot-api-secret-token'] !== SECRET) return { statusCode: 200, body: 'forbidden' };
    await handleUpdate(JSON.parse(event.body || '{}'));
  } catch (e) { console.error(e); }
  return { statusCode: 200, body: 'ok' };
};
exports._test = { parseSections, norm, same, findLecture, resolveDoc, commit, ensureDefaults, buildCatalog };
