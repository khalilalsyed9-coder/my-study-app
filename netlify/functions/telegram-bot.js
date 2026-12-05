/*
 * netlify/functions/telegram-bot.js   (Telegram webhook, standard Netlify format)
 *
 * URL: POST /.netlify/functions/telegram-bot
 * - always answers 200 immediately (never 404, never a timeout): Telegram stops retrying
 * - the heavy work (download, Gemini, Supabase) runs in telegram-bot-background.js, which Netlify allows
 *   to run for up to 15 minutes even on the free plan
 */
const core = require('../lib/bot-core');

const HELP = [
  '👋 أهلاً! أرسل (أو أعد توجيه) ملف PDF لمحاضرة وسأقرأها وأفرزها وأضيف بطاقاتها إلى موقعك تلقائياً.',
  '',
  '💡 اختياري: اكتب في تعليق الملف:  المادة | اسم المحاضرة | اسم الدكتور',
  'مثال:  الجراحة | الرضوض الشوكية | د. فلان',
  'وإن لم تكتب شيئاً يحدد Gemini المادة والمحاضرة بنفسه.',
  '',
  '⚠️ الحد الأقصى لحجم الملف 20MB (حد تيليجرام للبوتات).'
].join('\n');

function reply200(extra) {
  return { statusCode: 200, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(Object.assign({ ok: true }, extra || {})) };
}

exports.handler = async (event, context) => {
  try {
    /* a browser visit / health check: 200, not 404 */
    if (event.httpMethod !== 'POST') return reply200({ service: 'telegram-bot', status: 'alive' });

    /* optional webhook secret: checked only if TELEGRAM_WEBHOOK_SECRET exists */
    const secret = process.env.TELEGRAM_WEBHOOK_SECRET;
    if (secret && core.header(event, 'x-telegram-bot-api-secret-token') !== secret) {
      console.warn('[bot] webhook secret mismatch: request ignored (setWebhook must use the same secret_token)');
      return reply200({ ignored: 'secret' });
    }

    let update = null;
    try { update = JSON.parse(core.bodyText(event) || 'null'); } catch (e) { update = null; }
    const msg = update && (update.message || update.channel_post);
    if (!msg || !msg.chat) return reply200({ ignored: 'no message' });

    let settings = {};
    try { settings = await core.readSettings(); } catch (e) { console.warn('[bot] settings read failed:', e && e.message); }
    const token = core.botToken(settings);
    if (!token) { console.warn('[bot] no bot token (set TELEGRAM_BOT_TOKEN or save it in the site)'); return reply200({ ignored: 'no token' }); }

    const chatId = msg.chat.id;
    const ids = core.allowedIds(settings);
    if (!core.isAllowed(ids, msg)) {
      await core.say(token, chatId, '⛔ هذه المحادثة غير مفعّلة لاستقبال المحاضرات.\nمعرّف المحادثة: ' + chatId + (msg.from ? '\nمعرّفك: ' + msg.from.id : '') +
        '\nأضفه كوجهة في تبويب تيليجرام بالموقع، أو في متغير TELEGRAM_ALLOWED_CHAT_IDS على Netlify.');
      return reply200({ ignored: 'not allowed' });
    }

    const doc = msg.document;
    const isPdf = doc && (/pdf/i.test(doc.mime_type || '') || /\.pdf$/i.test(doc.file_name || ''));
    if (!doc) {
      if (/^\/(start|help|id)/i.test(msg.text || '')) await core.say(token, chatId, HELP + '\n\n🆔 معرّف هذه المحادثة: ' + chatId);
      return reply200({ handled: 'text' });
    }
    if (!isPdf) { await core.say(token, chatId, '📎 أرسل ملف PDF فقط.'); return reply200({ handled: 'not pdf' }); }
    if (doc.file_size && doc.file_size > core.TG_FILE_LIMIT) {
      await core.say(token, chatId, '⚠️ الملف أكبر من 20MB، وتيليجرام لا يسمح للبوتات بتحميله. قسّمه إلى ملفات أصغر وأعد الإرسال.');
      return reply200({ handled: 'too big' });
    }

    /* 1) instant acknowledgement to the user */
    await core.say(token, chatId, '⏳ جاري قراءة المحاضرة وفرزها واستخراج البطاقات...');

    /* 2) hand the heavy work to the background function, then return 200 at once */
    const job = JSON.stringify({ chat_id: chatId, file_id: doc.file_id, file_unique_id: doc.file_unique_id, file_name: doc.file_name || 'lecture.pdf', file_size: doc.file_size || 0, caption: msg.caption || '', ts: Date.now() });
    const host = core.header(event, 'x-forwarded-host') || core.header(event, 'host');
    const proto = String(core.header(event, 'x-forwarded-proto') || 'https').split(',')[0].trim();
    const base = host ? proto + '://' + host : String(process.env.URL || '').replace(/\/+$/, '');
    try {
      const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 6000);
      const r = await fetch(base + '/.netlify/functions/telegram-bot-background', {
        method: 'POST', signal: ctl.signal,
        headers: { 'Content-Type': 'application/json', 'x-dwp-sig': core.sign(process.env.BOT_INTERNAL_SECRET || token, job) }, body: job
      }).finally(() => clearTimeout(t));
      if (r.status >= 400) throw new Error('HTTP ' + r.status);
    } catch (e) {
      console.error('[bot] could not start the background job:', e);
      await core.say(token, chatId, '❌ تعذّر بدء المعالجة (' + String((e && e.message) || e).slice(0, 100) + '). تأكد أن ملف telegram-bot-background.js منشور مع الموقع، ثم أعد الإرسال.');
    }
    return reply200({ queued: true });
  } catch (e) {
    console.error('[bot] handler error:', e);
    return reply200({ error: String((e && e.message) || e).slice(0, 200) });   /* still 200: Telegram must not retry in a loop */
  }
};
