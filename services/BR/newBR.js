

require('dotenv').config();
const express = require('express');
const axios = require('axios');
const fs = require('fs');
const path = require('path');
const { EMA, MACD } = require('technicalindicators');

const app = express();
const PORT = process.env.PORT || 3000;
const TELEGRAM_TOKEN = process.env.BOT_TOKENS.split(',');
const TELEGRAM_CHAT_ID = process.env.CHAT_IDS.split(',');
const STATE_FILE = process.env.BR_STATE_FILE
  ? path.resolve(process.env.BR_STATE_FILE)
  : path.join(__dirname, 'br-state.json');
const PIVOT_LENGTH = 2;
const SETUP_TTL_DAYS = Number(process.env.BR_SETUP_TTL_DAYS || 7);
const SETUP_TTL_MS = SETUP_TTL_DAYS * 24 * 60 * 60 * 1000;

if (!Number.isFinite(SETUP_TTL_DAYS) || SETUP_TTL_DAYS <= 0) {
  throw new Error('BR_SETUP_TTL_DAYS deve essere un numero positivo');
}

const coins = [
  'BTCUSDT', 'ETHUSDT', 'AAVEUSDT'
];

const coinEmojis = {
  BTCUSDT: '🟠', ETHUSDT: '⚫', AAVEUSDT: '🔷'
};

const breakoutIntervals = ['1h', '2h', '4h', '6h', '12h', '1d', '1w'];
const confirmationIntervals = ['15m', '30m'];
const intervalMap = {
  '15m': '15', '30m': '30',
  '1h': '60', '2h': '120', '4h': '240',
  '6h': '360', '12h': '720', '1d': 'D', '1w': 'W'
};

// ──────────────── STATO ────────────────
const lastSignals = {};
coins.forEach(c => {
  lastSignals[c] = {};
  breakoutIntervals.forEach(tf => {
    lastSignals[c][tf] = {
      macd: null,
      lastDirection: null,
      lastProcessedCandleTime: null,
      activeBreakout: null
    };
  });
});

function loadState(defaultState) {
  if (!fs.existsSync(STATE_FILE)) return defaultState;

  const persisted = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  for (const [symbol, timeframes] of Object.entries(defaultState)) {
    if (!persisted[symbol] || typeof persisted[symbol] !== 'object') continue;
    for (const [timeframe, state] of Object.entries(timeframes)) {
      const savedState = persisted[symbol][timeframe];
      if (savedState && typeof savedState === 'object') {
        Object.assign(state, savedState);
      }
    }
  }
  return defaultState;
}

function saveState(state) {
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
  const temporaryFile = `${STATE_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(temporaryFile, JSON.stringify(state, null, 2));
  fs.renameSync(temporaryFile, STATE_FILE);
}

loadState(lastSignals);
for (const symbol of coins) {
  for (const interval of breakoutIntervals) {
    const setup = lastSignals[symbol][interval].activeBreakout;
    if (!setup) continue;
    setup.status ||= 'active';
    setup.confirmationState ||= {};
    for (const confirmationInterval of confirmationIntervals) {
      setup.confirmationState[confirmationInterval] ||= createConfirmationState();
    }
    setup.breakoutNotified ??= true;
  }
}

let isChecking = false;

function now() {
  const d = new Date();
  return `[${d.toLocaleTimeString()}]`;
}

// ──────────────── SERVER ────────────────
app.get('/', (req, res) => res.send('✅ MACD + Breakout Bot attivo'));
app.listen(PORT, () => console.log(`🚀 Server in ascolto sulla porta ${PORT}`));

// ──────────────── TELEGRAM ────────────────
async function sendTelegramMessage(msg, symbol, interval) {
  for (let i = 0; i < TELEGRAM_TOKEN.length; i++) {
    const url = `https://api.telegram.org/bot${TELEGRAM_TOKEN[i].trim()}/sendMessage`;
    try {
      await axios.post(url, {
        chat_id: TELEGRAM_CHAT_ID[i].trim(),
        text: `🤖 *BOT: BR-NEW (newBR.js)*\n\n${msg}`,
        parse_mode: 'Markdown'
      });
      console.log(`${now()} 📬 Telegram inviato su ${symbol}[${interval}] ➡️ Bot ${i + 1}`);
    } catch (e) {
      console.error(`${now()} ❌ Telegram error:`, e.message);
    }
  }
}

