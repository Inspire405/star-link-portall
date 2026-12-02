const express = require('express');
const crypto = require('crypto');
const path = require('path');
const { Pool } = require('pg');

const app = express();

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

const PORT = process.env.PORT || 10000;
const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const CHAT_ID = process.env.TELEGRAM_CHAT_ID;
const ADMIN_ID = String(process.env.ADMIN_TELEGRAM_USER_ID || '');
const BOT_USERNAME = 'Starlinkdabot';

const BASE_URL =
  process.env.PUBLIC_BASE_URL ||
  process.env.RENDER_EXTERNAL_URL ||
  'https://star-link-portall.onrender.com';

if (!process.env.DATABASE_URL) {
  throw new Error('DATABASE_URL is missing.');
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false }
});

const packages = {
  '5GB Free Trial': { price: 'Free', duration: '2 days' },
  '15GB': { price: '$1', duration: '7 days' },
  '35GB': { price: '$2', duration: '14 days' },
  '50GB': { price: '$3', duration: '21 days' },
  'Monthly Unlimited': { price: '$4', duration: '30 days' },
  '5G Monthly Unlimited': { price: '$5.50', duration: '30 days' }
};

// CAPTURE REFERRAL LINKS WITHOUT CHANGING THE HOMEPAGE

app.use((req, res, next) => {
  const referralCode = String(req.query.ref || '').toUpperCase();

  if (/^[A-F0-9]{10}$/.test(referralCode)) {
    res.append(
      'Set-Cookie',
      `promoter_ref=${encodeURIComponent(referralCode)}; Max-Age=2592000; Path=/; HttpOnly; Secure; SameSite=Lax`
    );
  }

  next();
});

app.use(express.static(path.join(__dirname, 'public')));

function getCookie(req, name) {
  const cookies = String(req.headers.cookie || '').split(';');

  for (const cookie of cookies) {
    const parts = cookie.trim().split('=');

    if (parts.shift() === name) {
      return decodeURIComponent(parts.join('='));
    }
  }

  return '';
}

async function initializeDatabase() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS promoters (
      id UUID PRIMARY KEY,
      name TEXT NOT NULL,
      phone TEXT NOT NULL,
      referral_code VARCHAR(10) UNIQUE NOT NULL,
      link_token TEXT UNIQUE,
      telegram_chat_id BIGINT,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS applications (
      id UUID PRIMARY KEY,
      name TEXT NOT NULL,
      phone TEXT NOT NULL,
      pin_reference VARCHAR(4) NOT NULL,
      package_name TEXT NOT NULL,
      package_price TEXT NOT NULL,
      package_duration TEXT NOT NULL,
      verification_reference VARCHAR(6),
      status TEXT NOT NULL DEFAULT 'pending',
      first_message_id BIGINT,
      final_message_id BIGINT,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);

  await pool.query(`
    ALTER TABLE applications
    ADD COLUMN IF NOT EXISTS promoter_id UUID
    REFERENCES promoters(id)
  `);

  console.log('PostgreSQL database connected.');
}

async function telegram(method, body) {
  if (!BOT_TOKEN) {
    throw new Error('Telegram bot token is missing.');
  }

  if (
    ['sendMessage', 'editMessageText'].includes(method) &&
    !body.chat_id
  ) {
    throw new Error('Telegram chat ID is missing.');
  }

  const response = await fetch(
    `https://api.telegram.org/bot${BOT_TOKEN}/${method}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    }
  );

  const result = await response.json();

  if (!result.ok) {
    throw new Error(result.description || 'Telegram request failed.');
  }

  return result.result;
}

function decisionButtons(stage, id) {
  const final = stage === 'final';

  return {
    inline_keyboard: [[
      {
        text: final ? 'FINAL ACCEPT' : 'ACCEPT',
        callback_data: `accept:${stage}:${id}`
      },
      {
        text: final ? 'FINAL REJECT' : 'REJECT',
        callback_data: `reject:${stage}:${id}`
      }
    ]]
  };
}

function customerSummary(item) {
  return [
    `Name: ${item.name}`,
    `Phone: ${item.phone}`,
    `Package: ${item.package_name} (${item.package_price}, ${item.package_duration})`,
    `PIN: ${item.pin_reference}`,
    ...(item.verification_reference
      ? [`Verification Code: ${item.verification_reference}`]
      : [])
  ].join('\n');
}

async function notifyPromoter(item, heading) {
  if (!item.promoter_id) return;

  try {
    const result = await pool.query(
      `SELECT telegram_chat_id
       FROM promoters
       WHERE id = $1`,
      [item.promoter_id]
    );

    if (!result.rowCount || !result.rows[0].telegram_chat_id) {
      return;
    }

    await telegram('sendMessage', {
      chat_id: result.rows[0].telegram_chat_id,
      text:
        `${heading}\n\n` +
        `${customerSummary(item)}\n\n` +
        `Application status: ${item.status}`
    });

  } catch (error) {
    console.error('Promoter notification error:', error);
  }
}

// PROMOTER REGISTRATION

app.post('/api/promoters', async (req, res) => {
  try {
    const { name, phone } = req.body || {};

    const promoterName = String(name || '').trim();
    const promoterPhone = String(phone || '').trim();

    if (
      promoterName.length < 2 ||
      promoterName.length > 100 ||
      !/^\+?[0-9]{7,15}$/.test(promoterPhone)
    ) {
      return res.status(400).json({
        error: 'Enter a valid name and phone number.'
      });
    }

    const id = crypto.randomUUID();
    const referralCode = crypto.randomBytes(5)
      .toString('hex')
      .toUpperCase();

    const linkToken = crypto.randomBytes(24).toString('hex');

    await pool.query(
      `INSERT INTO promoters
       (id, name, phone, referral_code, link_token)
       VALUES ($1, $2, $3, $4, $5)`,
      [id, promoterName, promoterPhone, referralCode, linkToken]
    );

    const referralUrl =
      `${BASE_URL}/?ref=${referralCode}`;

    const telegramLink =
      `https://t.me/${BOT_USERNAME}?start=${linkToken}`;

    res.json({
      success: true,
      referralUrl,
      telegramLink,
      referralCode
    });

  } catch (error) {
    console.error('Promoter registration error:', error);

    res.status(500).json({
      error: 'Could not register promoter. Please try again.'
    });
  }
});

