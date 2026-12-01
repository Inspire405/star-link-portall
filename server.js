const express = require('express');
const crypto = require('crypto');
const path = require('path');

const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, 'public')));

const PORT = process.env.PORT || 10000;
const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const CHAT_ID = process.env.TELEGRAM_CHAT_ID;
const ADMIN_ID = String(process.env.ADMIN_TELEGRAM_USER_ID || '');
const applications = new Map();

const packages = {
  '5GB Free Trial': { price: 'Free', duration: '2 days' },
  '15GB': { price: '$1', duration: '7 days' },
  '35GB': { price: '$2', duration: '14 days' },
  '50GB': { price: '$3', duration: '21 days' },
  'Monthly Unlimited': { price: '$4', duration: '30 days' },
  '5G Monthly Unlimited': { price: '$5.50', duration: '30 days' }
};

async function telegram(method, body) {
  if (!BOT_TOKEN || !CHAT_ID) throw new Error('Telegram environment variables are missing.');
  const response = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  const result = await response.json();
  if (!result.ok) throw new Error(result.description || 'Telegram request failed.');
  return result.result;
}

function decisionButtons(stage, id) {
  const final = stage === 'final';
  return {
    inline_keyboard: [[
      { text: final ? 'FINAL ACCEPT' : 'ACCEPT', callback_data: `accept:${stage}:${id}` },
      { text: final ? 'FINAL REJECT' : 'REJECT', callback_data: `reject:${stage}:${id}` }
    ]]
  };
}

function customerSummary(item, includeCodes = true) {
  return [
    `Name: ${item.name}`,
    `Phone: ${item.phone}`,
    `Package: ${item.packageName} (${item.packagePrice}, ${item.packageDuration})`,
    ...(includeCodes && item.pin ? [`🔐 PIN: ${item.pin}`] : []),
    ...(includeCodes && item.verificationCode ? [`🔢 Verification Code: ${item.verificationCode}`] : [])
  ].join('\n');
}

app.post('/api/applications', async (req, res) => {
  try {
    const { name, phone, pin, packageName } = req.body || {};
    const selectedPackage = packages[packageName];
    if (!name || !phone || !/^\+263\d{9}$/.test(phone) || !/^\d{4}$/.test(String(pin || '')) || !selectedPackage) {
      return res.status(400).json({ error: 'Please enter your name, a valid +263 phone number, a 4-digit PIN reference and select a package.' });
    }
    const id = crypto.randomUUID();
    const item = {
      id, name: String(name).trim(), phone, pin: String(pin), packageName,
      packagePrice: selectedPackage.price, packageDuration: selectedPackage.duration,
      status: 'pending', createdAt: Date.now()
    };
    applications.set(id, item);
    const message = await telegram('sendMessage', {
      chat_id: CHAT_ID,
      text: `NEW CUSTOMER APPLICATION\n\n${customerSummary(item)}`,
      reply_markup: decisionButtons('first', id)
    });
    item.firstMessageId = message.message_id;
    res.json({ id, status: item.status });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Could not submit application. Please try again.' });
  }
});

app.post('/api/verification', async (req, res) => {
  try {
    const { id, verificationCode } = req.body || {};
    const item = applications.get(id);
    if (!item || item.status !== 'first_accepted') return res.status(400).json({ error: 'The first stage has not been accepted.' });
    if (!/^\d{6}$/.test(String(verificationCode || ''))) return res.status(400).json({ error: 'Enter a 6-digit Verification Code.' });
    item.verificationCode = String(verificationCode);
    item.status = 'verification_pending';
    const message = await telegram('sendMessage', {
      chat_id: CHAT_ID,
      text: `SECOND-STAGE VERIFICATION\n\n${customerSummary(item)}`,
      reply_markup: decisionButtons('final', id)
    });
    item.finalMessageId = message.message_id;
    res.json({ status: item.status });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Could not submit verification code. Please try again.' });
  }
});

app.get('/api/status/:id', (req, res) => {
  const item = applications.get(req.params.id);
  if (!item) return res.status(404).json({ error: 'Application not found.' });
  res.json({ status: item.status });
});

app.post('/telegram/webhook', async (req, res) => {
  try {
    const callback = req.body && req.body.callback_query;
    if (!callback) return res.sendStatus(200);
    if (String(callback.from.id) !== ADMIN_ID) {
      await telegram('answerCallbackQuery', { callback_query_id: callback.id, text: 'You are not authorised to approve this application.', show_alert: true });
      return res.sendStatus(200);
    }
    const match = /^(accept|reject):(first|final):([a-f0-9-]{36})$/.exec(callback.data || '');
    if (!match) {
      await telegram('answerCallbackQuery', { callback_query_id: callback.id, text: 'Invalid action.' });
      return res.sendStatus(200);
    }
    const [, decision, stage, id] = match;
    const item = applications.get(id);
    const expected = stage === 'first' ? 'pending' : 'verification_pending';
    if (!item || item.status !== expected) {
      await telegram('answerCallbackQuery', { callback_query_id: callback.id, text: 'This application has already been handled or is not at this stage.' });
      return res.sendStatus(200);
    }
    if (decision === 'reject') item.status = 'rejected';
    else item.status = stage === 'first' ? 'first_accepted' : 'accepted';
    await telegram('answerCallbackQuery', { callback_query_id: callback.id, text: decision === 'accept' ? 'Accepted.' : 'Rejected.' });
    const stageLabel = stage === 'first' ? 'FIRST STAGE' : 'FINAL STAGE';
    const statusLabel = decision === 'reject' ? 'REJECTED' : (stage === 'first' ? 'FIRST STAGE ACCEPTED' : 'APPLICATION ACCEPTED');
    await telegram('editMessageText', {
      chat_id: callback.message.chat.id,
      message_id: callback.message.message_id,
      text: `${stageLabel} — ${statusLabel}\n\n${customerSummary(item)}`
    });
    res.sendStatus(200);
  } catch (error) {
    console.error(error);
    res.sendStatus(200);
  }
});

app.get('/health', (req, res) => res.json({ ok: true }));
app.get('*', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

app.listen(PORT, () => console.log(`Server running on port ${PORT}`));
