import React, { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import {
  Play, Pause, SkipForward, SkipBack, RotateCcw, Calendar, Shuffle,
  Eye, EyeOff, Upload, Database, Wifi, WifiOff, Settings, Trash2,
  Plus, Minus, Crosshair, TrendingUp, Square, Minus as LineIcon,
  Sliders, ChevronDown, Check, AlertCircle, RefreshCw, Layers,
  Maximize2, Minimize2, ArrowRight, X
} from 'lucide-react';

// ============================================================================
// 1. INDEXEDDB STORAGE ENGINE (2013 - NOW PERSISTENT CANDLE DATABASE)
// ============================================================================
const DB_NAME = 'ICT_MarketData_DB';
const DB_VERSION = 1;
const STORE_CANDLES = 'candles';

const openDB = () => {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (e) => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains(STORE_CANDLES)) {
        const store = db.createObjectStore(STORE_CANDLES, { keyPath: ['symbol', 'time'] });
        store.createIndex('by_symbol', 'symbol', { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
};

const saveCandlesToDB = async (symbol, candles) => {
  if (!candles || candles.length === 0) return;
  const db = await openDB();
  const CHUNK_SIZE = 5000;
  for (let i = 0; i < candles.length; i += CHUNK_SIZE) {
    const chunk = candles.slice(i, i + CHUNK_SIZE);
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_CANDLES, 'readwrite');
      const store = tx.objectStore(STORE_CANDLES);
      for (const c of chunk) {
        store.put({
          symbol,
          time: c.time,
          open: c.open,
          high: c.high,
          low: c.low,
          close: c.close,
          volume: c.volume || 0,
          source: c.source || 'api'
        });
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }
};

const loadCandlesFromDB = async (symbol) => {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_CANDLES, 'readonly');
    const store = tx.objectStore(STORE_CANDLES);
    const index = store.index('by_symbol');
    const req = index.getAll(IDBKeyRange.only(symbol));
    req.onsuccess = () => {
      const rows = req.result || [];
      rows.sort((a, b) => a.time - b.time);
      resolve(rows);
    };
    req.onerror = () => reject(req.error);
  });
};

const clearSymbolDB = async (symbol) => {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_CANDLES, 'readwrite');
    const store = tx.objectStore(STORE_CANDLES);
    const index = store.index('by_symbol');
    const req = index.openCursor(IDBKeyRange.only(symbol));
    req.onsuccess = (e) => {
      const cursor = e.target.result;
      if (cursor) {
        cursor.delete();
        cursor.continue();
      }
    };
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
};

// ============================================================================
// 2. REAL HISTORICAL DATA FETCHERS (2013 - NOW STITCHING & MT5 CSV PARSER)
// ============================================================================
const CORS_PROXY = 'https://api.allorigins.win/raw?url=';

const fetchYahooHistory = async (symbol) => {
  const ticker = symbol === 'XAUUSD' ? 'GC=F' : 'EURUSD=X';
  const period1 = 1356998400; // 2013-01-01 00:00:00 UTC
  const period2 = Math.floor(Date.now() / 1000);
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${ticker}?period1=${period1}&period2=${period2}&interval=1d`;
  const res = await fetch(`${CORS_PROXY}${encodeURIComponent(url)}`);
  if (!res.ok) throw new Error('Yahoo fetch failed');
  const data = await res.json();
  const result = data?.chart?.result?.[0];
  if (!result || !result.timestamp) return [];

  const timestamps = result.timestamp;
  const quote = result.indicators?.quote?.[0] || {};
  const candles = [];
  for (let i = 0; i < timestamps.length; i++) {
    const o = quote.open?.[i];
    const h = quote.high?.[i];
    const l = quote.low?.[i];
    const c = quote.close?.[i];
    if (o != null && h != null && l != null && c != null) {
      candles.push({
        time: timestamps[i] * 1000,
        open: Number(o.toFixed(symbol === 'XAUUSD' ? 2 : 5)),
        high: Number(h.toFixed(symbol === 'XAUUSD' ? 2 : 5)),
        low: Number(l.toFixed(symbol === 'XAUUSD' ? 2 : 5)),
        close: Number(c.toFixed(symbol === 'XAUUSD' ? 2 : 5)),
        volume: quote.volume?.[i] || 0,
        source: 'yahoo_1d'
      });
    }
  }
  return candles;
};

const fetchBinanceRecent = async (symbol, interval = '1h', limit = 1000) => {
  const pair = symbol === 'XAUUSD' ? 'PAXGUSDT' : 'EURUSDT';
  const url = `https://api.binance.com/api/v3/klines?symbol=${pair}&interval=${interval}&limit=${limit}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error('Binance klines failed');
  const raw = await res.json();
  const dec = symbol === 'XAUUSD' ? 2 : 5;
  return raw.map((k) => ({
    time: Number(k[0]),
    open: Number(parseFloat(k[1]).toFixed(dec)),
    high: Number(parseFloat(k[2]).toFixed(dec)),
    low: Number(parseFloat(k[3]).toFixed(dec)),
    close: Number(parseFloat(k[4]).toFixed(dec)),
    volume: parseFloat(k[5]),
    source: `binance_${interval}`
  }));
};

