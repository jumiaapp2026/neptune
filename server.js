require('dotenv').config();
const express = require('express');
const crypto = require('crypto');
const axios = require('axios');
const path = require('path');

const app = express();
app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const PORT = Number(process.env.PORT) || 3000;
const BASE_URL = (process.env.NEPTUNE_BASE_URL || 'https://api.neptunepay.co.ke').replace(/\/+$/, '');
const PUBLIC_KEY = process.env.NEPTUNE_PUBLIC_KEY;
const SECRET_KEY = process.env.NEPTUNE_SECRET_KEY;
const BOT_ACCESS_TOKEN = process.env.BOT_ACCESS_TOKEN || '';
const RATE_LIMIT_MS = Math.max(5000, Number(process.env.RATE_LIMIT_MS) || 5000);

const RANDOM_DESCRIPTIONS = [
  'OrderPayment',
  'InvoiceSettle',
  'ServicePay',
  'AccountTopup',
  'SubFee',
  'RetailBuy',
  'BookingPay',
  'StoreOrder',
];

function log(level, message, meta = {}) {
  const entry = {
    ts: new Date().toISOString(),
    level,
    message,
    ...meta,
  };
  const line = JSON.stringify(entry);
  if (level === 'ERROR') {
    console.error(line);
  } else {
    console.log(line);
  }
}

function normalizeKenyanPhone(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  if (/^254[17]\d{8}$/.test(digits)) return digits;
  if (/^0[17]\d{8}$/.test(digits)) return '254' + digits.slice(1);
  if (/^[17]\d{8}$/.test(digits)) return '254' + digits;
  throw new Error(`Invalid Kenyan phone number: "${phone}"`);
}

// Always returns a clean, 12-character uppercase alphanumeric reference
function generateReference(input, attemptId) {
  const cleaned = String(input || '')
    .trim()
    .replace(/[^A-Za-z0-9]/g, '')
    .toUpperCase();

  if (cleaned.length >= 12) return cleaned.slice(0, 12);

  // Pad short or empty inputs with hex from attemptId so total length is exactly 12
  const pad = String(attemptId || crypto.randomUUID())
    .replace(/[^A-Za-z0-9]/g, '')
    .toUpperCase();
  return (cleaned + pad).slice(0, 12);
}

// Generates a strict alphanumeric description (no spaces/punctuation)
function pickDescription(input, randomize = false) {
  if (!randomize) {
    const cleaned = String(input || '')
      .trim()
      .replace(/[^A-Za-z0-9]/g, '')
      .slice(0, 32);
    if (cleaned) return cleaned;
  }

  const base = RANDOM_DESCRIPTIONS[crypto.randomInt(RANDOM_DESCRIPTIONS.length)];
  const suffix = crypto.randomBytes(2).toString('hex').toUpperCase();
  return `${base}${suffix}`;
}

function signPayload({ timestamp, nonce, rawBody, secretKey }) {
  return crypto
    .createHmac('sha256', secretKey)
    .update(`${timestamp}.${nonce}.${rawBody}`)
    .digest('hex');
}

async function sendStkPush({ attemptId, phone, amount, reference, description }) {
  if (!PUBLIC_KEY || !SECRET_KEY) {
    throw new Error('Missing NEPTUNE_PUBLIC_KEY or NEPTUNE_SECRET_KEY environment variables');
  }

  const normalizedPhone = normalizeKenyanPhone(phone);
  const normalizedAmount = Number(amount);
  if (!Number.isFinite(normalizedAmount) || normalizedAmount <= 0) {
    throw new Error(`Invalid amount: ${amount}`);
  }

  const timestamp = Math.floor(Date.now() / 1000).toString();
  const nonce = crypto.randomUUID();
  const body = {
    phone: normalizedPhone,
    amount: normalizedAmount,
    reference: generateReference(reference, attemptId),
    description: pickDescription(description, false),
  };

  const rawBody = JSON.stringify(body);
  const signature = signPayload({ timestamp, nonce, rawBody, secretKey: SECRET_KEY });

  const { data } = await axios.post(`${BASE_URL}/api/v1/payments/stk-push`, rawBody, {
    timeout: 15000,
    headers: {
      'Content-Type': 'application/json',
      'x-public-key': PUBLIC_KEY,
      'x-timestamp': timestamp,
      'x-nonce': nonce,
      'x-signature': signature,
      'Idempotency-Key': `attempt-${attemptId}`,
    },
  });

  return { normalizedPhone, body, data };
}

