require('dotenv').config();
const fs = require('fs');
const path = require('path');
const express = require('express');
const nodemailer = require('nodemailer');

const app = express();
app.use(express.json());

const SHEET_CSV_URL = (process.env.SHEET_CSV_URL || '').trim();
const LOCAL_CSV_PATH = path.join(__dirname, 'partners.csv');
const FROM_EMAIL = (process.env.FROM_EMAIL || 'Orders@watchovers.com').trim();
const TEST_MODE = String(process.env.TEST_MODE || 'true').toLowerCase() === 'true';
const TEST_EMAIL = (process.env.TEST_EMAIL || 'jhanzla321@gmail.com').trim();
const CACHE_TTL_MS = 60 * 1000;

let cache = { loadedAt: 0, map: new Map() };

function parseCsvLine(line) {
  const result = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      result.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  result.push(current.trim());
  return result;
}

function buildMapFromCsvText(text) {
  const lines = text.split(/\r?\n/).filter(Boolean);
  const nextMap = new Map();
  for (let i = 1; i < lines.length; i++) {
    const [code, email] = parseCsvLine(lines[i]);
    if (code && email) {
      nextMap.set(code.toUpperCase(), email);
    }
  }
  return nextMap;
}

async function getDiscountMap() {
  const now = Date.now();
  if (now - cache.loadedAt < CACHE_TTL_MS && cache.map.size > 0) {
    return cache.map;
  }

  let csvText = '';
  if (/^https?:\/\//i.test(SHEET_CSV_URL)) {
    const res = await fetch(SHEET_CSV_URL);
    if (!res.ok) throw new Error(`Sheet fetch failed: ${res.status}`);
    csvText = await res.text();
  } else if (fs.existsSync(LOCAL_CSV_PATH)) {
    csvText = fs.readFileSync(LOCAL_CSV_PATH, 'utf8');
  } else {
    return cache.map;
  }

  const nextMap = buildMapFromCsvText(csvText);
  cache = { loadedAt: now, map: nextMap };
  return nextMap;
}

const transporter = nodemailer.createTransport({
  host: process.env.SMTP_HOST,
  port: Number(process.env.SMTP_PORT || 587),
  secure: Number(process.env.SMTP_PORT) === 465,
  auth: {
    user: process.env.SMTP_USER,
    pass: process.env.SMTP_PASS,
  },
});

function extractCodes(payload) {
  const codes = new Set();
  if (Array.isArray(payload?.discount_codes)) {
    for (const d of payload.discount_codes) {
      if (d?.code) codes.add(String(d.code).trim().toUpperCase());
    }
  }
  if (Array.isArray(payload?.discount_applications)) {
    for (const a of payload.discount_applications) {
      if (a?.code) codes.add(String(a.code).trim().toUpperCase());
    }
  }
  if (typeof payload?.discount_code === 'string' && payload.discount_code.trim()) {
    codes.add(payload.discount_code.trim().toUpperCase());
  }
  return [...codes];
}

app.get('/', (req, res) => {
  res.send('Server is running.');
});

app.post('/webhook/order', async (req, res) => {
  try {
    const codes = extractCodes(req.body);
    if (!codes.length) return res.status(200).send('OK');

    const map = await getDiscountMap();
    for (const code of codes) {
      const partnerEmail = map.get(code);
      if (!partnerEmail) continue;

      const recipient = TEST_MODE ? TEST_EMAIL : partnerEmail;
      if (!recipient) continue;

      await transporter.sendMail({
        from: `"WatchOvers Orders" <${FROM_EMAIL}>`,
        to: recipient,
        subject: TEST_MODE
          ? `[TEST -> ${partnerEmail}] Partner Order Copy - Code: ${code}`
          : `Partner Order Copy - Code: ${code}`,
        text: TEST_MODE
          ? `TEST MODE active. Intended partner: ${partnerEmail}. Code: ${code}`
          : `Order received using partner code ${code}.`,
      });
    }
    return res.status(200).send('OK');
  } catch (err) {
    console.error('Webhook error:', err.message);
    return res.status(200).send('OK');
  }
});

if (!process.env.VERCEL) {
  const PORT = process.env.PORT || 3000;
  app.listen(PORT, () => {
    console.log('Server running on port ' + PORT + ' | TEST_MODE=' + TEST_MODE);
  });
}

module.exports = app;
