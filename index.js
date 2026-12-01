require('dotenv').config();
const fs = require('fs');
const path = require('path');
const express = require('express');

const app = express();
app.use(express.json());

const SHEET_CSV_URL = (process.env.SHEET_CSV_URL || '').trim();
const LOCAL_CSV_PATH = path.join(__dirname, 'partners.csv');
const TENANT_ID = (process.env.TENANT_ID || '').trim();
const CLIENT_ID = (process.env.CLIENT_ID || '').trim();
const CLIENT_SECRET = (process.env.CLIENT_SECRET || '').trim();
const SENDER_EMAIL = (process.env.SENDER_EMAIL || process.env.FROM_EMAIL || 'support@watchovers.com').trim();
const TEST_MODE = String(process.env.TEST_MODE || 'true').toLowerCase() === 'true';
const TEST_EMAIL = (process.env.TEST_EMAIL || 'jhanzla321@gmail.com').trim();
const CACHE_TTL_MS = 60 * 1000;

let cache = { loadedAt: 0, map: new Map() };
let tokenCache = { token: '', expiresAt: 0 };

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

async function getGraphAccessToken() {
  const now = Date.now();
  if (tokenCache.token && now < tokenCache.expiresAt - 60 * 1000) {
    return tokenCache.token;
  }

  if (!TENANT_ID || !CLIENT_ID || !CLIENT_SECRET) {
    throw new Error('Missing TENANT_ID, CLIENT_ID, or CLIENT_SECRET in environment.');
  }

  const tokenUrl = `https://login.microsoftonline.com/${encodeURIComponent(TENANT_ID)}/oauth2/v2.0/token`;
  const body = new URLSearchParams({
    client_id: CLIENT_ID,
    client_secret: CLIENT_SECRET,
    scope: 'https://graph.microsoft.com/.default',
    grant_type: 'client_credentials',
  });

  const res = await fetch(tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Graph token error (${res.status}): ${errText}`);
  }

  const data = await res.json();
  const expiresInSec = Number(data.expires_in || 3600);
  tokenCache = {
    token: data.access_token,
    expiresAt: now + expiresInSec * 1000,
  };
  return tokenCache.token;
}

async function sendGraphMail({ sender = SENDER_EMAIL, to, subject, text }) {
  const accessToken = await getGraphAccessToken();
  const url = `https://graph.microsoft.com/v1.0/users/${encodeURIComponent(sender)}/sendMail`;

  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      message: {
        subject,
        body: {
          contentType: 'Text',
          content: text,
        },
        toRecipients: [
          {
            emailAddress: { address: to },
          },
        ],
      },
      saveToSentItems: true,
    }),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Graph sendMail error (${res.status}): ${errText}`);
  }
}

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

      await sendGraphMail({
        sender: SENDER_EMAIL,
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