// ──────────────── BYBIT DATA ────────────────
async function fetchKlines(symbol, interval, limit = 300, retries = 3, timeRange = {}) {
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const res = await axios.get('https://api.bybit.com/v5/market/kline', {
        params: { category: 'spot', symbol, interval: intervalMap[interval], limit, ...timeRange },
        timeout: 20000 // ⏱️ aumentato da 10s a 20s
      });

      return res.data.result.list.reverse().map(k => ({
        time: Number(k[0]),
        open: +k[1],
        high: +k[2],
        low: +k[3],
        close: +k[4],
        volume: +k[5]
      }));
    } catch (err) {
      console.warn(`${now()} ⚠️ fetchKlines ${symbol}[${interval}] tentativo ${attempt}/${retries} fallito: ${err.message}`);
      if (attempt === retries) {
        console.error(`${now()} ❌ fetchKlines ${symbol}[${interval}] errore definitivo dopo ${retries} tentativi.`);
        return [];
      }
      await new Promise(r => setTimeout(r, 1500)); // 🕒 attesa tra i retry
    }
  }
}

async function fetchIntervalHistory(symbol, interval, startTime, endTime) {
  const candles = [];
  let pageEnd = endTime;

  while (pageEnd >= startTime) {
    const page = await fetchKlines(symbol, interval, 1000, 3, {
      start: startTime,
      end: pageEnd
    });
    if (page.length === 0) break;

    const inRange = page.filter(candle => candle.time >= startTime && candle.time <= pageEnd);
    if (inRange.length === 0) break;
    candles.push(...inRange);

    const firstTime = inRange[0].time;
    if (firstTime <= startTime || page.length < 1000) break;
    pageEnd = firstTime - 1;
  }

  return [...new Map(candles.map(candle => [candle.time, candle])).values()]
    .sort((a, b) => a.time - b.time);
}

// ──────────────── HELPERS ────────────────
function formatPrice(p) {
  if (!p || isNaN(p)) return 'N/A';
  if (p < 0.01) return p.toFixed(9);
  if (p < 1) return p.toFixed(4);
  return p.toFixed(2);
}

function getRangeBox(klines, lookback = 20) {
  if (klines.length <= lookback + 1) return { high: NaN, low: NaN, size: NaN };
  const slice = klines.slice(-(lookback + 1), -1);
  const highs = slice.map(k => k.high);
  const lows = slice.map(k => k.low);
  const high = Math.max(...highs);
  const low = Math.min(...lows);
  return { high, low, size: high - low };
}

function getFibLevels(rangeBox, direction) {
  const ratios = [
    { label: '38,2%', ratio: 0.382 },
    { label: '50%', ratio: 0.5 },
    { label: '61,8%', ratio: 0.618 },
    { label: '78,6%', ratio: 0.786 }
  ];

  return ratios.map(({ label, ratio }) => ({
    label,
    price: direction === 'long'
      ? rangeBox.high - rangeBox.size * ratio
      : rangeBox.low + rangeBox.size * ratio
  }));
}

function getIntervalMilliseconds(interval) {
  if (interval === '1d') return 24 * 60 * 60 * 1000;
  if (interval === '1w') return 7 * 24 * 60 * 60 * 1000;
  const match = /^(\d+)(m|h)$/.exec(interval);
  if (!match) throw new Error(`Timeframe non supportato: ${interval}`);
  return Number(match[1]) * (match[2] === 'm' ? 60 * 1000 : 60 * 60 * 1000);
}

function createStructureState() {
  return {
    lastPivotHigh: null,
    lastPivotLow: null,
    chochReference: null,
    reversalPivotTime: null
  };
}