const parseMT5CSV = (text, symbol) => {
  const lines = text.split(/\r?\n/);
  const dec = symbol === 'XAUUSD' ? 2 : 5;
  const result = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line || line.startsWith('<DATE>') || line.toLowerCase().startsWith('date')) continue;
    const parts = line.includes('\t') ? line.split('\t') : line.split(',');
    if (parts.length < 5) continue;

    let timeMs = NaN;
    let oIdx = 1;
    // Format A: YYYY.MM.DD \t HH:MM:SS \t O \t H \t L \t C
    if (parts[0].includes('.') && parts[1] && parts[1].includes(':')) {
      const [y, m, d] = parts[0].split('.').map(Number);
      const tParts = parts[1].split(':').map(Number);
      timeMs = Date.UTC(y, m - 1, d, tParts[0] || 0, tParts[1] || 0, tParts[2] || 0);
      oIdx = 2;
    } else if (parts[0].includes('.') || parts[0].includes('-')) {
      // Format B: YYYY.MM.DD HH:MM , O , H , L , C
      const cleanDate = parts[0].replace(/\./g, '-');
      timeMs = Date.parse(cleanDate + (cleanDate.includes('Z') ? '' : 'Z'));
      oIdx = 1;
    }

    if (isNaN(timeMs)) continue;
    const open = parseFloat(parts[oIdx]);
    const high = parseFloat(parts[oIdx + 1]);
    const low = parseFloat(parts[oIdx + 2]);
    const close = parseFloat(parts[oIdx + 3]);
    const volume = parseFloat(parts[oIdx + 4]) || 0;

    if (!isNaN(open) && !isNaN(high) && !isNaN(low) && !isNaN(close)) {
      result.push({
        time: timeMs,
        open: Number(open.toFixed(dec)),
        high: Number(high.toFixed(dec)),
        low: Number(low.toFixed(dec)),
        close: Number(close.toFixed(dec)),
        volume,
        source: 'mt5_csv'
      });
    }
  }
  result.sort((a, b) => a.time - b.time);
  return result;
};

// ============================================================================
// 3. TIMEFRAME AGGREGATOR & ICT SMART MONEY ENGINE (NO LOOK-AHEAD BIAS)
// ============================================================================
const TF_MS = {
  '1m': 60 * 1000,
  '5m': 5 * 60 * 1000,
  '15m': 15 * 60 * 1000,
  '1h': 60 * 60 * 1000,
  '4h': 4 * 60 * 60 * 1000,
  '1D': 24 * 60 * 60 * 1000,
  '1W': 7 * 24 * 60 * 60 * 1000
};

const aggregateCandles = (candles, tf) => {
  if (!candles || candles.length === 0) return [];
  const bucketSize = TF_MS[tf] || TF_MS['1h'];
  const map = new Map();
  for (let i = 0; i < candles.length; i++) {
    const c = candles[i];
    const bucket = Math.floor(c.time / bucketSize) * bucketSize;
    const existing = map.get(bucket);
    if (!existing) {
      map.set(bucket, { ...c, time: bucket });
    } else {
      if (c.high > existing.high) existing.high = c.high;
      if (c.low < existing.low) existing.low = c.low;
      existing.close = c.close;
      existing.volume = (existing.volume || 0) + (c.volume || 0);
    }
  }
  return Array.from(map.values()).sort((a, b) => a.time - b.time);
};

