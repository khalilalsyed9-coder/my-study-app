/*
 * netlify/functions/telegram-bot-background.js
 * Background function (the "-background" suffix): Netlify answers 202 immediately and lets this run up to 15 minutes.
 * Works on the free plan. Called only by telegram-bot.js (signed request).
 */
const core = require('../lib/bot-core');

exports.handler = async (event, context) => {
  try {
    const raw = core.bodyText(event);
    let settings = {};
    try { settings = await core.readSettings(); } catch (e) { console.warn('[bot-bg] settings read failed:', e && e.message); }
    const token = core.botToken(settings);
    if (!token) return { statusCode: 200 };
    if (!core.verify(process.env.BOT_INTERNAL_SECRET || token, raw, core.header(event, 'x-dwp-sig'))) { console.warn('[bot-bg] bad signature: ignored'); return { statusCode: 200 }; }
    const job = JSON.parse(raw);
    if (!job || !job.file_id || !job.chat_id || Math.abs(Date.now() - (+job.ts || 0)) > 20 * 60 * 1000) { console.warn('[bot-bg] stale or invalid job'); return { statusCode: 200 }; }
    await core.processPdf(job, settings, token);
  } catch (e) {
    console.error('[bot-bg] fatal:', e);
  }
  return { statusCode: 200 };   /* never throw: Netlify would retry a failed background function and the lecture could be processed twice */
};