function createConfirmationState() {
  return {
    levelsReached: {},
    structure: {},
    chochStructure: createStructureState(),
    lastProcessedCandleTime: null
  };
}

function createSetup({ symbol, interval, direction, breakoutCandle, rangeBox }) {
  const fibLevels = getFibLevels(rangeBox, direction);
  return {
    id: `${symbol}-${interval}-${breakoutCandle.time}-${direction}`,
    direction,
    interval,
    breakoutPrice: breakoutCandle.close,
    breakoutCandleTime: breakoutCandle.time,
    detectedAt: breakoutCandle.time + getIntervalMilliseconds(interval),
    rangeBox: { ...rangeBox },
    fibLevels,
    confirmationState: Object.fromEntries(
      confirmationIntervals.map(confirmationInterval => [
        confirmationInterval,
        createConfirmationState()
      ])
    ),
    breakoutNotified: false,
    retestNotified: false,
    status: 'active'
  };
}

function findConfirmedPivot(candles, index) {
  const pivotIndex = index - PIVOT_LENGTH;
  if (pivotIndex < PIVOT_LENGTH) return null;

  const candidate = candles[pivotIndex];
  const neighbours = [
    ...candles.slice(pivotIndex - PIVOT_LENGTH, pivotIndex),
    ...candles.slice(pivotIndex + 1, index + 1)
  ];
  const isHigh = neighbours.every(candle => candidate.high > candle.high);
  const isLow = neighbours.every(candle => candidate.low < candle.low);

  return {
    high: isHigh ? { price: candidate.high, time: candidate.time } : null,
    low: isLow ? { price: candidate.low, time: candidate.time } : null
  };
}

