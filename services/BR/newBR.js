
require('dotenv').config();
const express = require('express');
const axios = require('axios');
const { EMA, MACD } = require('technicalindicators');

const app = express();
const PORT = process.env.PORT || 3000;

const TELEGRAM_TOKEN = (process.env.BOT_TOKENS || '').split(',').map(x => x.trim()).filter(Boolean);
const TELEGRAM_CHAT_ID = (process.env.CHAT_IDS || '').split(',').map(x => x.trim()).filter(Boolean);

if (!TELEGRAM_TOKEN.length || TELEGRAM_TOKEN.length !== TELEGRAM_CHAT_ID.length) {
  throw new Error('BOT_TOKENS e CHAT_IDS devono contenere lo stesso numero di elementi.');
}

const coins = ['BTCUSDT', 'ETHUSDT', 'AAVEUSDT'];

const coinEmojis = {
  BTCUSDT: '🟠',
  ETHUSDT: '⚫',
  AAVEUSDT: '🔷'
};

// RANGE BOX: SOLO 15M E 30M
const breakoutIntervals = ['15m', '30m'];

const intervalMap = {
  '3m': '3',
  '5m': '5',
  '15m': '15',
  '30m': '30'
};

const CANDLE_DURATION = {
  '3m': 3 * 60 * 1000,
  '5m': 5 * 60 * 1000,
  '15m': 15 * 60 * 1000,
  '30m': 30 * 60 * 1000
};

const FIB_LEVELS = [0.236, 0.382, 0.50, 0.618, 0.70, 0.786];
const RETEST_TOLERANCE = 0.0015;

// PARAMETRI CAMBIO STRUTTURA 3M
const SWING_LEFT = 2;
const SWING_RIGHT = 2;

const lastSignals = {};
const structureStates = {};

coins.forEach(symbol => {
  lastSignals[symbol] = {};

  breakoutIntervals.forEach(tf => {
    lastSignals[symbol][tf] = {
      breakoutDone: false,
      lastDirection: null,
      lastClosedTime: null
    };
  });

  structureStates[symbol] = {
    lastClosedTime: null,
    lastSwingHigh: null,
    lastSwingLow: null,
    lastBrokenHigh: null,
    lastBrokenLow: null,
    trend: null
  };
});

const activeBreakouts = [];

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
  return CANDLE_DURATION[interval];
}

function getClosedKlines(klines, interval) {
  const duration = getCandleDuration(interval);
  if (!duration) return [];

  const currentTime = Date.now();

  return klines.filter(candle =>
    candle.time + duration <= currentTime
  );
}

// SERVER
app.get('/', (req, res) => {
  res.send('BOT BR-NEW attivo');
});

app.listen(PORT, () => {
  console.log(`🚀 Server in ascolto sulla porta ${PORT}`);
});

// TELEGRAM
async function sendTelegramMessage(msg, symbol, interval) {
  for (let i = 0; i < TELEGRAM_TOKEN.length; i++) {
    const url =
      `https://api.telegram.org/bot${TELEGRAM_TOKEN[i]}/sendMessage`;

    try {
      await axios.post(url, {
        chat_id: TELEGRAM_CHAT_ID[i],
        text: `🤖 *BOT: BR-NEW (newBR.js)*\n\n${msg}`,
        parse_mode: 'Markdown'
      });

      console.log(
        `${now()} 📬 Telegram inviato ${symbol}[${interval}] Bot ${i + 1}`
      );

    } catch (e) {
      console.error(`${now()} ❌ Telegram error:`, e.message);
    }
  }
}

