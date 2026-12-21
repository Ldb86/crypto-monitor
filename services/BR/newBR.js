
require('dotenv').config();
const express = require('express');
const axios = require('axios');
const { EMA, MACD } = require('technicalindicators');

const app = express();
const PORT = process.env.PORT || 3000;

const TELEGRAM_TOKEN = (process.env.BOT_TOKENS || '').split(',').filter(Boolean);
const TELEGRAM_CHAT_ID = (process.env.CHAT_IDS || '').split(',').filter(Boolean);

if (!TELEGRAM_TOKEN.length || TELEGRAM_TOKEN.length !== TELEGRAM_CHAT_ID.length) {
  throw new Error('BOT_TOKENS e CHAT_IDS devono contenere lo stesso numero di elementi.');
}

const coins = [
  'BTCUSDT', 'ETHUSDT', 'SOLUSDT',
  'BNBUSDT', 'UNIUSDT', 'XRPUSDT',
  'LTCUSDT', 'AAVEUSDT', 'SUIUSDT', 'ENAUSDT',
  'ONDOUSDT', 'DOGEUSDT', 'PEPEUSDT',
  'DOTUSDT', 'ATOMUSDT', 'HBARUSDT',
  'TIAUSDT', 'SHIBUSDT', 'ICPUSDT',
  'BCHUSDT', 'LINKUSDT', 'AVAXUSDT'
];

const coinEmojis = {
  BTCUSDT: '🟠', ETHUSDT: '⚫', SOLUSDT: '🌞',
  BNBUSDT: '🌈', UNIUSDT: '🟣', XRPUSDT: '🔵',
  LTCUSDT: '⚪', AAVEUSDT: '🔷', SUIUSDT: '🔹',
  ENAUSDT: '🟪', ONDOUSDT: '🟤', DOGEUSDT: '🐶',
  DOTUSDT: '⚪', ATOMUSDT: '🌌', HBARUSDT: '🚀',
  TIAUSDT: '🟡', SHIBUSDT: '🐕', PEPEUSDT: '🐸',
  ICPUSDT: '🌪', BCHUSDT: '⭐️',
  LINKUSDT: '⚡️', AVAXUSDT: '🔥'
};

const intervals = ['1h', '2h', '4h', '6h', '12h', '1d', '1w'];

const intervalMap = {
  '5m': '5',
  '1h': '60',
  '2h': '120',
  '4h': '240',
  '6h': '360',
  '12h': '720',
  '1d': 'D',
  '1w': 'W'
};

// ─────────────────────────────
// CONFIGURAZIONE
// ─────────────────────────────

const FIB_LEVELS = [0.38, 0.50, 0.618];

// Tolleranza sul retest: 0.15% del prezzo del livello
const RETEST_TOLERANCE = 0.0015;

// ─────────────────────────────
// STATO
// ─────────────────────────────

const lastSignals = {};

coins.forEach(symbol => {
  lastSignals[symbol] = {};

  intervals.forEach(tf => {
    lastSignals[symbol][tf] = {
      breakoutDone: false,
      lastDirection: null,
      lastClosedTime: null
    };
  });
});

// Breakout ancora da monitorare sul timeframe 5M
const activeBreakouts = [];

// ─────────────────────────────
// UTILITY
// ─────────────────────────────

function now() {
  return `[${new Date().toLocaleTimeString()}]`;
}

function formatPrice(p) {
  if (!Number.isFinite(p)) return 'N/A';

  if (p < 0.01) return p.toFixed(9);
  if (p < 1) return p.toFixed(4);

  return p.toFixed(2);
}

function getCandleDuration(interval) {
  const durations = {
    '5m': 5 * 60 * 1000,
    '1h': 60 * 60 * 1000,
    '2h': 2 * 60 * 60 * 1000,
    '4h': 4 * 60 * 60 * 1000,
    '6h': 6 * 60 * 60 * 1000,
    '12h': 12 * 60 * 60 * 1000,
    '1d': 24 * 60 * 60 * 1000,
    '1w': 7 * 24 * 60 * 60 * 1000
  };

  return durations[interval];
}

function getClosedKlines(klines, interval) {
  const duration = getCandleDuration(interval);
  const currentTime = Date.now();

  return klines.filter(candle => {
    return candle.time + duration <= currentTime;
  });
}

// ─────────────────────────────
// SERVER
// ─────────────────────────────

app.get('/', (req, res) => {
  res.send('✅ MACD + Range Box + Fibonacci Retest Bot attivo');
});

