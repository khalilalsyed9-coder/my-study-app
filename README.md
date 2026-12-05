# بوت تيليجرام لفرز المحاضرات

1. ارفع محتويات هذا المجلد إلى مستودع GitHub جديد (Upload files).
2. Netlify > Add new site > Import an existing project > اختر المستودع > Deploy.
3. Site configuration > Environment variables: أضف المتغيرات الموجودة في `.env.example` ثم Deploys > Trigger deploy.
4. اربط الويب هوك (افتح الرابط في المتصفح):
   https://api.telegram.org/bot<TOKEN>/setWebhook?url=https://<SITE>.netlify.app/.netlify/functions/telegram-bot-background&secret_token=<SECRET>&drop_pending_updates=true
5. أرسل أي رسالة للبوت: سيعطيك رقم محادثتك. ضعه في TELEGRAM_ALLOWED_CHAT_ID ثم أعد النشر.
6. أرسل PDF، مثال: عصبية - د. فلان - السكتة الدماغية.pdf