// BYBIT DATA
async function fetchKlines(symbol, interval, limit = 300, retries = 3) {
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

      if (res.data.retCode !== 0) {
        throw new Error(res.data.retMsg || 'Errore API Bybit');
      }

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

// RANGE BOX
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

// FIBONACCI
function calculateFibZones(rangeBox, direction) {
  const zones = [];

  for (const fib of FIB_LEVELS) {
    const distance = rangeBox.size * fib;

    const price = direction === 'short'
      ? rangeBox.low + distance
      : rangeBox.high + distance;

    zones.push({
      fib,
      price,
      label: `${(fib * 100).toFixed(1)}%`
    });
  }

  return zones;
}

// NOTIFICA BREAKOUT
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

  const fibText = zones.map(z =>
    `• ${z.label}: $${formatPrice(z.price)}`
  ).join('\n');

  const msg = `
🚀 ${emoji} *BREAKOUT RANGE BOX CONFERMATO*

🪙 *${symbol}*
⏱ Timeframe: *${interval}*

${direction === 'long' ? '🟢 LONG' : '🔴 SHORT'}

📍 Prezzo chiusura:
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

// ANALISI BREAKOUT RANGE BOX 15M / 30M
async function analyzeBreakout(symbol, interval) {
  const rawKlines = await fetchKlines(symbol, interval, 300);
  const klines = getClosedKlines(rawKlines, interval);

  if (klines.length < 210) return;

  const state = lastSignals[symbol][interval];
  const candle = klines.at(-1);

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

  const rangeBox = getRangeBox(klines);

  if (!Number.isFinite(rangeBox.size) || rangeBox.size <= 0) return;

  const lastPrice = candle.close;

  const breakout =
    lastPrice > rangeBox.high ? 'up' :
    lastPrice < rangeBox.low ? 'down' :
    null;

  if (!breakout) {
    state.breakoutDone = false;
    return;
  }

  if (state.breakoutDone) return;

  const direction = breakout === 'up' ? 'long' : 'short';

  if (
    (direction === 'long' && state.lastDirection === 'long') ||
    (direction === 'short' && state.lastDirection === 'short')
  ) {
    return;
  }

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

// CAMBIO STRUTTURA 3M - BOS + CHoCH
function isPivotHigh(candles, index) {
  const pivot = candles[index];

  for (
    let i = index - SWING_LEFT;
    i <= index + SWING_RIGHT;
    i++
  ) {
    if (i !== index && candles[i].high >= pivot.high) {
      return false;
    }
  }

  return true;
}

function isPivotLow(candles, index) {
  const pivot = candles[index];

  for (
    let i = index - SWING_LEFT;
    i <= index + SWING_RIGHT;
    i++
  ) {
    if (i !== index && candles[i].low <= pivot.low) {
      return false;
    }
  }

  return true;
}

async function sendStructureSignal(
  symbol,
  candle,
  direction,
  structureType,
  brokenLevel
) {
  const emoji = coinEmojis[symbol] || '🔸';
  const isLong = direction === 'long';

  const msg = `
🔔 ${emoji} *CAMBIO STRUTTURA RILEVATO - 3M*

🪙 *${symbol}*

${isLong ? '🟢 ROTTURA RIALZISTA' : '🔴 ROTTURA RIBASSISTA'}

📌 Tipo struttura: *${structureType}*

📍 Livello swing rotto:
*$${formatPrice(brokenLevel)}*

💰 Chiusura candela:
*$${formatPrice(candle.close)}*

━━━━━━━━━━━━━━

${structureType === 'CHoCH'
  ? '⚠️ Possibile inversione della struttura precedente.'
  : '📈 Rottura nella direzione della struttura corrente.'}

Segnale confermato dalla chiusura della candela 3m.
`.trim();

  await sendTelegramMessage(msg, symbol, '3m');
}

async function analyzeStructure3m(symbol) {
  const rawKlines = await fetchKlines(symbol, '3m', 150);
  const klines = getClosedKlines(rawKlines, '3m');

  if (klines.length < SWING_LEFT + SWING_RIGHT + 3) return;

  const state = structureStates[symbol];
  const candle = klines.at(-1);

  if (state.lastClosedTime === candle.time) return;
  state.lastClosedTime = candle.time;

  const pivotIndex = klines.length - 1 - SWING_RIGHT;

  if (pivotIndex >= SWING_LEFT) {
    if (isPivotHigh(klines, pivotIndex)) {
      state.lastSwingHigh = klines[pivotIndex].high;
    }

    if (isPivotLow(klines, pivotIndex)) {
      state.lastSwingLow = klines[pivotIndex].low;
    }
  }

  const previous = klines.at(-2);

  let direction = null;
  let brokenLevel = null;
  let structureType = null;

  const brokeHigh =
    Number.isFinite(state.lastSwingHigh) &&
    previous.close <= state.lastSwingHigh &&
    candle.close > state.lastSwingHigh &&
    state.lastBrokenHigh !== state.lastSwingHigh;

  const brokeLow =
    Number.isFinite(state.lastSwingLow) &&
    previous.close >= state.lastSwingLow &&
    candle.close < state.lastSwingLow &&
    state.lastBrokenLow !== state.lastSwingLow;

  if (brokeHigh) {
    direction = 'long';
    brokenLevel = state.lastSwingHigh;

    structureType =
      state.trend === 'down' ? 'CHoCH' : 'BOS';

    state.lastBrokenHigh = state.lastSwingHigh;
    state.trend = 'up';

  } else if (brokeLow) {
    direction = 'short';
    brokenLevel = state.lastSwingLow;

    structureType =
      state.trend === 'up' ? 'CHoCH' : 'BOS';

    state.lastBrokenLow = state.lastSwingLow;
    state.trend = 'down';
  }

  if (!direction) return;

  console.log(
    `${now()} 🔔 ${structureType} 3m ${symbol} ${direction}`
  );

  await sendStructureSignal(
    symbol,
    candle,
    direction,
    structureType,
    brokenLevel
  );
}

// RETEST + INVERSIONE TIMEFRAME 5M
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

    if (candle.time <= setup.last5mChecked) continue;

    setup.last5mChecked = candle.time;

    const bullishReversal =
      candle.close > candle.open &&
      candle.close > previous.high;

    const bearishReversal =
      candle.close < candle.open &&
      candle.close < previous.low;

    for (let j = 0; j < setup.zones.length; j++) {
      const zone = setup.zones[j];

      if (setup.notifiedZones.includes(j)) continue;

      const tolerance = zone.price * RETEST_TOLERANCE;

      const touched =
        candle.low <= zone.price + tolerance &&
        candle.high >= zone.price - tolerance;

      if (!touched) continue;

      let confirmed = false;

      if (
        setup.direction === 'long' &&
        bullishReversal
      ) {
        confirmed = true;
      }

      if (
        setup.direction === 'short' &&
        bearishReversal
      ) {
        confirmed = true;
      }

      if (!confirmed) continue;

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

    if (
      setup.notifiedZones.length === setup.zones.length
    ) {
      console.log(
        `${now()} ✅ Monitoraggio completato ${setup.symbol}[${setup.interval}]`
      );

      activeBreakouts.splice(i, 1);
    }
  }
}

// LOOP PRINCIPALE
let running = false;

async function checkMarket() {
  if (running) return;

  running = true;

  try {
    console.log(`${now()} 🔍 Inizio scansione mercato`);

    for (const symbol of coins) {

      // CAMBIO STRUTTURA: CONTROLLO 3M
      try {
        await analyzeStructure3m(symbol);
      } catch (err) {
        console.error(
          `${now()} ❌ Analisi struttura ${symbol}[3m]: ${err.message}`
        );
      }

      // RANGE BOX: CONTROLLO 15M E 30M
      for (const tf of breakoutIntervals) {
        try {
          await analyzeBreakout(symbol, tf);
        } catch (err) {
          console.error(
            `${now()} ❌ Analisi breakout ${symbol}[${tf}]: ${err.message}`
          );
        }

        await new Promise(resolve =>
          setTimeout(resolve, 350)
        );
      }
    }

    // RETEST FIBONACCI: CONTROLLO 5M
    await checkRetests();

    console.log(
      `${now()} 📊 Scansione completata. Setup attivi: ${activeBreakouts.length}`
    );

  } catch (err) {
    console.error(
      `${now()} ❌ Errore generale:`,
      err.message
    );

  } finally {
    running = false;
  }
}

// AVVIO
checkMarket();

// Scansione ogni minuto.
// Ogni timeframe viene elaborato una sola volta
// quando la sua candela risulta chiusa.
setInterval(checkMarket, 60 * 1000);