// CUSTOMER APPLICATION

app.post('/api/applications', async (req, res) => {
  try {
    const { name, phone, pin, packageName } = req.body || {};

    const selectedPackage = packages[packageName];
    const pinReference = String(pin || '');

    if (
      !name ||
      !/^\+263\d{9}$/.test(String(phone || '')) ||
      !/^\d{4}$/.test(pinReference) ||
      !selectedPackage
    ) {
      return res.status(400).json({
        error: 'Please enter valid application details and reference number.'
      });
    }

    const id = crypto.randomUUID();

    const referralCode = getCookie(req, 'promoter_ref');

    let promoterId = null;

    if (/^[A-F0-9]{10}$/.test(referralCode)) {
      const promoter = await pool.query(
        `SELECT id FROM promoters WHERE referral_code = $1`,
        [referralCode]
      );

      if (promoter.rowCount) {
        promoterId = promoter.rows[0].id;
      }
    }

    const item = {
      id,
      name: String(name).trim(),
      phone,
      pin_reference: pinReference,
      package_name: packageName,
      package_price: selectedPackage.price,
      package_duration: selectedPackage.duration,
      promoter_id: promoterId,
      status: 'pending'
    };

    await pool.query(
      `INSERT INTO applications
       (id, name, phone, pin_reference, package_name,
        package_price, package_duration, status, promoter_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'pending',$8)`,
      [
        item.id,
        item.name,
        item.phone,
        item.pin_reference,
        item.package_name,
        item.package_price,
        item.package_duration,
        item.promoter_id
      ]
    );

    const message = await telegram('sendMessage', {
      chat_id: CHAT_ID,
      text: `NEW CUSTOMER APPLICATION\n\n${customerSummary(item)}`,
      reply_markup: decisionButtons('first', id)
    });

    await pool.query(
      'UPDATE applications SET first_message_id = $1 WHERE id = $2',
      [message.message_id, id]
    );

    await notifyPromoter(item, 'NEW REFERRED CUSTOMER APPLICATION');

    res.json({ id, status: 'pending' });

  } catch (error) {
    console.error('Application error:', error);

    res.status(500).json({
      error: 'Could not submit application. Please try again.'
    });
  }
});

// SECOND-STAGE REFERENCE

app.post('/api/verification', async (req, res) => {
  try {
    const { id, verificationCode } = req.body || {};
    const reference = String(verificationCode || '');

    if (!/^[a-f0-9-]{36}$/i.test(String(id || ''))) {
      return res.status(400).json({ error: 'Invalid application ID.' });
    }

    if (!/^\d{6}$/.test(reference)) {
      return res.status(400).json({
        error: 'Enter a 6-digit application reference.'
      });
    }

    const update = await pool.query(
      `UPDATE applications
       SET verification_reference = $1,
           status = 'verification_pending'
       WHERE id = $2 AND status = 'first_accepted'
       RETURNING *`,
      [reference, id]
    );

    if (!update.rowCount) {
      return res.status(400).json({
        error: 'The first stage has not been accepted.'
      });
    }

    const item = update.rows[0];

    const message = await telegram('sendMessage', {
      chat_id: CHAT_ID,
      text: `SECOND-STAGE VERIFICATION\n\n${customerSummary(item)}`,
      reply_markup: decisionButtons('final', id)
    });

    await pool.query(
      'UPDATE applications SET final_message_id = $1 WHERE id = $2',
      [message.message_id, id]
    );

    await notifyPromoter(item, 'CUSTOMER SUBMITTED SECOND-STAGE REFERENCE');

    res.json({ status: 'verification_pending' });

  } catch (error) {
    console.error('Verification error:', error);

    res.status(500).json({
      error: 'Could not submit application reference. Please try again.'
    });
  }
});

