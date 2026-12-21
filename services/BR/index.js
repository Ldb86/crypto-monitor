
require('dotenv').config();

const express = require('express');
const axios = require('axios');
const { EMA, MACD } = require('technicalindicators');

const app = express();
const PORT = process.env.PORT || 3000;

const TELEGRAM_TOKEN = (process.env.BOT_TOKENS || '')
  .split(',')
  .map(t => t.trim())
  .filter(Boolean);

const TELEGRAM_CHAT_ID = (process.env.CHAT_IDS || '')
  .split(',')
  .map(t => t.trim())
  .filter(Boolean);

if (
  TELEGRAM_TOKEN.length === 0 ||
  TELEGRAM_TOKEN.length !== TELEGRAM_CHAT_ID.length
) {
  throw new Error(
    'Controlla BOT_TOKENS e CHAT_IDS nel file .env: devono avere lo stesso numero di elementi.'
  );
}

// ────────────────────────────────
// CRIPTOVALUTE
// ────────────────────────────────

const coins = [
  'BTCUSDT', 'ETHUSDT', 'SOLUSDT',
  'BNBUSDT', 'XRPUSDT', 'AAVEUSDT', 'SUIUSDT', 'ENAUSDT',
  'DOGEUSDT', 'ATOMUSDT', 'AVAXUSDT'
];

const coinEmojis = {
  BTCUSDT: '🟠', ETHUSDT: '⚫', SOLUSDT: '🌞', BNBUSDT: '🌈', 
  XRPUSDT: '🔵', AAVEUSDT: '🔷', SUIUSDT: '🔹', ENAUSDT: '🟪',
  DOGEUSDT: '🐶', ATOMUSDT: '🌌', 
  AVAXUSDT:'🔥'
};

// ────────────────────────────────
// TIMEFRAME
// ────────────────────────────────

const intervals = ['5m', '2h', '4h', '6h', '12h', '1d', '1w'];
const intervalMap = {
  '5m': '5', '2h': '120',
  '4h': '240', '6h': '360', '12h': '720', '1d': 'D', '1w': 'W'
};

// Durata effettiva di ogni candela in millisecondi
const intervalDuration = {
  '5m': 5 * 60 * 1000,
  '2h': 2 * 60 * 60 * 1000,
  '4h': 4 * 60 * 60 * 1000,
  '6h': 6 * 60 * 60 * 1000,
  '12h': 12 * 60 * 60 * 1000,
  '1d': 24 * 60 * 60 * 1000,
  '1w': 7 * 24 * 60 * 60 * 1000
};

// ────────────────────────────────
// STATO
// ────────────────────────────────

const lastSignals = {};

coins.forEach(c => {

  lastSignals[c] = {};

  intervals.forEach(tf => {

    lastSignals[c][tf] = {
      macd: null,
      breakoutDone: false,
      lastDirection: null,

      // Memorizza l'ultima candela già analizzata
      lastAnalyzedCandle: null
    };

  });

});

// ────────────────────────────────
// ORARIO
// ────────────────────────────────

function now() {

  const d = new Date();

  return `[${d.toLocaleTimeString()}]`;

}

// ────────────────────────────────
// SERVER
// ────────────────────────────────

app.get('/', (req, res) => {

  res.send('✅ MACD + Breakout Range Box Bot attivo - Solo candele chiuse');

});

app.listen(PORT, () => {

  console.log(`🚀 Server in ascolto sulla porta ${PORT}`);

});

// ────────────────────────────────
// TELEGRAM
// ────────────────────────────────

async function sendTelegramMessage(msg, symbol, interval) {

  for (let i = 0; i < TELEGRAM_TOKEN.length; i++) {

    const url =
      `https://api.telegram.org/bot${TELEGRAM_TOKEN[i]}/sendMessage`;

    try {

      await axios.post(url, {
        chat_id: TELEGRAM_CHAT_ID[i],
        text: msg,
        parse_mode: 'Markdown'
      });

      console.log(
        `${now()} 📬 Telegram inviato su ${symbol}[${interval}] ➡️ Bot ${i + 1}`
      );

    } catch (e) {

      console.error(
        `${now()} ❌ Telegram error:`,
        e.message
      );

    }

  }

}