const computeICTFeatures = (candles) => {
  const fvgs = [];
  const structures = [];
  const orderBlocks = [];
  if (!candles || candles.length < 5) return { fvgs, structures, orderBlocks };

  // 1. Fair Value Gaps (FVG) & Mitigation status strictly within visibleCandles
  for (let i = 2; i < candles.length; i++) {
    const c0 = candles[i - 2];
    const c1 = candles[i - 1];
    const c2 = candles[i];

    // Bullish FVG
    if (c2.low > c0.high) {
      let mitigated = false;
      let endIdx = candles.length - 1;
      for (let j = i + 1; j < candles.length; j++) {
        if (candles[j].low <= c0.high) {
          mitigated = true;
          endIdx = j;
          break;
        }
      }
      fvgs.push({
        type: 'bull',
        top: c2.low,
        bottom: c0.high,
        startIdx: i - 1,
        endIdx,
        mitigated
      });
    }

    // Bearish FVG
    if (c2.high < c0.low) {
      let mitigated = false;
      let endIdx = candles.length - 1;
      for (let j = i + 1; j < candles.length; j++) {
        if (candles[j].high >= c0.low) {
          mitigated = true;
          endIdx = j;
          break;
        }
      }
      fvgs.push({
        type: 'bear',
        top: c0.low,
        bottom: c2.high,
        startIdx: i - 1,
        endIdx,
        mitigated
      });
    }
  }

  // 2. Swing High / Low & BOS / MSS (Confirmed with 2-bar lag -> Zero Look-Ahead)
  let lastSwingHigh = null;
  let lastSwingLow = null;
  let trend = 'neutral';

  for (let i = 2; i < candles.length - 2; i++) {
    const prev2 = candles[i - 2];
    const prev1 = candles[i - 1];
    const curr = candles[i];
    const next1 = candles[i + 1];
    const next2 = candles[i + 2];

    if (curr.high > prev1.high && curr.high > prev2.high && curr.high >= next1.high && curr.high >= next2.high) {
      lastSwingHigh = { price: curr.high, idx: i };
    }
    if (curr.low < prev1.low && curr.low < prev2.low && curr.low <= next1.low && curr.low <= next2.low) {
      lastSwingLow = { price: curr.low, idx: i };
    }

    const checkIdx = i + 2;
    const checkCandle = candles[checkIdx];
    if (lastSwingHigh && checkCandle.close > lastSwingHigh.price) {
      const label = trend === 'bear' ? 'MSS' : 'BOS';
      structures.push({
        type: 'bull',
        label,
        price: lastSwingHigh.price,
        fromIdx: lastSwingHigh.idx,
        toIdx: checkIdx
      });
      // Find Bullish Order Block (last down candle before impulse)
      for (let k = checkIdx - 1; k >= lastSwingHigh.idx; k--) {
        if (candles[k].close < candles[k].open) {
          orderBlocks.push({
            type: 'bull',
            top: candles[k].high,
            bottom: candles[k].low,
            startIdx: k
          });
          break;
        }
      }
      trend = 'bull';
      lastSwingHigh = null;
    }

    if (lastSwingLow && checkCandle.close < lastSwingLow.price) {
      const label = trend === 'bull' ? 'MSS' : 'BOS';
      structures.push({
        type: 'bear',
        label,
        price: lastSwingLow.price,
        fromIdx: lastSwingLow.idx,
        toIdx: checkIdx
      });
      for (let k = checkIdx - 1; k >= lastSwingLow.idx; k--) {
        if (candles[k].close > candles[k].open) {
          orderBlocks.push({
            type: 'bear',
            top: candles[k].high,
            bottom: candles[k].low,
            startIdx: k
          });
          break;
        }
      }
      trend = 'bear';
      lastSwingLow = null;
    }
  }

  return {
    fvgs: fvgs.slice(-40),
    structures: structures.slice(-25),
    orderBlocks: orderBlocks.slice(-15)
  };
};

