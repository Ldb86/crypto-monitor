
require('dotenv').config();
const express = require('express');
const axios = require('axios');
const fs = require('fs');
const path = require('path');
const { EMA, MACD } = require('technicalindicators');

const app = express();
const PORT = process.env.PORT || 3000;

const TELEGRAM_TOKEN = (process.env.BOT_TOKENS || '').split(',').map(x => x.trim()).filter(Boolean);
const TELEGRAM_CHAT_ID = (process.env.CHAT_IDS || '').split(',').map(x => x.trim()).filter(Boolean);

if (!TELEGRAM_TOKEN.length || TELEGRAM_TOKEN.length !== TELEGRAM_CHAT_ID.length) {
  throw new Error('BOT_TOKENS e CHAT_IDS non configurati correttamente');
}

const STATE_FILE = path.join(__dirname, 'br-memory.json');

const coins = [
  'BTCUSDT', 'ETHUSDT', 'SOLUSDT',
  'BNBUSDT', 'UNIUSDT', 'XRPUSDT',
  'LTCUSDT', 'AAVEUSDT', 'SUIUSDT', 'ENAUSDT',
  'ONDOUSDT', 'DOGEUSDT', 'PEPEUSDT',
  'DOTUSDT', 'ATOMUSDT', 'HBARUSDT',
  'TIAUSDT', 'SHIBUSDT', 'ICPUSDT', 'BCHUSDT',
  'LINKUSDT', 'AVAXUSDT'
];

const coinEmojis = {
  BTCUSDT: '🟠', ETHUSDT: '⚫', SOLUSDT: '🌞',
  BNBUSDT: '🌈', UNIUSDT: '🟣', XRPUSDT: '🔵',
  LTCUSDT: '⚪', AAVEUSDT: '🔷', SUIUSDT: '🔹',
  ENAUSDT: '🟪', ONDOUSDT: '🟤', DOGEUSDT: '🐶',
  DOTUSDT: '⚪', ATOMUSDT: '🌌', HBARUSDT: '🚀',
  TIAUSDT: '🟡', SHIBUSDT: '🐕', PEPEUSDT: '🐸',
  ICPUSDT: '🌪', BCHUSDT: '⭐️', LINKUSDT: '⚡️',
  AVAXUSDT: '🔥'
};

const intervals = ['5m', '1h', '2h', '4h', '6h', '12h', '1d', '1w'];

const intervalMap = {
  '5m': '5', '1h': '60', '2h': '120',
  '4h': '240', '6h': '360', '12h': '720',
  '1d': 'D', '1w': 'W'
};

const INTERVAL_MS = {
  '5m': 5 * 60 * 1000,
  '1h': 3600000,
  '2h': 7200000,
  '4h': 14400000,
  '6h': 21600000,
  '12h': 43200000,
  '1d': 86400000,
  '1w': 604800000
};

const FIVE_MINUTES = 300000;
const LOOKBACK = 20;
const PIVOT_LEFT = 2;
const PIVOT_RIGHT = 2;
const SETUP_MAX_AGE = 30 * 24 * 60 * 60 * 1000;

// ──────────────── STATO ────────────────

function createInitialState() {
  const result = {};

  coins.forEach(c => {
    result[c] = {};

    intervals.forEach(tf => {
      result[c][tf] = {
        macd: null,
        lastDirection: null,
        lastProcessedCandleTime: null,
        activeBreakout: null
      };
    });
  });

  return result;
}

function loadState() {
  const initial = createInitialState();

  try {
    if (!fs.existsSync(STATE_FILE)) return initial;

    const saved = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));

    coins.forEach(c => {
      intervals.forEach(tf => {
        if (saved[c] && saved[c][tf]) {
          initial[c][tf] = {
            ...initial[c][tf],
            ...saved[c][tf]
          };
        }
      });
    });

    console.log('💾 Memoria BR recuperata correttamente');

  } catch (err) {
    console.error('Errore caricamento memoria:', err.message);
  }

  return initial;
}

const lastSignals = loadState();

function saveState() {
  try {
    const temp = STATE_FILE + '.tmp';

    fs.writeFileSync(temp, JSON.stringify(lastSignals, null, 2));
    fs.renameSync(temp, STATE_FILE);

  } catch (err) {
    console.error('Errore salvataggio memoria:', err.message);
  }
}

function now() {
  return `[${new Date().toLocaleTimeString()}]`;
}

// ──────────────── SERVER ────────────────

app.get('/', (req, res) => {
  res.send('✅ MARADONA BRAIN - BR attivo');
});

app.listen(PORT, () => {
  console.log(`🚀 Server in ascolto sulla porta ${PORT}`);
});

// ──────────────── TELEGRAM ────────────────