app.listen(PORT, () => {
  console.log(`🚀 Server in ascolto sulla porta ${PORT}`);
});

// ─────────────────────────────
// TELEGRAM
// ─────────────────────────────

async function sendTelegramMessage(msg, symbol, interval) {

  for (let i = 0; i < TELEGRAM_TOKEN.length; i++) {

    const url =
      `https://api.telegram.org/bot${TELEGRAM_TOKEN[i].trim()}/sendMessage`;

    try {

      await axios.post(url, {
        chat_id: TELEGRAM_CHAT_ID[i].trim(),
        text: `🤖 *BOT: BR-NEW (newBR.js)*\n\n${msg}`,
        parse_mode: 'Markdown'
      });

      console.log(
        `${now()} 📬 Telegram inviato ${symbol}[${interval}] Bot ${i + 1}`
      );

    } catch (e) {

      console.error(
        `${now()} ❌ Telegram error:`,
        e.message
      );

    }
  }
}

// ─────────────────────────────
// BYBIT DATA
// ─────────────────────────────

async function fetchKlines(
  symbol,
  interval,
  limit = 300,
  retries = 3
) {

  for (let attempt = 1; attempt <= retries; attempt++) {

    try {

      const res = await axios.get(
        'https://api.bybit.com/v5/market/kline',
        {
          params: {
            category: 'spot',
            symbol,
            interval: intervalMap[interval],
            limit
          },
          timeout: 20000
        }
      );

      return res.data.result.list.reverse().map(k => ({
        time: Number(k[0]),
        open: Number(k[1]),
        high: Number(k[2]),
        low: Number(k[3]),
        close: Number(k[4]),
        volume: Number(k[5])
      }));

    } catch (err) {

      console.warn(
        `${now()} ⚠️ ${symbol}[${interval}] tentativo ${attempt}: ${err.message}`
      );

      if (attempt === retries) return [];

      await new Promise(resolve => setTimeout(resolve, 1500));
    }
  }

  return [];
}

// ─────────────────────────────
// RANGE BOX
// ─────────────────────────────