function processClosedConfirmationCandles(setup, candles, confirmationInterval, now = Date.now()) {
  if (setup.status !== 'active') return null;
  if (now - setup.detectedAt >= SETUP_TTL_MS) {
    setup.status = 'expired';
    return null;
  }

  const intervalMs = getIntervalMilliseconds(confirmationInterval);
  setup.confirmationState ||= {};
  const confirmationState = setup.confirmationState[confirmationInterval] ||=
    createConfirmationState();

  for (let index = 0; index < candles.length; index++) {
    const candle = candles[index];
    if (candle.time + intervalMs > now) continue;
    if (
      confirmationState.lastProcessedCandleTime !== null &&
      candle.time <= confirmationState.lastProcessedCandleTime
    ) continue;
    if (candle.time + intervalMs <= setup.detectedAt) {
      confirmationState.lastProcessedCandleTime = candle.time;
      continue;
    }

    const candleCloseTime = candle.time + intervalMs;
    const invalidated = setup.direction === 'long'
      ? candle.close < setup.rangeBox.low
      : candle.close > setup.rangeBox.high;
    if (invalidated) {
      setup.status = 'invalidated';
      confirmationState.lastProcessedCandleTime = candle.time;
      return null;
    }

    for (const level of setup.fibLevels) {
      if (candle.low <= level.price && candle.high >= level.price) {
        confirmationState.levelsReached[level.label] ||= {
          price: level.price,
          time: candle.time,
          confirmedAt: candleCloseTime
        };
      }
    }

    const pivot = findConfirmedPivot(candles, index);
    if (pivot) {
      const chochStructure = confirmationState.chochStructure;
      if (pivot.high && pivot.high.time >= setup.detectedAt) {
        if (
          setup.direction === 'short' &&
          chochStructure.lastPivotLow &&
          pivot.high.time > chochStructure.lastPivotLow.time
        ) {
          chochStructure.chochReference = chochStructure.lastPivotLow;
          chochStructure.reversalPivotTime = pivot.high.time;
        }
        chochStructure.lastPivotHigh = pivot.high;
      }
      if (pivot.low && pivot.low.time >= setup.detectedAt) {
        if (
          setup.direction === 'long' &&
          chochStructure.lastPivotHigh &&
          pivot.low.time > chochStructure.lastPivotHigh.time
        ) {
          chochStructure.chochReference = chochStructure.lastPivotHigh;
          chochStructure.reversalPivotTime = pivot.low.time;
        }
        chochStructure.lastPivotLow = pivot.low;
      }

      for (const level of setup.fibLevels) {
        const reached = confirmationState.levelsReached[level.label];
        if (!reached) continue;

        const structure = confirmationState.structure[level.label] ||=
          createStructureState();
        if (pivot.high && pivot.high.time >= reached.confirmedAt) {
          if (setup.direction === 'short' && structure.lastPivotLow) {
            structure.chochReference = structure.lastPivotLow;
            structure.reversalPivotTime = pivot.high.time;
          }
          structure.lastPivotHigh = pivot.high;
        }
        if (pivot.low && pivot.low.time >= reached.confirmedAt) {
          if (setup.direction === 'long' && structure.lastPivotHigh) {
            structure.chochReference = structure.lastPivotHigh;
            structure.reversalPivotTime = pivot.low.time;
          }
          structure.lastPivotLow = pivot.low;
        }
      }
    }

    for (const level of setup.fibLevels) {
      const reached = confirmationState.levelsReached[level.label];
      if (!reached) continue;
      const structure = confirmationState.structure[level.label] ||=
        createStructureState();
      const chochConfirmed = structure.chochReference &&
        structure.reversalPivotTime !== null &&
        candle.time > structure.reversalPivotTime &&
        (setup.direction === 'short'
          ? candle.close < structure.chochReference.price
          : candle.close > structure.chochReference.price);
      if (chochConfirmed) {
        setup.retestNotified = true;
        setup.status = 'confirmed';
        confirmationState.lastProcessedCandleTime = candle.time;
        return {
          type: 'fib-and-choch',
          confirmationInterval,
          level,
          contact: reached,
          candle,
          chochReference: structure.chochReference
        };
      }
    }

    const chochStructure = confirmationState.chochStructure;
    const standaloneChochConfirmed = chochStructure.chochReference &&
      chochStructure.reversalPivotTime !== null &&
      candle.time > chochStructure.reversalPivotTime &&
      (setup.direction === 'short'
        ? candle.close < chochStructure.chochReference.price
        : candle.close > chochStructure.chochReference.price);
    if (standaloneChochConfirmed) {
      const reachedLevels = setup.fibLevels
        .filter(level => confirmationState.levelsReached[level.label])
        .map(level => ({
          ...level,
          contact: confirmationState.levelsReached[level.label]
        }));
      setup.retestNotified = true;
      setup.status = 'confirmed';
      confirmationState.lastProcessedCandleTime = candle.time;
      return {
        type: reachedLevels.length > 0 ? 'fib-and-choch' : 'choch-only',
        confirmationInterval,
        levels: reachedLevels,
        candle,
        chochReference: chochStructure.chochReference
      };
    }

    confirmationState.lastProcessedCandleTime = candle.time;
  }

  return null;
}