// ────────────────────────────────
// BYBIT DATA
// ────────────────────────────────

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

      if (
        res.data.retCode !== 0 ||
        !Array.isArray(res.data.result.list)
      ) {

        throw new Error(
          res.data.retMsg || 'Risposta Bybit non valida'
        );

      }

      // Bybit restituisce le candele dalla più recente
      // alla più vecchia: invertiamo per avere ordine cronologico.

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
        `${now()} ⚠️ fetchKlines ${symbol}[${interval}] tentativo ${attempt}/${retries} fallito: ${err.message}`
      );

      if (attempt === retries) {

        console.error(
          `${now()} ❌ Errore definitivo fetchKlines ${symbol}[${interval}]`
        );

        return [];

      }

      await new Promise(resolve => setTimeout(resolve, 1500));

    }

  }

  return [];

}

// ────────────────────────────────
// FILTRO CANDELE CHIUSE
// ────────────────────────────────

function getClosedKlines(klines, interval) {

  const duration = intervalDuration[interval];

  if (!duration) {

    throw new Error(
      `Timeframe non supportato: ${interval}`
    );

  }

  // Margine di sicurezza di 2 secondi
  const cutoff = Date.now() - 2000;

  return klines.filter(candle => {

    // La candela è chiusa solo quando è trascorsa
    // tutta la sua durata.

    const candleCloseTime = candle.time + duration;

    return candleCloseTime <= cutoff;

  });

}

// ────────────────────────────────
// HELPERS
// ────────────────────────────────

function formatPrice(p) {

  if (!Number.isFinite(p) || p === 0) {
    return 'N/A';
  }

  if (p < 0.01) {
    return p.toFixed(9);
  }

  if (p < 1) {
    return p.toFixed(4);
  }

  return p.toFixed(2);

}

// ────────────────────────────────
// RANGE BOX - ULTIME 20 CANDELE
// ────────────────────────────────

function getRangeBox(klines, lookback = 20) {

  if (klines.length < lookback + 1) {

    return {
      high: NaN,
      low: NaN,
      size: NaN
    };

  }

  // Escludiamo l'ultima candela chiusa:
  // il box viene costruito sulle 20 candele precedenti.

  const slice = klines.slice(-(lookback + 1), -1);

  const highs = slice.map(k => k.high);
  const lows = slice.map(k => k.low);

  const high = Math.max(...highs);
  const low = Math.min(...lows);

  return {
    high,
    low,
    size: high - low
  };

}

// ────────────────────────────────
// ANALISI MERCATO
// ────────────────────────────────

async function analyze(symbol, interval) {

  // Scarichiamo le candele da Bybit
  const rawKlines = await fetchKlines(
    symbol,
    interval,
    300
  );

  // FILTRO: utilizziamo solamente candele chiuse
  const klines = getClosedKlines(
    rawKlines,
    interval
  );

  // Servono almeno 200 candele chiuse
  // per calcolare correttamente anche EMA 200.

  if (klines.length < 200) {
    return;
  }

  const state = lastSignals[symbol][interval];

  // Ultima candela effettivamente chiusa
  const lastCandle = klines.at(-1);

  if (!lastCandle) {
    return;
  }

  // Evita di analizzare più volte la stessa candela
  if (
    state.lastAnalyzedCandle === lastCandle.time
  ) {

    return;

  }

  // Memorizziamo la candela già analizzata
  state.lastAnalyzedCandle = lastCandle.time;

  // Prezzi di chiusura delle sole candele chiuse
  const prices = klines.map(k => k.close);

  // ─────────────────────────
  // EMA
  // ─────────────────────────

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

  // ─────────────────────────
  // MACD
  // ─────────────────────────

  const macdVals = MACD.calculate({

    values: prices,

    fastPeriod: 26,
    slowPeriod: 50,
    signalPeriod: 9

  });

  if (macdVals.length < 2) {
    return;
  }

  const lastMacd = macdVals.at(-1);
  const prevMacd = macdVals.at(-2);

  const crossover =

    prevMacd.MACD < prevMacd.signal &&
    lastMacd.MACD > lastMacd.signal
      ? 'bullish'

      :

    prevMacd.MACD > prevMacd.signal &&
    lastMacd.MACD < lastMacd.signal
      ? 'bearish'

      :

    null;

  if (crossover) {

    console.log(
      `${now()} ⚡ ${symbol}[${interval}] MACD ${crossover} rilevato`
    );

  }

  // Aggiorna MACD
  if (crossover) {

    state.macd = crossover;

  }

  // ─────────────────────────
  // RANGE BOX
  // ─────────────────────────

  const rangeBox = getRangeBox(klines, 20);

  if (
    !Number.isFinite(rangeBox.size) ||
    rangeBox.size <= 0
  ) {

    return;

  }

  // Prezzo di CHIUSURA della candela
  const lastPrice = lastCandle.close;

  // ─────────────────────────
  // BREAKOUT
  // ─────────────────────────

  // Il breakout viene considerato valido
  // solamente se la candela chiude fuori dal box.

  const breakout =

    lastPrice > rangeBox.high
      ? 'up'

      :

    lastPrice < rangeBox.low
      ? 'down'

      :

    null;

  // ─────────────────────────
  // RESET SEGNALAZIONE
  // ─────────────────────────

  // Se una candela chiude nuovamente dentro il box,
  // consentiamo un nuovo tentativo di breakout.

  if (
    lastPrice <= rangeBox.high &&
    lastPrice >= rangeBox.low
  ) {

    state.breakoutDone = false;

  }

  // ─────────────────────────
  // INVIO SEGNALE
  // ─────────────────────────

  if (

    breakout &&

    !state.breakoutDone &&

    (
      (breakout === 'up' &&
        state.lastDirection !== 'long') ||

      (breakout === 'down' &&
        state.lastDirection !== 'short')
    )

  ) {

    const direction =
      breakout === 'up' ? 'long' : 'short';

    state.breakoutDone = true;
    state.lastDirection = direction;

    console.log(
      `${now()} 🚀 ${symbol}[${interval}] BREAKOUT CONFERMATO ALLA CHIUSURA → ${direction.toUpperCase()}`
    );

    await sendSignal(

      symbol,
      interval,
      lastPrice,
      rangeBox,
      ema12,
      ema26,
      ema50,
      ema200,
      direction

    );

  }

}