function getRangeBox(klines, lookback = 20) {

  if (klines.length < lookback + 1) {
    return {
      high: NaN,
      low: NaN,
      size: NaN
    };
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

// ─────────────────────────────
// CALCOLO FIBONACCI
// ─────────────────────────────

function calculateFibZones(rangeBox, direction) {

  const zones = [];

  for (const fib of FIB_LEVELS) {

    const distance = rangeBox.size * fib;

    let price;

    if (direction === 'short') {

      // SHORT: minimo box + distanza Fibonacci
      price = rangeBox.low + distance;

    } else {

      // LONG: massimo box + distanza Fibonacci
      price = rangeBox.high + distance;

    }

    zones.push({
      fib,
      price,
      label: `${(fib * 100).toFixed(1)}%`
    });
  }

  return zones;
}

// ─────────────────────────────
// MESSAGGIO BREAKOUT
// ─────────────────────────────

async function sendBreakoutSignal(
  symbol,
  interval,
  candle,
  rangeBox,
  emas,
  direction
) {

  const emoji = coinEmojis[symbol] || '🔸';

  const zones = calculateFibZones(rangeBox, direction);

  const boxSize = rangeBox.size;

  const tp = direction === 'long'
    ? candle.close + boxSize
    : candle.close - boxSize;

  const sl = direction === 'long'
    ? candle.close - boxSize * 0.5
    : candle.close + boxSize * 0.5;

  const fibText = zones.map((z, i) => {
    return `• ${z.label}: $${formatPrice(z.price)}`;
  }).join('\n');

  const msg = `
🚀 ${emoji} *BREAKOUT RANGE BOX CONFERMATO*

🪙 *${symbol}*
⏱ Timeframe: *${interval}*

${direction === 'long' ? '🟢 LONG' : '🔴 SHORT'}

📍 Prezzo chiusura BR:
*$${formatPrice(candle.close)}*

📦 *RANGE BOX - 20 CANDELE*

• Massimo: $${formatPrice(rangeBox.high)}
• Minimo: $${formatPrice(rangeBox.low)}
• Dimensione: $${formatPrice(boxSize)}

━━━━━━━━━━━━━━

🎯 *ZONA OPERATIVA FIBONACCI*

${fibText}

━━━━━━━━━━━━━━

📈 *EMA*

• EMA 12: $${formatPrice(emas.ema12)}
• EMA 26: $${formatPrice(emas.ema26)}
• EMA 50: $${formatPrice(emas.ema50)}
• EMA 200: $${formatPrice(emas.ema200)}

━━━━━━━━━━━━━━

🎯 TP: $${formatPrice(tp)}
🛑 SL: $${formatPrice(sl)}

🔎 *MONITORAGGIO RETEST 5M ATTIVATO*

Il bot monitorerà i livelli Fibonacci sul timeframe 5 minuti.

Attenderà il contatto con un livello e una conferma di inversione prima di inviare la seconda notifica.

⚠️ Non rischiare più dell'1-3% del capitale totale.
`.trim();

  await sendTelegramMessage(msg, symbol, interval);

  // Memorizza il breakout per il monitoraggio 5M
  activeBreakouts.push({

    symbol,
    interval,
    direction,

    breakoutPrice: candle.close,
    breakoutTime: candle.time,

    rangeHigh: rangeBox.high,
    rangeLow: rangeBox.low,
    rangeSize: rangeBox.size,

    zones,

    notifiedZones: [],

    last5mChecked: 0,

    createdAt: Date.now()

  });

  console.log(
    `${now()} 🧠 Breakout memorizzato: ${symbol}[${interval}] ${direction}`
  );
}

// ─────────────────────────────
// ANALISI BREAKOUT
// ─────────────────────────────

async function analyze(symbol, interval) {

  const rawKlines = await fetchKlines(symbol, interval, 300);

  const klines = getClosedKlines(rawKlines, interval);

  if (klines.length < 210) return;

  const state = lastSignals[symbol][interval];

  const candle = klines.at(-1);

  // Evita di analizzare due volte la stessa candela
  if (state.lastClosedTime === candle.time) return;

  state.lastClosedTime = candle.time;

  const prices = klines.map(k => k.close);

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

  // Manteniamo il calcolo MACD originale
  const macdVals = MACD.calculate({
    values: prices,
    fastPeriod: 26,
    slowPeriod: 50,
    signalPeriod: 9,
    SimpleMAOscillator: false,
    SimpleMASignal: false
  });

  if (macdVals.length >= 2) {

    const previous = macdVals.at(-2);
    const current = macdVals.at(-1);

    if (
      previous.MACD !== undefined &&
      previous.signal !== undefined &&
      current.MACD !== undefined &&
      current.signal !== undefined
    ) {

      const crossover =
        previous.MACD < previous.signal &&
        current.MACD > current.signal ? 'bullish' :

        previous.MACD > previous.signal &&
        current.MACD < current.signal ? 'bearish' :

        null;

      if (crossover) {
        console.log(
          `${now()} ⚡ MACD ${crossover} ${symbol}[${interval}]`
        );
      }
    }
  }

  // Range Box delle 20 candele precedenti
  const rangeBox = getRangeBox(klines);

  if (!Number.isFinite(rangeBox.size) || rangeBox.size <= 0) return;

  const lastPrice = candle.close;

  const breakout =
    lastPrice > rangeBox.high ? 'up' :

    lastPrice < rangeBox.low ? 'down' :

    null;

  // Reset quando la candela chiude dentro il box
  if (
    lastPrice <= rangeBox.high &&
    lastPrice >= rangeBox.low
  ) {

    state.breakoutDone = false;

    return;
  }

  if (!breakout || state.breakoutDone) return;

  const direction = breakout === 'up' ? 'long' : 'short';

  if (
    (direction === 'long' && state.lastDirection === 'long') ||
    (direction === 'short' && state.lastDirection === 'short')
  ) {
    return;
  }

  // Memorizza il breakout
  state.breakoutDone = true;
  state.lastDirection = direction;

  console.log(
    `${now()} 🚀 BREAKOUT CHIUSO ${symbol}[${interval}] ${direction}`
  );

  await sendBreakoutSignal(
    symbol,
    interval,
    candle,
    rangeBox,
    {
      ema12,
      ema26,
      ema50,
      ema200
    },
    direction
  );
}

// ─────────────────────────────
// RETEST + INVERSIONE TIMEFRAME 5M
// ─────────────────────────────

async function checkRetests() {

  for (let i = activeBreakouts.length - 1; i >= 0; i--) {

    const setup = activeBreakouts[i];

    const klines = await fetchKlines(
      setup.symbol,
      '5m',
      10
    );

    const closed = getClosedKlines(klines, '5m');

    if (closed.length < 2) continue;

    const previous = closed.at(-2);
    const candle = closed.at(-1);

    // Non controllare due volte la stessa candela 5M
    if (candle.time <= setup.last5mChecked) continue;

    setup.last5mChecked = candle.time;

    // Controllo inversione
    const bullishReversal =
      candle.close > candle.open &&
      candle.close > previous.high;

    const bearishReversal =
      candle.close < candle.open &&
      candle.close < previous.low;

    // Cerca il contatto con uno dei tre livelli Fibonacci
    for (let j = 0; j < setup.zones.length; j++) {

      const zone = setup.zones[j];

      // Evita notifiche duplicate sullo stesso livello
      if (setup.notifiedZones.includes(j)) continue;

      const tolerance = zone.price * RETEST_TOLERANCE;

      const touched =
        candle.low <= zone.price + tolerance &&
        candle.high >= zone.price - tolerance;

      if (!touched) continue;

      let confirmed = false;

      if (setup.direction === 'long' && bullishReversal) {
        confirmed = true;
      }

      if (setup.direction === 'short' && bearishReversal) {
        confirmed = true;
      }

      if (!confirmed) continue;

      // Segna il livello come già notificato
      setup.notifiedZones.push(j);

      const emoji = coinEmojis[setup.symbol] || '🔸';

      const msg = `
🎯 ${emoji} *RETEST FIBONACCI CONFERMATO*

🪙 *${setup.symbol}*

📊 Breakout originale: *${setup.interval}*
⏱ Conferma inversione: *5 MINUTI*

${setup.direction === 'long' ? '🟢 LONG' : '🔴 SHORT'}

━━━━━━━━━━━━━━

📦 *RANGE BOX ORIGINALE*

• Massimo: $${formatPrice(setup.rangeHigh)}
• Minimo: $${formatPrice(setup.rangeLow)}
• Dimensione: $${formatPrice(setup.rangeSize)}

━━━━━━━━━━━━━━

🎯 *LIVELLO FIBONACCI RAGGIUNTO*

• Livello: *${zone.label}*
• Prezzo zona: *$${formatPrice(zone.price)}*

━━━━━━━━━━━━━━

📍 *CONFERMA TIMEFRAME 5M*

• Prezzo attuale: $${formatPrice(candle.close)}
• Massimo candela: $${formatPrice(candle.high)}
• Minimo candela: $${formatPrice(candle.low)}

${setup.direction === 'long'
  ? '🟢 Inversione rialzista confermata'
  : '🔴 Inversione ribassista confermata'}

━━━━━━━━━━━━━━

⚡ *BREAKOUT + RETEST + INVERSIONE 5M*

Il livello Fibonacci ha ricevuto una conferma di inversione sul timeframe 5 minuti.

⚠️ Segnale operativo da valutare, non garanzia di continuazione del movimento.
`.trim();

      console.log(
        `${now()} 🎯 RETEST CONFERMATO ${setup.symbol} ${zone.label}`
      );

      await sendTelegramMessage(
        msg,
        setup.symbol,
        '5m'
      );
    }

    // Quando tutti e tre i livelli sono stati notificati,
    // il setup non necessita più di monitoraggio.
    if (setup.notifiedZones.length === setup.zones.length) {

      console.log(
        `${now()} ✅ Monitoraggio completato ${setup.symbol}[${setup.interval}]`
      );

      activeBreakouts.splice(i, 1);
    }
  }
}

// ─────────────────────────────
// LOOP PRINCIPALE
// ─────────────────────────────

let running = false;

async function checkMarket() {

  if (running) return;

  running = true;

  try {

    console.log(`${now()} 🔍 Inizio scansione mercato`);

    for (const symbol of coins) {

      for (const tf of intervals) {

        try {

          await analyze(symbol, tf);

        } catch (err) {

          console.error(
            `${now()} ❌ Analisi ${symbol}[${tf}]: ${err.message}`
          );

        }

        await new Promise(resolve => setTimeout(resolve, 350));
      }
    }

    // Dopo la scansione dei timeframe principali
    // controlla i retest su 5 minuti
    await checkRetests();

    console.log(
      `${now()} 📊 Scansione completata. Setup attivi: ${activeBreakouts.length}`
    );

  } catch (err) {

    console.error(`${now()} ❌ Errore generale:`, err.message);

  } finally {

    running = false;
  }
}

// Prima scansione
checkMarket();

// Scansione ogni minuto
setInterval(checkMarket, 60 * 1000);