async function sendTelegramMessage(msg, symbol, interval) {
  let allSent = true;

  for (let i = 0; i < TELEGRAM_TOKEN.length; i++) {
    try {
      const url = `https://api.telegram.org/bot${TELEGRAM_TOKEN[i]}/sendMessage`;

      await axios.post(url, {
        chat_id: TELEGRAM_CHAT_ID[i],
        text: `🧠 *BOT: MARADONA BRAIN (chat.BR.js)*\n\n${msg}`,
        parse_mode: 'Markdown'
      }, { timeout: 15000 });

      console.log(`${now()} 📬 Telegram ${symbol}[${interval}] Bot ${i + 1}`);

    } catch (err) {
      allSent = false;
      console.error(`${now()} ❌ Telegram error:`, err.message);
    }
  }

  return allSent;
}

// ──────────────── BYBIT DATA ────────────────

async function fetchKlines(symbol, interval, limit = 300, start, end) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const params = {
        category: 'spot',
        symbol,
        interval: intervalMap[interval],
        limit
      };

      if (start !== undefined) params.start = start;
      if (end !== undefined) params.end = end;

      const res = await axios.get(
        'https://api.bybit.com/v5/market/kline',
        { params, timeout: 20000 }
      );

      if (res.data.retCode !== 0) {
        throw new Error(res.data.retMsg);
      }

      return res.data.result.list.map(k => ({
        time: Number(k[0]),
        open: +k[1],
        high: +k[2],
        low: +k[3],
        close: +k[4],
        volume: +k[5]
      })).sort((a, b) => a.time - b.time);

    } catch (err) {
      console.warn(`${now()} ⚠️ fetchKlines ${symbol}[${interval}] ${attempt}/3: ${err.message}`);

      if (attempt === 3) return [];

      await new Promise(r => setTimeout(r, 1500));
    }
  }

  return [];
}

// Recupero storico delle candele 5M.