// ──────────────── ANALISI ────────────────
async function analyze(symbol, interval) {
  const klines = await fetchKlines(symbol, interval, 300);
  if (klines.length < 60) return;

  const closedKlines = klines.slice(0, -1);
  const closedCandle = closedKlines.at(-1);
  if (!closedCandle) return;

  const state = lastSignals[symbol][interval];
  if (state.lastProcessedCandleTime === closedCandle.time) return;
  state.lastProcessedCandleTime = closedCandle.time;
  saveState(lastSignals);

  if (
    state.activeBreakout?.status === 'active' &&
    Date.now() - state.activeBreakout.detectedAt >= SETUP_TTL_MS
  ) {
    state.activeBreakout.status = 'expired';
    saveState(lastSignals);
  }

  const prices = closedKlines.map(k => k.close);
  const ema12 = EMA.calculate({ period: 12, values: prices }).at(-1);
  const ema26 = EMA.calculate({ period: 26, values: prices }).at(-1);
  const ema50 = EMA.calculate({ period: 50, values: prices }).at(-1);
  const ema200 = EMA.calculate({ period: 200, values: prices }).at(-1);

  const macdVals = MACD.calculate({
    values: prices, fastPeriod: 26, slowPeriod: 50, signalPeriod: 9
  });
  if (macdVals.length < 2) return;

  const lastMacd = macdVals.at(-1);
  const prevMacd = macdVals.at(-2);
  const crossover =
    prevMacd.MACD < prevMacd.signal && lastMacd.MACD > lastMacd.signal ? 'bullish' :
    prevMacd.MACD > prevMacd.signal && lastMacd.MACD < lastMacd.signal ? 'bearish' :
    null;

  if (crossover) {
    console.log(`${now()} ⚡ ${symbol}[${interval}] MACD ${crossover} rilevato`);
  }

  const lastPrice = closedCandle.close;
  const rangeBox = getRangeBox(closedKlines);
  if (!Number.isFinite(rangeBox.size) || rangeBox.size <= 0) return;

  const breakout =
    lastPrice > rangeBox.high ? 'up' :
    lastPrice < rangeBox.low ? 'down' : null;

  // Aggiorna MACD
  if (crossover) state.macd = crossover;

  // La rottura viene confermata solo alla chiusura della candela del timeframe.
  const direction = breakout === 'up' ? 'long' : 'short';
  const hasActiveSetup = state.activeBreakout?.status === 'active';
  if (breakout && (!hasActiveSetup || state.activeBreakout.direction !== direction)) {
    state.lastDirection = direction;
    state.activeBreakout = createSetup({
      symbol,
      interval,
      direction,
      breakoutCandle: closedCandle,
      rangeBox
    });
    state.activeBreakout.breakoutNotified = true;
    saveState(lastSignals);

    console.log(`${now()} 🚀 ${symbol}[${interval}] breakout ${breakout} → ${direction.toUpperCase()}`);

    await sendSignal(
      symbol, interval, lastPrice, rangeBox, ema12, ema26, ema50, ema200,
      direction, state.activeBreakout.fibLevels
    );
  }
}

// ──────────────── INVIO MESSAGGIO ────────────────
async function sendSignal(symbol, interval, lastPrice, rangeBox, ema12, ema26, ema50, ema200, direction, fibLevels) {
  const emoji = coinEmojis[symbol] || '🔸';
  const isShortTF = interval === '15m' || interval === '30m';
  const boxSize = isNaN(rangeBox.size) || rangeBox.size <= 0 ? lastPrice * 0.01 : rangeBox.size;
  const tp = direction === 'long' ? lastPrice + boxSize : lastPrice - boxSize;
  const sl = direction === 'long' ? lastPrice - boxSize * 0.5 : lastPrice + boxSize * 0.5;

  const msg = `
✋ ${emoji} *BREAKOUT Range Box* su *${symbol}* [${interval}]
${direction === 'long' ? '🟢 LONG formazione' : '🔴 SHORT formazione'} | Prezzo: $${formatPrice(lastPrice)} *(BR)*

📦 Box (ultime 20 candele)
• High: $${formatPrice(rangeBox.high)}
• Low:  $${formatPrice(rangeBox.low)}
• Size: $${formatPrice(rangeBox.size)}

🎯 Zona operativa (Fibonacci)
• 38,2%: $${formatPrice(fibLevels[0].price)}
• 50%:   $${formatPrice(fibLevels[1].price)}
• 61,8%: $${formatPrice(fibLevels[2].price)}
• 78,6% (controllo): $${formatPrice(fibLevels[3].price)}

📈 EMA:
• 12:  $${formatPrice(ema12)}
• 26:  $${formatPrice(ema26)}
• 50:  $${formatPrice(ema50)}
• 200: $${formatPrice(ema200)}

🎯 TP: $${formatPrice(tp)}
🛑 SL: $${formatPrice(sl)}


${isShortTF ? '⚠️' : ''} *Non rischiare più dell\'1–3% del tuo capitale totale*
`.trim();

  await sendTelegramMessage(msg, symbol, interval);
}