function tokensMatch(provided, expected) {
  const a = Buffer.from(String(provided || ''), 'utf8');
  const b = Buffer.from(String(expected || ''), 'utf8');
  if (a.length === 0 || a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function requireAuth(req, res, next) {
  if (!BOT_ACCESS_TOKEN) return next();
  const token = req.headers['x-bot-token'] || '';
  if (!tokensMatch(token, BOT_ACCESS_TOKEN)) {
    log('WARN', 'Unauthorized access attempt to API', { ip: req.ip, path: req.path });
    return res.status(401).json({ error: 'Invalid or missing access token' });
  }
  next();
}

const queue = [];
const history = [];
let isProcessing = false;
let lastSentAt = 0;

function pushHistory(item) {
  history.unshift(item);
  if (history.length > 200) history.pop();
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function processQueue() {
  if (isProcessing) return;
  isProcessing = true;

  log('INFO', 'Queue processor started', { queued: queue.length, rateLimitMs: RATE_LIMIT_MS });

  while (queue.length > 0) {
    const job = queue.shift();

    const elapsed = Date.now() - lastSentAt;
    if (lastSentAt > 0 && elapsed < RATE_LIMIT_MS) {
      const waitMs = RATE_LIMIT_MS - elapsed;
      log('INFO', `Rate limit active: waiting ${waitMs}ms before next STK push`, {
        nextAttemptId: job.attemptId,
        phone: job.phone,
        remainingInQueue: queue.length + 1,
      });
      await sleep(waitMs);
    }

    job.status = 'sending';
    job.startedAt = new Date().toISOString();
    log('INFO', 'Sending STK push request', {
      attemptId: job.attemptId,
      phone: job.phone,
      amount: job.amount,
      reference: job.reference,
      description: job.description,
      remainingInQueue: queue.length,
    });

    try {
      lastSentAt = Date.now();
      const { normalizedPhone, body, data } = await sendStkPush(job);
      job.phone = normalizedPhone;
      job.reference = body.reference;
      job.description = body.description;
      job.status = 'sent';
      job.completedAt = new Date().toISOString();
      job.response = data;

      log('INFO', 'STK push sent successfully', {
        attemptId: job.attemptId,
        phone: job.phone,
        reference: job.reference,
        paymentId: data?.paymentId || null,
        providerStatus: data?.status || null,
        message: data?.message || null,
      });
    } catch (err) {
      const httpStatus = err.response?.status || null;
      const providerError = err.response?.data || null;
      job.status = 'failed';
      job.completedAt = new Date().toISOString();
      job.error = providerError?.message || providerError?.error || err.message;
      job.httpStatus = httpStatus;

      log('ERROR', 'STK push failed', {
        attemptId: job.attemptId,
        phone: job.phone,
        amount: job.amount,
        reference: job.reference,
        httpStatus,
        error: err.message,
        providerError,
      });
    }

    pushHistory(job);
  }

  isProcessing = false;
  log('INFO', 'Queue empty. Processor idle.');
}

app.get('/api/meta', (req, res) => {
  res.json({
    authRequired: Boolean(BOT_ACCESS_TOKEN),
    configured: Boolean(PUBLIC_KEY && SECRET_KEY),
    rateLimitMs: RATE_LIMIT_MS,
  });
});

app.get('/health', (req, res) => {
  res.json({
    ok: true,
    configured: Boolean(PUBLIC_KEY && SECRET_KEY),
    rateLimitMs: RATE_LIMIT_MS,
    queueLength: queue.length,
    isProcessing,
    timestamp: new Date().toISOString(),
  });
});

app.post('/api/queue', requireAuth, (req, res) => {
  const { phones, amount, reference, description, randomizeDescription } = req.body || {};

  if (!Array.isArray(phones) || phones.length === 0) {
    return res.status(400).json({ error: 'Provide at least one phone number.' });
  }
  const numericAmount = Number(amount);
  if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
    return res.status(400).json({ error: 'Amount must be a positive number.' });
  }

  const accepted = [];
  const rejected = [];

  for (const raw of phones) {
    const trimmed = String(raw || '').trim();
    if (!trimmed) continue;
    try {
      const normalized = normalizeKenyanPhone(trimmed);
      const attemptId = crypto.randomUUID();
      const job = {
        attemptId,
        phone: normalized,
        amount: numericAmount,
        reference: generateReference(reference, attemptId),
        description: pickDescription(description, Boolean(randomizeDescription)),
        status: 'queued',
        queuedAt: new Date().toISOString(),
      };
      queue.push(job);
      accepted.push(job);
    } catch (err) {
      rejected.push({ input: trimmed, reason: err.message });
    }
  }

  log('INFO', 'Batch enqueued', {
    acceptedCount: accepted.length,
    rejectedCount: rejected.length,
    totalQueueLength: queue.length,
    amount: numericAmount,
    randomizeDescription: Boolean(randomizeDescription),
  });

  if (rejected.length > 0) {
    log('WARN', 'Some phone numbers were rejected during validation', { rejected });
  }

  if (accepted.length > 0) {
    processQueue().catch((err) => {
      log('ERROR', 'Unhandled queue processor error', { error: err.message, stack: err.stack });
    });
  }

  res.status(202).json({
    acceptedCount: accepted.length,
    rejected,
    queueLength: queue.length,
    rateLimitMs: RATE_LIMIT_MS,
  });
});

app.get('/api/status', requireAuth, (req, res) => {
  res.json({
    rateLimitMs: RATE_LIMIT_MS,
    isProcessing,
    queueLength: queue.length,
    queue,
    history: history.slice(0, 50),
    configured: Boolean(PUBLIC_KEY && SECRET_KEY),
  });
});

app.post('/api/queue/clear', requireAuth, (req, res) => {
  const cleared = queue.length;
  queue.length = 0;
  log('INFO', 'Queue cleared manually', { clearedCount: cleared });
  res.json({ cleared });
});

app.listen(PORT, () => {
  log('INFO', `STK Push Bot server started on port ${PORT}`, {
    baseUrl: BASE_URL,
    rateLimitMs: RATE_LIMIT_MS,
    credentialsConfigured: Boolean(PUBLIC_KEY && SECRET_KEY),
    authEnabled: Boolean(BOT_ACCESS_TOKEN),
  });
});