async function fetch5mHistory(symbol, startTime) {
  const result = [];
  const nowTime = Date.now();

  let cursor = startTime;
  const chunkSize = FIVE_MINUTES * 999;

  while (cursor < nowTime) {
    const end = Math.min(cursor + chunkSize, nowTime);

    const chunk = await fetchKlines(
      symbol,
      '5m',
      1000,
      cursor,
      end
    );

    if (!chunk.length) break;

    result.push(...chunk);

    const lastTime = chunk[chunk.length - 1].time;
    const nextCursor = lastTime + FIVE_MINUTES;

    if (nextCursor <= cursor) break;

    cursor = nextCursor;

    if (chunk.length < 2) break;
  }

  const unique = new Map();

  result.forEach(c => unique.set(c.time, c));

  return [...unique.values()].sort((a, b) => a.time - b.time);

// ──────────────── HELPERS ────────────────

function formatPrice(p) {
  if (!Number.isFinite(p)) return 'N/A';
  if (p < 0.01) return p.toFixed(9);
  if (p < 1) return p.toFixed(4);
  return p.toFixed(2);
}

function getRangeBox(klines, lookback = LOOKBACK) {
  if (klines.length <= lookback) {
    return { high: NaN, low: NaN, size: NaN };
  }

  const slice = klines.slice(-(lookback + 1), -1);

  const high = Math.max(...slice.map(k => k.high));
  const low = Math.min(...slice.map(k => k.low));

  return {
    high,
    low,
    size: high - low
  };
}

// ──────────────── FIBONACCI ────────────────

function getFibLevels(rangeBox, direction) {
  const ratios = [
    { label: '38,2%', ratio: 0.382 },
    { label: '50%', ratio: 0.5 },
    { label: '61,8%', ratio: 0.618 },
    { label: '78,6%', ratio: 0.786 }
  ];

  return ratios.map(item => ({
    label: item.label,
    ratio: item.ratio,

    price: direction === 'short'
      ? rangeBox.low + rangeBox.size * item.ratio
      : rangeBox.high - rangeBox.size * item.ratio,

    touched: false,
    touchedAt: null
  }));
}

// ──────────────── PIVOT 5M ────────────────

// Un pivot viene confermato dopo due candele successive.

function getConfirmedPivot(candles, index) {
  const pivotIndex = index - PIVOT_RIGHT;

  if (pivotIndex < PIVOT_LEFT) return null;

  const candidate = candles[pivotIndex];

  const before = candles.slice(
    pivotIndex - PIVOT_LEFT,
    pivotIndex
  );

  const after = candles.slice(
    pivotIndex + 1,
    pivotIndex + PIVOT_RIGHT + 1
  );

  const neighbours = [...before, ...after];

  const isHigh = neighbours.every(c =>
    candidate.high > c.high
  );

  const isLow = neighbours.every(c =>
    candidate.low < c.low
  );

  return {
    high: isHigh ? candidate.high : null,
    low: isLow ? candidate.low : null,
    time: candidate.time
  };
}

// ──────────────── ANALISI BREAKOUT ────────────────

async function analyze(symbol, interval) {
  const klines = await fetchKlines(symbol, interval, 300);

  if (klines.length < 205) return;

  // Esclude la candela ancora aperta.
  const closedKlines = klines.slice(0, -1);
  const closedCandle = closedKlines.at(-1);

  if (!closedCandle) return;

  const state = lastSignals[symbol][interval];

  if (state.lastProcessedCandleTime === closedCandle.time) return;

  const prices = closedKlines.map(k => k.close);

  const ema12 = EMA.calculate({
    period: 12,
    values: prices
  }).at(-1);

  const ema26 = EMA.calculate({
    period: 26,
    values: prices
  }).at(-1);

  const ema50 = EMA.calculate({
    period: 50,
    values: prices
  }).at(-1);

  const ema200 = EMA.calculate({
    period: 200,
    values: prices
  }).at(-1);

  const macdVals = MACD.calculate({
    values: prices,
    fastPeriod: 26,
    slowPeriod: 50,
    signalPeriod: 9
  });

  if (macdVals.length < 2) return;

  const lastMacd = macdVals.at(-1);
  const prevMacd = macdVals.at(-2);

  const crossover =
    prevMacd.MACD < prevMacd.signal &&
    lastMacd.MACD > lastMacd.signal
      ? 'bullish'
      : prevMacd.MACD > prevMacd.signal &&
        lastMacd.MACD < lastMacd.signal
        ? 'bearish'
        : null;

  if (crossover) {
    state.macd = crossover;

    console.log(
      `${now()} ⚡ ${symbol}[${interval}] MACD ${crossover}`
    );
  }

  const rangeBox = getRangeBox(closedKlines);

  if (!Number.isFinite(rangeBox.size) || rangeBox.size <= 0) {
    return;
  }

  const lastPrice = closedCandle.close;

  const breakout =
    lastPrice > rangeBox.high ? 'up' :
    lastPrice < rangeBox.low ? 'down' : null;

  state.lastProcessedCandleTime = closedCandle.time;

  if (!breakout) {
    saveState();
    return;
  }

  const direction = breakout === 'up' ? 'long' : 'short';

  if (state.lastDirection === direction) {
    saveState();
    return;
  }

  const fibLevels = getFibLevels(rangeBox, direction);

  const setup = {
    direction,
    interval,
    breakoutPrice: lastPrice,

    candleStartTime: closedCandle.time,
    candleCloseTime: closedCandle.time + INTERVAL_MS[interval],

    detectedAt: Date.now(),

    rangeBox: { ...rangeBox },
    fibLevels,

    breakout5mTime: null,
    lastProcessed5mCandleTime: null,

    retestNotified: false,
    retestLevel: null,
    retestPrice: null,
    retestTime: null,

    phase: 'waiting_retest',

    lastPivotHigh: null,
    lastPivotLow: null,

    firstNotificationSent: false
  };

  state.lastDirection = direction;
  state.activeBreakout = setup;

  saveState();

  console.log(
    `${now()} 🚀 ${symbol}[${interval}] BREAKOUT ${direction.toUpperCase()}`
  );

  const sent = await sendSignal(
    symbol,
    interval,
    lastPrice,
    rangeBox,
    ema12,
    ema26,
    ema50,
    ema200,
    direction,
    fibLevels
  );

  if (sent) {
    setup.firstNotificationSent = true;
    saveState();
  }
}

// ──────────────── PRIMA NOTIFICA ────────────────

async function sendSignal(
  symbol,
  interval,
  lastPrice,
  rangeBox,
  ema12,
  ema26,
  ema50,
  ema200,
  direction,
  fibLevels
) {
  const emoji = coinEmojis[symbol] || '🔸';

  const tp = direction === 'long'
    ? lastPrice + rangeBox.size
    : lastPrice - rangeBox.size;

  const sl = direction === 'long'
    ? lastPrice - rangeBox.size * 0.5
    : lastPrice + rangeBox.size * 0.5;

  const msg = `
🚀 ${emoji} *BREAKOUT RANGE BOX* su *${symbol}* [${interval}]

${direction === 'long' ? '🟢 LONG' : '🔴 SHORT'}

Prezzo breakout: $${formatPrice(lastPrice)}

📦 *RANGE BOX - 20 CANDELE*
• High: $${formatPrice(rangeBox.high)}
• Low: $${formatPrice(rangeBox.low)}
• Size: $${formatPrice(rangeBox.size)}

🎯 *ZONA OPERATIVA FIBONACCI*
${fibLevels.map(f =>
    `• ${f.label}: $${formatPrice(f.price)}`
  ).join('\n')}

📈 *EMA*
• EMA12: $${formatPrice(ema12)}
• EMA26: $${formatPrice(ema26)}
• EMA50: $${formatPrice(ema50)}
• EMA200: $${formatPrice(ema200)}

🎯 TP indicativo: $${formatPrice(tp)}
🛑 SL indicativo: $${formatPrice(sl)}

🔎 Monitoraggio retest e inversione CHoCH 5M attivo.

⚠️ Livelli indicativi, non segnali automatici di ingresso.
`.trim();

  return await sendTelegramMessage(msg, symbol, interval);
}

}