async function monitorRetests(symbol) {
  const activeSetups = breakoutIntervals
    .map(interval => ({ interval, setup: lastSignals[symbol][interval].activeBreakout }))
    .filter(({ setup }) => setup && setup.status === 'active');
  if (activeSetups.length === 0) return;

  const currentTime = Date.now();
  for (const { setup } of activeSetups) {
    if (currentTime - setup.detectedAt >= SETUP_TTL_MS) {
      setup.status = 'expired';
      console.log(`${now()} ⌛ Setup BR ${symbol}[${setup.interval}] scaduto`);
    }
  }
  const unexpiredSetups = activeSetups.filter(({ setup }) => setup.status === 'active');
  if (unexpiredSetups.length === 0) {
    saveState(lastSignals);
    return;
  }

  for (const confirmationInterval of confirmationIntervals) {
    const intervalMs = getIntervalMilliseconds(confirmationInterval);
    const startTime = Math.min(...unexpiredSetups.map(({ setup }) => {
      const progress = setup.confirmationState?.[confirmationInterval];
      return progress?.lastProcessedCandleTime === null || !progress?.lastProcessedCandleTime
        ? setup.detectedAt - 2 * intervalMs
        : progress.lastProcessedCandleTime - 2 * intervalMs;
    }));
    const candles = await fetchIntervalHistory(
      symbol, confirmationInterval, startTime, currentTime
    );
    if (candles.length === 0) continue;

    for (const { interval, setup } of unexpiredSetups) {
      if (setup.status !== 'active') continue;
      const confirmation = processClosedConfirmationCandles(
        setup, candles, confirmationInterval, currentTime
      );
      if (setup.status === 'invalidated') {
        console.log(`${now()} ⛔ Setup BR ${symbol}[${interval}] invalidato`);
      }
      saveState(lastSignals);
      if (!confirmation) continue;

      const emoji = coinEmojis[symbol] || '🔸';
      const hasFibRetest = confirmation.type === 'fib-and-choch';
      const fibDetails = confirmation.level
        ? `• Livello Fibonacci ritestato: ${confirmation.level.label} — $${formatPrice(confirmation.level.price)}
• Prezzo contatto Fib: $${formatPrice(confirmation.contact.price)}`
        : confirmation.levels?.length
          ? `• Livelli Fibonacci ritestati: ${confirmation.levels.map(({ label, price }) => `${label} — $${formatPrice(price)}`).join(', ')}`
          : '• Retest Fibonacci: non rilevato (CHoCH autonomo)';
      const msg = `
🔄 ${emoji} *${hasFibRetest ? `Retest Fibonacci + CHoCH ${confirmationInterval}` : `Inversione CHoCH ${confirmationInterval}`}* su *${symbol}*
Breakout ${setup.direction.toUpperCase()} del timeframe [${setup.interval}]
• Prezzo breakout memorizzato: $${formatPrice(setup.breakoutPrice)}
${fibDetails}
• Candela ${confirmationInterval} di conferma chiusa alle: ${new Date(confirmation.candle.time + intervalMs).toLocaleString()}
• Open: $${formatPrice(confirmation.candle.open)}
• High: $${formatPrice(confirmation.candle.high)}
• Low: $${formatPrice(confirmation.candle.low)}
• Close: $${formatPrice(confirmation.candle.close)}
• Cambio struttura confermato: chiusura ${setup.direction === 'short' ? 'sotto' : 'sopra'} $${formatPrice(confirmation.chochReference.price)}
`.trim();

      await sendTelegramMessage(msg, symbol, `${interval} setup ${confirmationInterval} confirm`);
    }
  }
}

// ──────────────── LOOP ────────────────
async function checkMarket() {
  if (isChecking) return;
  isChecking = true;
  try {
    for (const c of coins) {
      for (const tf of breakoutIntervals) {
        await analyze(c, tf);
        await new Promise(r => setTimeout(r, 350));
      }
      await monitorRetests(c);
    }
  } finally {
    isChecking = false;
  }
}

setInterval(checkMarket, 60 * 1000);