// CUSTOMER APPLICATION STATUS

app.get('/api/status/:id', async (req, res) => {
  try {
    const result = await pool.query(
      'SELECT status FROM applications WHERE id = $1',
      [req.params.id]
    );

    if (!result.rowCount) {
      return res.status(404).json({
        error: 'Application not found.'
      });
    }

    res.json({ status: result.rows[0].status });

  } catch (error) {
    console.error(error);

    res.status(500).json({
      error: 'Could not retrieve status.'
    });
  }
});

// TELEGRAM WEBHOOK: PROMOTER LINKING AND ADMIN DECISIONS

app.post('/telegram/webhook', async (req, res) => {
  try {
    const message = req.body && req.body.message;

    // PROMOTER START / ACCOUNT LINKING

    if (message && message.text) {
      const startMatch = /^\/start(?:\s+([a-f0-9]+))?/i
        .exec(message.text.trim());

      if (startMatch && startMatch[1]) {
        if (message.chat.type !== 'private') {
          return res.sendStatus(200);
        }

        const token = startMatch[1];

        const linked = await pool.query(
          `UPDATE promoters
           SET telegram_chat_id = $1,
               link_token = NULL
           WHERE link_token = $2
           RETURNING name, referral_code`,
          [message.chat.id, token]
        );

        if (linked.rowCount) {
          const promoter = linked.rows[0];

          await telegram('sendMessage', {
            chat_id: message.chat.id,
            text:
              `Your Telegram account has been linked successfully, ${promoter.name}.\n\n` +
              `Your referral code: ${promoter.referral_code}\n\n` +
              `Your referral link:\n${BASE_URL}/?ref=${promoter.referral_code}\n\n` +
              `You will receive notifications about applications made through your link.`
          });
        } else {
          await telegram('sendMessage', {
            chat_id: message.chat.id,
            text: 'This linking link is invalid or has already been used. Please register again to get a new one.'
          });
        }
      }

      return res.sendStatus(200);
    }

    const callback = req.body && req.body.callback_query;

    if (!callback) {
      return res.sendStatus(200);
    }

    if (String(callback.from.id) !== ADMIN_ID) {
      await telegram('answerCallbackQuery', {
        callback_query_id: callback.id,
        text: 'You are not authorised to approve this application.',
        show_alert: true
      });

      return res.sendStatus(200);
    }

    const match =
      /^(accept|reject):(first|final):([a-f0-9-]{36})$/i
        .exec(callback.data || '');

    if (!match) {
      await telegram('answerCallbackQuery', {
        callback_query_id: callback.id,
        text: 'Invalid action.'
      });

      return res.sendStatus(200);
    }

    const [, decision, stage, id] = match;

    const expected =
      stage === 'first' ? 'pending' : 'verification_pending';

    const nextStatus =
      decision === 'reject'
        ? 'rejected'
        : stage === 'first'
          ? 'first_accepted'
          : 'accepted';

    const result = await pool.query(
      `UPDATE applications
       SET status = $1
       WHERE id = $2 AND status = $3
       RETURNING *`,
      [nextStatus, id, expected]
    );

    if (!result.rowCount) {
      await telegram('answerCallbackQuery', {
        callback_query_id: callback.id,
        text: 'This application has already been handled or is not at this stage.',
        show_alert: true
      });

      return res.sendStatus(200);
    }

    const item = result.rows[0];

    await telegram('answerCallbackQuery', {
      callback_query_id: callback.id,
      text: decision === 'accept' ? 'Accepted.' : 'Rejected.'
    });

    const stageLabel =
      stage === 'first' ? 'FIRST STAGE' : 'FINAL STAGE';

    const statusLabel =
      decision === 'reject'
        ? 'REJECTED'
        : stage === 'first'
          ? 'FIRST STAGE ACCEPTED'
          : 'APPLICATION ACCEPTED';

    await telegram('editMessageText', {
      chat_id: callback.message.chat.id,
      message_id: callback.message.message_id,
      text: `${stageLabel} — ${statusLabel}\n\n${customerSummary(item)}`
    });

    await notifyPromoter(
      item,
      `APPLICATION UPDATE — ${statusLabel}`
    );

    res.sendStatus(200);

  } catch (error) {
    console.error('Telegram webhook error:', error);
    res.sendStatus(200);
  }
});

// HEALTH CHECK

app.get('/health', async (req, res) => {
  try {
    await pool.query('SELECT 1');

    res.json({
      ok: true,
      database: 'connected'
    });

  } catch (error) {
    res.status(500).json({
      ok: false,
      database: 'disconnected'
    });
  }
});

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// START SERVER

initializeDatabase()
  .then(() => {
    app.listen(PORT, () => {
      console.log(`Server running on port ${PORT}`);
    });
  })
  .catch(error => {
    console.error('Database initialization failed:', error);
    process.exit(1);
  });