// ────────────────────────────────
// INVIO MESSAGGIO TELEGRAM
// ────────────────────────────────

async function sendSignal(
  symbol,
  interval,
  lastPrice,
  rangeBox,
  ema12,
  ema26,
  ema50,
  ema200,
  direction
) {

  const emoji = coinEmojis[symbol] || '🔸';

  const isShortTF =
    interval === '15m' || interval === '30m';

  const boxSize =
    Number.isFinite(rangeBox.size) &&
    rangeBox.size > 0
      ? rangeBox.size
      : lastPrice * 0.01;

  const tp =

    direction === 'long'
      ? lastPrice + boxSize
      : lastPrice - boxSize;

  const sl =

    direction === 'long'
      ? lastPrice - boxSize * 0.5
      : lastPrice + boxSize * 0.5;

  const msg = `

✋ ${emoji} *BREAKOUT Range Box* su *${symbol}* [${interval}]

${direction === 'long'
  ? '🟢 LONG formazione'
  : '🔴 SHORT formazione'}

📍 Prezzo chiusura candela: $${formatPrice(lastPrice)} *(BR CONFERMATO)*

📦 *Box (ultime 20 candele precedenti)*

• High: $${formatPrice(rangeBox.high)}
• Low:  $${formatPrice(rangeBox.low)}
• Size: $${formatPrice(rangeBox.size)}

📈 *EMA:*

• 12:  $${formatPrice(ema12)}
• 26:  $${formatPrice(ema26)}
• 50:  $${formatPrice(ema50)}
• 200: $${formatPrice(ema200)}

🎯 TP: $${formatPrice(tp)}

🛑 SL: $${formatPrice(sl)}

✅ Breakout confermato alla chiusura della candela.

${isShortTF ? '⚠️' : ''} *Non rischiare più dell'1–3% del tuo capitale totale.*

`.trim();

  await sendTelegramMessage(
    msg,
    symbol,
    interval
  );

}

// ────────────────────────────────
// LOOP MERCATO
// ────────────────────────────────

let isCheckingMarket = false;

async function checkMarket() {

  // Evita scansioni sovrapposte
  if (isCheckingMarket) {

    console.log(
      `${now()} ⏳ Scansione precedente ancora in corso`
    );

    return;

  }

  isCheckingMarket = true;

  try {

    console.log(
      `${now()} 🔍 Inizio scansione mercato`
    );

    for (const c of coins) {

      for (const tf of intervals) {

        try {

          await analyze(c, tf);

        } catch (err) {

          console.error(
            `${now()} ❌ Errore analisi ${c}[${tf}]: ${err.message}`
          );

        }

        // Pausa tra le richieste a Bybit
        await new Promise(
          resolve => setTimeout(resolve, 350)
        );

      }

    }

    console.log(
      `${now()} ✅ Scansione mercato completata`
    );

  } catch (err) {

    console.error(
      `${now()} ❌ Errore generale: ${err.message}`
    );

  } finally {

    isCheckingMarket = false;

  }

}

// ────────────────────────────────
// AVVIO BOT
// ────────────────────────────────

// Prima scansione immediata
checkMarket();

// Scansione successiva ogni 60 secondi
setInterval(checkMarket, 60 * 1000);