// ============================================================================
// 4. MAIN APPLICATION COMPONENT
// ============================================================================
export default function App() {
  const [symbol, setSymbol] = useState('XAUUSD');
  const [timeframe, setTimeframe] = useState('1h');
  const [rawCandles, setRawCandles] = useState([]);
  const [isLoadingData, setIsLoadingData] = useState(true);
  const [dataStatusMsg, setDataStatusMsg] = useState('กำลังโหลดฐานข้อมูล 2013–Now...');
  const [isLiveConnected, setIsLiveConnected] = useState(false);

  // Replay & Blind Backtest States
  const [isReplayMode, setIsReplayMode] = useState(false);
  const [replayIndex, setReplayIndex] = useState(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [playSpeed, setPlaySpeed] = useState(400);
  const [blindMode, setBlindMode] = useState(false);
  const [jumpDateInput, setJumpDateInput] = useState('10/06/2013');
  const [showJumpModal, setShowJumpModal] = useState(false);

  // ICT & Drawing States
  const [showFVG, setShowFVG] = useState(true);
  const [showBOS, setShowBOS] = useState(true);
  const [showOB, setShowOB] = useState(true);
  const [activeTool, setActiveTool] = useState('cursor'); // cursor | trendline | box | fib | long | short
  const [drawings, setDrawings] = useState([]);
  const [draftDrawing, setDraftDrawing] = useState(null);

  // Settings & Trade Log
  const [showSettings, setShowSettings] = useState(false);
  const [twelveDataKey, setTwelveDataKey] = useState(() => localStorage.getItem('td_api_key') || '');
  const [trades, setTrades] = useState([]);

  // Viewport & Mobile Gesture States
  const canvasRef = useRef(null);
  const containerRef = useRef(null);
  const [viewState, setViewState] = useState({
    barWidth: 10,
    rightOffset: 5, // empty bars on the right
    priceScaleZoom: 1,
    pricePanOffset: 0
  });
  const [crosshair, setCrosshair] = useState(null);
  const gestureRef = useRef({
    isDragging: false,
    isPinching: false,
    startX: 0,
    startY: 0,
    startRightOffset: 5,
    startPricePan: 0,
    initialPinchDist: 0,
    initialBarWidth: 10,
    velocityX: 0,
    lastMoveTime: 0,
    lastMoveX: 0,
    longPressTimer: null,
    isCrosshairLocked: false
  });

  const fileInputRef = useRef(null);
  const wsRef = useRef(null);

  // --------------------------------------------------------------------------
  // A. INITIALIZE & STITCH 2013 - NOW HISTORICAL DATA
  // --------------------------------------------------------------------------
  const syncHistoricalData = useCallback(async (targetSym, forceRefresh = false) => {
    setIsLoadingData(true);
    setDataStatusMsg(`กำลังซิงค์ข้อมูล ${targetSym} (2013 – ปัจจุบัน)...`);
    try {
      let cached = await loadCandlesFromDB(targetSym);
      if (cached.length === 0 || forceRefresh) {
        setDataStatusMsg('กำลังดึงประวัติราคาจริงตั้งแต่ปี 2013 (Yahoo + Binance)...');
        const [daily2013, recent1h, recent1m] = await Promise.allSettled([
          fetchYahooHistory(targetSym),
          fetchBinanceRecent(targetSym, '1h', 1000),
          fetchBinanceRecent(targetSym, '1m', 1000)
        ]);

        const mergedMap = new Map();
        if (daily2013.status === 'fulfilled') {
          daily2013.value.forEach((c) => mergedMap.set(c.time, c));
        }
        if (recent1h.status === 'fulfilled') {
          recent1h.value.forEach((c) => mergedMap.set(c.time, c));
        }
        if (recent1m.status === 'fulfilled') {
          recent1m.value.forEach((c) => mergedMap.set(c.time, c));
        }

        const combined = Array.from(mergedMap.values()).sort((a, b) => a.time - b.time);
        if (combined.length > 0) {
          await saveCandlesToDB(targetSym, combined);
          cached = combined;
        }
      } else {
        // Quick top-up of latest bars from Binance
        try {
          const latest1m = await fetchBinanceRecent(targetSym, '1m', 500);
          if (latest1m.length > 0) {
            await saveCandlesToDB(targetSym, latest1m);
            const map = new Map(cached.map((c) => [c.time, c]));
            latest1m.forEach((c) => map.set(c.time, c));
            cached = Array.from(map.values()).sort((a, b) => a.time - b.time);
          }
        } catch (_) {}
      }

      setRawCandles(cached);
      setDataStatusMsg('');
    } catch (err) {
      setDataStatusMsg('โหลดข้อมูลออนไลน์ไม่สำเร็จ (ใช้งานข้อมูลในเครื่อง)');
    } finally {
      setIsLoadingData(false);
    }
  }, []);

  useEffect(() => {
    syncHistoricalData(symbol);
    setIsReplayMode(false);
    setReplayIndex(null);
    setIsPlaying(false);
  }, [symbol, syncHistoricalData]);

  // --------------------------------------------------------------------------
  // B. REAL-TIME LIVE WEBSOCKET STREAM (BINANCE + OPTIONAL TWELVE DATA)
  // --------------------------------------------------------------------------
  useEffect(() => {
    if (isReplayMode) {
      setIsLiveConnected(false);
      if (wsRef.current) wsRef.current.close();
      return;
    }

    let isMounted = true;
    let reconnectTimer = null;

    const connectStream = () => {
      const pair = symbol === 'XAUUSD' ? 'paxgusdt' : 'eurusdt';
      const ws = new WebSocket(`wss://stream.binance.com:9443/ws/${pair}@kline_1m`);
      wsRef.current = ws;

      ws.onopen = () => {
        if (isMounted) setIsLiveConnected(true);
      };

      ws.onmessage = (event) => {
        if (!isMounted || isReplayMode) return;
        try {
          const msg = JSON.parse(event.data);
          const k = msg.k;
          if (!k) return;
          const dec = symbol === 'XAUUSD' ? 2 : 5;
          const liveBar = {
            time: Number(k.t),
            open: Number(parseFloat(k.o).toFixed(dec)),
            high: Number(parseFloat(k.h).toFixed(dec)),
            low: Number(parseFloat(k.l).toFixed(dec)),
            close: Number(parseFloat(k.c).toFixed(dec)),
            volume: parseFloat(k.v),
            source: 'live_ws'
          };

          setRawCandles((prev) => {
            if (prev.length === 0) return [liveBar];
            const last = prev[prev.length - 1];
            if (last.time === liveBar.time) {
              const updated = [...prev];
              updated[updated.length - 1] = liveBar;
              return updated;
            } else if (liveBar.time > last.time) {
              return [...prev, liveBar];
            }
            return prev;
          });
        } catch (_) {}
      };

      ws.onclose = () => {
        if (isMounted) {
          setIsLiveConnected(false);
          reconnectTimer = setTimeout(connectStream, 3000);
        }
      };

      ws.onerror = () => {
        ws.close();
      };
    };

    connectStream();

    const handleVisibility = () => {
      if (document.visibilityState === 'visible' && (!wsRef.current || wsRef.current.readyState !== WebSocket.OPEN)) {
        connectStream();
      }
    };
    document.addEventListener('visibilitychange', handleVisibility);

    return () => {
      isMounted = false;
      clearTimeout(reconnectTimer);
      document.removeEventListener('visibilitychange', handleVisibility);
      if (wsRef.current) wsRef.current.close();
    };
  }, [symbol, isReplayMode]);

  // --------------------------------------------------------------------------
  // C. AGGREGATED & VISIBLE CANDLES (STRICT NO LOOK-AHEAD BIAS)
  // --------------------------------------------------------------------------
  const tfCandles = useMemo(() => aggregateCandles(rawCandles, timeframe), [rawCandles, timeframe]);

  const visibleCandles = useMemo(() => {
    if (!isReplayMode || replayIndex === null) return tfCandles;
    return tfCandles.slice(0, Math.max(1, Math.min(replayIndex + 1, tfCandles.length)));
  }, [tfCandles, isReplayMode, replayIndex]);

  const ictData = useMemo(() => computeICTFeatures(visibleCandles), [visibleCandles]);

  // Dat
