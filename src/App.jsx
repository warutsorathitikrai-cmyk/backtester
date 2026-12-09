import React, { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import {
  Play, Pause, SkipForward, SkipBack, RotateCcw, Calendar, Shuffle,
  Eye, EyeOff, Upload, Database, Settings, Trash2, Plus, Minus,
  Crosshair, Square, Minus as LineIcon, Sliders, RefreshCw, X
} from 'lucide-react';

// ============================================================================
// 1. INDEXEDDB STORAGE (2013 - NOW PERSISTENT DATABASE)
// ============================================================================
const DB_NAME = 'ICT_MarketData_DB';
const STORE = 'candles';

const openDB = () => new Promise((res, rej) => {
  const req = indexedDB.open(DB_NAME, 1);
  req.onupgradeneeded = (e) => {
    const db = e.target.result;
    if (!db.objectStoreNames.contains(STORE)) {
      db.createObjectStore(STORE, { keyPath: ['symbol', 'time'] })
        .createIndex('by_symbol', 'symbol', { unique: false });
    }
  };
  req.onsuccess = () => res(req.result);
  req.onerror = () => rej(req.error);
});

const saveCandles = async (symbol, list) => {
  if (!list?.length) return;
  const db = await openDB();
  for (let i = 0; i < list.length; i += 5000) {
    const chunk = list.slice(i, i + 5000);
    await new Promise((res, rej) => {
      const tx = db.transaction(STORE, 'readwrite');
      const st = tx.objectStore(STORE);
      chunk.forEach((c) => st.put({ ...c, symbol }));
      tx.oncomplete = res;
      tx.onerror = () => rej(tx.error);
    });
  }
};

const loadCandles = async (symbol) => {
  const db = await openDB();
  return new Promise((res, rej) => {
    const tx = db.transaction(STORE, 'readonly');
    const req = tx.objectStore(STORE).index('by_symbol').getAll(IDBKeyRange.only(symbol));
    req.onsuccess = () => res((req.result || []).sort((a, b) => a.time - b.time));
    req.onerror = () => rej(req.error);
  });
};

const clearCandles = async (symbol) => {
  const db = await openDB();
  return new Promise((res, rej) => {
    const tx = db.transaction(STORE, 'readwrite');
    const req = tx.objectStore(STORE).index('by_symbol').openCursor(IDBKeyRange.only(symbol));
    req.onsuccess = (e) => {
      const cur = e.target.result;
      if (cur) { cur.delete(); cur.continue(); }
    };
    tx.oncomplete = res;
    tx.onerror = () => rej(tx.error);
  });
};

// ============================================================================
// 2. DATA FETCHERS (2013-NOW YAHOO + BINANCE + MT5 CSV)
// ============================================================================
const PROXY = 'https://api.allorigins.win/raw?url=';

const fetchYahoo2013 = async (symbol) => {
  const ticker = symbol === 'XAUUSD' ? 'GC=F' : 'EURUSD=X';
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${ticker}?period1=1356998400&period2=${Math.floor(Date.now() / 1000)}&interval=1d`;
  const res = await fetch(`${PROXY}${encodeURIComponent(url)}`);
  if (!res.ok) throw new Error('Yahoo fail');
  const data = await res.json();
  const r = data?.chart?.result?.[0];
  if (!r?.timestamp) return [];
  const q = r.indicators?.quote?.[0] || {};
  const dec = symbol === 'XAUUSD' ? 2 : 5;
  const out = [];
  r.timestamp.forEach((ts, i) => {
    if (q.open?.[i] != null && q.close?.[i] != null) {
      out.push({
        time: ts * 1000,
        open: +q.open[i].toFixed(dec),
        high: +q.high[i].toFixed(dec),
        low: +q.low[i].toFixed(dec),
        close: +q.close[i].toFixed(dec),
        volume: q.volume?.[i] || 0
      });
    }
  });
  return out;
};

const fetchBinance = async (symbol, interval = '1h', limit = 1000) => {
  const pair = symbol === 'XAUUSD' ? 'PAXGUSDT' : 'EURUSDT';
  const res = await fetch(`https://api.binance.com/api/v3/klines?symbol=${pair}&interval=${interval}&limit=${limit}`);
  if (!res.ok) throw new Error('Binance fail');
  const raw = await res.json();
  const dec = symbol === 'XAUUSD' ? 2 : 5;
  return raw.map((k) => ({
    time: +k[0],
    open: +parseFloat(k[1]).toFixed(dec),
    high: +parseFloat(k[2]).toFixed(dec),
    low: +parseFloat(k[3]).toFixed(dec),
    close: +parseFloat(k[4]).toFixed(dec),
    volume: parseFloat(k[5])
  }));
};

const parseMT5CSV = (text, symbol) => {
  const dec = symbol === 'XAUUSD' ? 2 : 5;
  const out = [];
  text.split(/\r?\n/).forEach((line) => {
    const l = line.trim();
    if (!l || l.startsWith('<') || l.toLowerCase().startsWith('date')) return;
    const p = l.includes('\t') ? l.split('\t') : l.split(',');
    if (p.length < 5) return;
    let ms = NaN, idx = 1;
    if (p[0].includes('.') && p[1]?.includes(':')) {
      const [y, m, d] = p[0].split('.').map(Number);
      const [hh, mm, ss] = p[1].split(':').map(Number);
      ms = Date.UTC(y, m - 1, d, hh || 0, mm || 0, ss || 0);
      idx = 2;
    } else {
      const clean = p[0].replace(/\./g, '-');
      ms = Date.parse(clean + (clean.includes('Z') ? '' : 'Z'));
    }
    const o = parseFloat(p[idx]), h = parseFloat(p[idx + 1]), lo = parseFloat(p[idx + 2]), c = parseFloat(p[idx + 3]);
    if (!isNaN(ms) && !isNaN(o) && !isNaN(c)) {
      out.push({ time: ms, open: +o.toFixed(dec), high: +h.toFixed(dec), low: +lo.toFixed(dec), close: +c.toFixed(dec), volume: parseFloat(p[idx + 4]) || 0 });
    }
  });
  return out.sort((a, b) => a.time - b.time);
};

// ============================================================================
// 3. AGGREGATOR & ICT SMART MONEY ENGINE (ZERO LOOK-AHEAD)
// ============================================================================
const TF_MS = { '1m': 60000, '5m': 300000, '15m': 900000, '1h': 3600000, '4h': 14400000, '1D': 86400000 };

const aggregateTF = (candles, tf) => {
  const step = TF_MS[tf] || 3600000;
  const map = new Map();
  for (const c of candles) {
    const b = Math.floor(c.time / step) * step;
    const ex = map.get(b);
    if (!ex) map.set(b, { ...c, time: b });
    else {
      if (c.high > ex.high) ex.high = c.high;
      if (c.low < ex.low) ex.low = c.low;
      ex.close = c.close;
    }
  }
  return Array.from(map.values()).sort((a, b) => a.time - b.time);
};

const computeICT = (candles) => {
  const fvgs = [], structures = [], obs = [];
  if (candles.length < 5) return { fvgs, structures, obs };

  for (let i = 2; i < candles.length; i++) {
    const c0 = candles[i - 2], c2 = candles[i];
    if (c2.low > c0.high) {
      let mit = false, endIdx = candles.length - 1;
      for (let j = i + 1; j < candles.length; j++) {
        if (candles[j].low <= c0.high) { mit = true; endIdx = j; break; }
      }
      fvgs.push({ type: 'bull', top: c2.low, bottom: c0.high, startIdx: i - 1, endIdx, mit });
    }
    if (c2.high < c0.low) {
      let mit = false, endIdx = candles.length - 1;
      for (let j = i + 1; j < candles.length; j++) {
        if (candles[j].high >= c0.low) { mit = true; endIdx = j; break; }
      }
      fvgs.push({ type: 'bear', top: c0.low, bottom: c2.high, startIdx: i - 1, endIdx, mit });
    }
  }

  let sh = null, sl = null, trend = 'neutral';
  for (let i = 2; i < candles.length - 2; i++) {
    const c = candles[i];
    if (c.high > candles[i - 1].high && c.high > candles[i - 2].high && c.high >= candles[i + 1].high && c.high >= candles[i + 2].high) {
      sh = { price: c.high, idx: i };
    }
    if (c.low < candles[i - 1].low && c.low < candles[i - 2].low && c.low <= candles[i + 1].low && c.low <= candles[i + 2].low) {
      sl = { price: c.low, idx: i };
    }
    const chk = i + 2;
    if (sh && candles[chk].close > sh.price) {
      structures.push({ type: 'bull', label: trend === 'bear' ? 'MSS' : 'BOS', price: sh.price, fromIdx: sh.idx, toIdx: chk });
      for (let k = chk - 1; k >= sh.idx; k--) {
        if (candles[k].close < candles[k].open) { obs.push({ type: 'bull', top: candles[k].high, bottom: candles[k].low, startIdx: k }); break; }
      }
      trend = 'bull'; sh = null;
    }
    if (sl && candles[chk].close < sl.price) {
      structures.push({ type: 'bear', label: trend === 'bull' ? 'MSS' : 'BOS', price: sl.price, fromIdx: sl.idx, toIdx: chk });
      for (let k = chk - 1; k >= sl.idx; k--) {
        if (candles[k].close > candles[k].open) { obs.push({ type: 'bear', top: candles[k].high, bottom: candles[k].low, startIdx: k }); break; }
      }
      trend = 'bear'; sl = null;
    }
  }
  return { fvgs: fvgs.slice(-35), structures: structures.slice(-20), obs: obs.slice(-12) };
};

// ============================================================================
// 4. MAIN APP COMPONENT
// ============================================================================
export default function App() {
  const [symbol, setSymbol] = useState('XAUUSD');
  const [tf, setTf] = useState('1h');
  const [raw, setRaw] = useState([]);
  const [loading, setLoading] = useState(true);
  const [status, setStatus] = useState('กำลังโหลดข้อมูล 2013–Now...');
  const [live, setLive] = useState(false);

  const [replay, setReplay] = useState(false);
  const [repIdx, setRepIdx] = useState(null);
  const [playing, setPlaying] = useState(false);
  const [blind, setBlind] = useState(false);
  const [jumpDate, setJumpDate] = useState('10/06/2013');
  const [showJump, setShowJump] = useState(false);
  const [showSet, setShowSet] = useState(false);

  const [showFVG, setShowFVG] = useState(true);
  const [showBOS, setShowBOS] = useState(true);
  const [showOB, setShowOB] = useState(true);
  const [tool, setTool] = useState('cursor');
  const [draws, setDraws] = useState([]);
  const [draft, setDraft] = useState(null);
  const [orders, setOrders] = useState([]);

  const canvasRef = useRef(null);
  const boxRef = useRef(null);
  const fileRef = useRef(null);
  const wsRef = useRef(null);

  const [view, setView] = useState({ barW: 10, rightOff: 5, zoomY: 1, panY: 0 });
  const [cross, setCross] = useState(null);
  const gest = useRef({ drag: false, pinch: false, sx: 0, sOff: 5, dist: 0, sBarW: 10 });

  const syncData = useCallback(async (sym, force = false) => {
    setLoading(true);
    setStatus(`ซิงค์ข้อมูล ${sym} (2013–Now)...`);
    try {
      let cached = await loadCandles(sym);
      if (!cached.length || force) {
        const [d13, h1, m1] = await Promise.allSettled([
          fetchYahoo2013(sym), fetchBinance(sym, '1h', 1000), fetchBinance(sym, '1m', 1000)
        ]);
        const map = new Map();
        if (d13.status === 'fulfilled') d13.value.forEach((c) => map.set(c.time, c));
        if (h1.status === 'fulfilled') h1.value.forEach((c) => map.set(c.time, c));
        if (m1.status === 'fulfilled') m1.value.forEach((c) => map.set(c.time, c));
        const all = Array.from(map.values()).sort((a, b) => a.time - b.time);
        if (all.length) { await saveCandles(sym, all); cached = all; }
      } else {
        try {
          const latest = await fetchBinance(sym, '1m', 500);
          if (latest.length) {
            await saveCandles(sym, latest);
            const map = new Map(cached.map((c) => [c.time, c]));
            latest.forEach((c) => map.set(c.time, c));
            cached = Array.from(map.values()).sort((a, b) => a.time - b.time);
          }
        } catch (_) {}
      }
      setRaw(cached);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    syncData(symbol);
    setReplay(false); setRepIdx(null); setPlaying(false);
  }, [symbol, syncData]);

  useEffect(() => {
    if (replay) { setLive(false); wsRef.current?.close(); return; }
    let active = true, timer = null;
    const connect = () => {
      const pair = symbol === 'XAUUSD' ? 'paxgusdt' : 'eurusdt';
      const ws = new WebSocket(`wss://stream.binance.com:9443/ws/${pair}@kline_1m`);
      wsRef.current = ws;
      ws.onopen = () => active && setLive(true);
      ws.onmessage = (e) => {
        if (!active || replay) return;
        const k = JSON.parse(e.data)?.k;
        if (!k) return;
        const dec = symbol === 'XAUUSD' ? 2 : 5;
        const bar = { time: +k.t, open: +parseFloat(k.o).toFixed(dec), high: +parseFloat(k.h).toFixed(dec), low: +parseFloat(k.l).toFixed(dec), close: +parseFloat(k.c).toFixed(dec), volume: +k.v };
        setRaw((prev) => {
          if (!prev.length) return [bar];
          const last = prev[prev.length - 1];
          if (last.time === bar.time) { const u = [...prev]; u[u.length - 1] = bar; return u; }
          return bar.time > last.time ? [...prev, bar] : prev;
        });
      };
      ws.onclose = () => { if (active) { setLive(false); timer = setTimeout(connect, 3000); } };
    };
    connect();
    return () => { active = false; clearTimeout(timer); wsRef.current?.close(); };
  }, [symbol, replay]);

  const tfData = useMemo(() => aggregateTF(raw, tf), [raw, tf]);
  const visible = useMemo(() => (!replay || repIdx === null ? tfData : tfData.slice(0, Math.max(1, repIdx + 1))), [tfData, replay, repIdx]);
  const ict = useMemo(() => computeICT(visible), [visible]);

  const rangeText = useMemo(() => {
    if (!raw.length) return 'No Data';
    const f = new Date(raw[0].time).toISOString().slice(0, 10);
    const l = replay && visible.length ? new Date(visible[visible.length - 1].time).toISOString().slice(0, 10) : 'Now';
    return `${f} → ${l}`;
  }, [raw, replay, visible]);

  useEffect(() => {
    if (!playing || !replay) return;
    const t = setInterval(() => {
      setRepIdx((p) => (p === null || p >= tfData.length - 1 ? (setPlaying(false), tfData.length - 1) : p + 1));
    }, 350);
    return () => clearInterval(t);
  }, [playing, replay, tfData.length]);

  const doJumpDate = () => {
    let ms = NaN;
    const s = jumpDate.trim();
    if (s.includes('/')) { const [d, m, y] = s.split('/').map(Number); ms = Date.UTC(y, m - 1, d); }
    else if (s.includes('-')) ms = Date.parse(s);
    if (isNaN(ms) || !tfData.length) return;
    let idx = tfData.findIndex((c) => c.time >= ms);
    if (idx === -1) idx = tfData.length - 1;
    setReplay(true); setPlaying(false); setRepIdx(Math.max(10, idx));
    setView((v) => ({ ...v, rightOff: 8 })); setShowJump(false);
  };

  const doRandom = () => {
    if (tfData.length < 30) return;
    setReplay(true); setPlaying(false);
    setRepIdx(Math.floor(20 + Math.random() * (tfData.length - 25)));
    setView((v) => ({ ...v, rightOff: 8 }));
  };

  const onCSV = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setLoading(true); setStatus('กำลังนำเข้า CSV...');
    const parsed = parseMT5CSV(await file.text(), symbol);
    if (parsed.length) {
      await saveCandles(symbol, parsed);
      setRaw(await loadCandles(symbol));
      alert(`นำเข้าสำเร็จ ${parsed.length.toLocaleString()} แท่ง!`);
    }
    setLoading(false); e.target.value = '';
  };

  useEffect(() => {
    const cv = canvasRef.current, box = boxRef.current;
    if (!cv || !box) return;
    const dpr = window.devicePixelRatio || 1;
    const rect = box.getBoundingClientRect();
    cv.width = rect.width * dpr; cv.height = rect.height * dpr;
    const ctx = cv.getContext('2d');
    ctx.scale(dpr, dpr);

    const W = rect.width, H = rect.height, pW = 66, tH = 24, cW = W - pW, cH = H - tH;
    ctx.fillStyle = '#0b0e14'; ctx.fillRect(0, 0, W, H);

    if (!visible.length) {
      ctx.fillStyle = '#64748b'; ctx.font = '13px sans-serif'; ctx.textAlign = 'center';
      ctx.fillText(loading ? status : 'ไม่มีข้อมูล กด Sync หรือ Import CSV', cW / 2, cH / 2);
      return;
    }

    const { barW, rightOff, zoomY, panY } = view;
    const total = visible.length;
    const visCount = Math.ceil(cW / barW) + 2;
    const endIdx = Math.min(total - 1, Math.floor(total - 1 + rightOff));
    const startIdx = Math.max(0, Math.floor(total - visCount + rightOff));

    let minP = Infinity, maxP = -Infinity;
    for (let i = startIdx; i <= endIdx; i++) {
      const c = visible[i];
      if (c) { if (c.low < minP) minP = c.low; if (c.high > maxP) maxP = c.high; }
    }
    if (!isFinite(minP) || minP === maxP) { const r = visible[total - 1]?.close || 2000; minP = r * 0.99; maxP = r * 1.01; }

    const mid = (minP + maxP) / 2 + panY;
    const half = ((maxP - minP) * 0.6) / zoomY;
    const vMax = mid + half, vMin = mid - half;
    const toY = (p) => cH - ((p - vMin) / (vMax - vMin)) * cH;
    const toX = (i) => cW - (total - i + rightOff - 0.5) * barW;

    ctx.strokeStyle = '#161b26'; ctx.lineWidth = 1;
    for (let g = 1; g < 6; g++) {
      const y = (cH / 6) * g;
      ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(cW, y); ctx.stroke();
      const pv = vMax - ((vMax - vMin) / 6) * g;
      ctx.fillStyle = '#64748b'; ctx.font = '10px monospace'; ctx.textAlign = 'left';
      ctx.fillText(blind ? '****.**' : pv.toFixed(symbol === 'XAUUSD' ? 2 : 5), cW + 5, y + 3);
    }

    if (showOB) ict.obs.forEach((ob) => {
      if (ob.startIdx > endIdx) return;
      const x1 = Math.max(0, toX(ob.startIdx)), y1 = toY(ob.top), y2 = toY(ob.bottom);
      ctx.fillStyle = ob.type === 'bull' ? 'rgba(59,130,246,0.15)' : 'rgba(249,115,22,0.15)';
      ctx.fillRect(x1, y1, cW - x1, Math.max(2, y2 - y1));
    });

    if (showFVG) ict.fvgs.forEach((f) => {
      if (f.startIdx > endIdx || f.endIdx < startIdx) return;
      const x1 = Math.max(0, toX(f.startIdx)), x2 = f.mit ? Math.min(cW, toX(f.endIdx)) : cW;
      const y1 = toY(f.top), y2 = toY(f.bottom);
      ctx.fillStyle = f.type === 'bull' ? (f.mit ? 'rgba(16,185,129,0.06)' : 'rgba(16,185,129,0.22)') : (f.mit ? 'rgba(239,68,68,0.06)' : 'rgba(239,68,68,0.22)');
      ctx.fillRect(x1, y1, Math.max(2, x2 - x1), Math.max(2, y2 - y1));
    });

    if (showBOS) {
      ctx.font = 'bold 10px sans-serif';
      ict.structures.forEach((s) => {
        if (s.toIdx < startIdx || s.fromIdx > endIdx) return;
        const x1 = Math.max(0, toX(s.fromIdx)), x2 = Math.min(cW, toX(s.toIdx)), y = toY(s.price);
        ctx.strokeStyle = s.type === 'bull' ? '#22c55e' : '#ef4444';
        ctx.setLineDash([4, 3]); ctx.beginPath(); ctx.moveTo(x1, y); ctx.lineTo(x2, y); ctx.stroke(); ctx.setLineDash([]);
        ctx.fillStyle = s.type === 'bull' ? '#4ade80' : '#f87171';
        ctx.fillText(s.label, (x1 + x2) / 2 - 8, s.type === 'bull' ? y - 4 : y + 11);
      });
    }

    const bW = Math.max(1.5, barW * 0.68);
    for (let i = startIdx; i <= endIdx; i++) {
      const c = visible[i]; if (!c) continue;
      const x = toX(i), bull = c.close >= c.open, col = bull ? '#26a69a' : '#ef5350';
      ctx.strokeStyle = col; ctx.lineWidth = 1.2;
      ctx.beginPath(); ctx.moveTo(x, toY(c.high)); ctx.lineTo(x, toY(c.low)); ctx.stroke();
      ctx.fillStyle = col;
      const yO = toY(c.open), yC = toY(c.close);
      ctx.fillRect(x - bW / 2, Math.min(yO, yC), bW, Math.max(1.2, Math.abs(yC - yO)));

      if (i % Math.max(1, Math.floor(85 / barW)) === 0) {
        const dt = new Date(c.time);
        const lbl = blind ? '??/??' : `${String(dt.getUTCDate()).padStart(2, '0')}/${String(dt.getUTCMonth() + 1).padStart(2, '0')}/${String(dt.getUTCFullYear()).slice(-2)}`;
        ctx.fillStyle = '#64748b'; ctx.font = '10px sans-serif'; ctx.textAlign = 'center';
        ctx.fillText(lbl, x, cH + 16);
      }
    }

    (draft ? [...draws, draft] : draws).forEach((d) => {
      const x1 = toX(d.i1), y1 = toY(d.p1), x2 = toX(d.i2), y2 = toY(d.p2);
      if (d.t === 'line') {
        ctx.strokeStyle = '#38bdf8'; ctx.lineWidth = 2; ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke();
      } else if (d.t === 'box') {
        ctx.fillStyle = 'rgba(168,85,247,0.18)'; ctx.strokeStyle = '#a855f7';
        ctx.fillRect(Math.min(x1, x2), Math.min(y1, y2), Math.abs(x2 - x1), Math.abs(y2 - y1));
        ctx.strokeRect(Math.min(x1, x2), Math.min(y1, y2), Math.abs(x2 - x1), Math.abs(y2 - y1));
      } else if (d.t === 'fib') {
        [0, 0.5, 0.618, 0.705, 0.79, 1].forEach((lv) => {
          const yl = toY(d.p1 + (d.p2 - d.p1) * lv);
          ctx.strokeStyle = lv === 0.705 ? '#facc15' : 'rgba(148,163,184,0.6)';
          ctx.beginPath(); ctx.moveTo(Math.min(x1, x2), yl); ctx.lineTo(Math.max(x1, x2), yl); ctx.stroke();
        });
      }
    });

    const last = visible[total - 1];
    if (last) {
      const ly = toY(last.close), col = last.close >= last.open ? '#10b981' : '#ef4444';
      ctx.strokeStyle = col; ctx.setLineDash([3, 3]); ctx.beginPath(); ctx.moveTo(0, ly); ctx.lineTo(cW, ly); ctx.stroke(); ctx.setLineDash([]);
      ctx.fillStyle = col; ctx.fillRect(cW + 1, ly - 9, pW - 2, 18);
      ctx.fillStyle = '#fff'; ctx.font = 'bold 10px monospace'; ctx.textAlign = 'left';
      ctx.fillText(blind ? 'HIDDEN' : last.close.toFixed(symbol === 'XAUUSD' ? 2 : 5), cW + 4, ly + 3);
    }

    if (cross && cross.x < cW && cross.y < cH) {
      ctx.strokeStyle = 'rgba(226,232,240,0.4)'; ctx.setLineDash([4, 4]);
      ctx.beginPath(); ctx.moveTo(cross.x, 0); ctx.lineTo(cross.x, cH); ctx.moveTo(0, cross.y); ctx.lineTo(cW, cross.y); ctx.stroke(); ctx.setLineDash([]);
    }
    ctx.strokeStyle = '#1e293b'; ctx.beginPath(); ctx.moveTo(cW, 0); ctx.lineTo(cW, H); ctx.moveTo(0, cH); ctx.lineTo(W, cH); ctx.stroke();
  }, [visible, view, ict, showFVG, showBOS, showOB, draws, draft, cross, blind, symbol, loading, status]);

  const toCoords = (cx, cy) => {
    const r = boxRef.current.getBoundingClientRect();
    const x = cx - r.left, y = cy - r.top, cW = r.width - 66, cH = r.height - 24, total = visible.length;
    const idx = Math.round(total - (cW - x) / view.barW - view.rightOff + 0.5);
    const visCount = Math.ceil(cW / view.barW) + 2;
    const endIdx = Math.min(total - 1, Math.floor(total - 1 + view.rightOff));
    const startIdx = Math.max(0, Math.floor(total - visCount + view.rightOff));
    let minP = Infinity, maxP = -Infinity;
    for (let i = startIdx; i <= endIdx; i++) {
      const c = visible[i]; if (c) { if (c.low < minP) minP = c.low; if (c.high > maxP) maxP = c.high; }
    }
    const mid = (minP + maxP) / 2 + view.panY, half = ((maxP - minP) * 0.6) / view.zoomY;
    return { x, y, idx, price: (mid + half) - (y / cH) * (half * 2) };
  };

  return (
    <div className="flex flex-col h-screen w-screen bg-[#0b0e14] text-slate-100 select-none overflow-hidden">
      <header className="flex flex-wrap items-center justify-between gap-1 px-2 py-1.5 bg-[#111622] border-b border-slate-800">
        <div className="flex items-center gap-1">
          <select value={symbol} onChange={(e) => setSymbol(e.target.value)} className="bg-slate-800 text-amber-400 font-bold text-xs px-2 py-1 rounded border border-slate-700">
            <option value="XAUUSD">{blind ? 'ASSET-X' : 'XAUUSD'}</option>
            <option value="EURUSD">{blind ? 'ASSET-Y' : 'EURUSD'}</option>
          </select>
          <div className="flex bg-slate-900 rounded p-0.5 border border-slate-800">
            {['1m', '5m', '15m', '1h', '4h', '1D'].map((t) => (
              <button key={t} onClick={() => setTf(t)} className={`px-1.5 py-0.5 text-[11px] font-semibold rounded ${tf === t ? 'bg-blue-600 text-white' : 'text-slate-400'}`}>{t}</button>
            ))}
          </div>
        </div>

        <div className="flex items-center gap-1">
          <div className="flex items-center gap-1 bg-slate-900 border border-slate-800 px-2 py-1 rounded text-[10px] font-mono">
            <Database className="w-3 h-3 text-blue-400" />
            <span>{blind ? 'BLIND' : rangeText}</span>
            {!replay && <span className={`ml-1 font-bold ${live ? 'text-emerald-400' : 'text-amber-400'}`}>{live ? '● LIVE' : 'SYNC'}</span>}
          </div>
          <button onClick={() => fileRef.current?.click()} className="p-1.5 bg-slate-800 rounded border border-slate-700 text-cyan-400"><Upload className="w-3.5 h-3.5" /></button>
          <input ref={fileRef} type="file" accept=".csv,.txt" onChange={onCSV} className="hidden" />
          <button onClick={() => setShowSet(true)} className="p-1.5 bg-slate-800 rounded border border-slate-700"><Settings className="w-3.5 h-3.5" /></button>
        </div>
      </header>

      <div className="flex flex-wrap items-center justify-between gap-1 px-2 py-1 bg-[#0e131d] border-b border-slate-800 text-[11px]">
        <div className="flex items-center gap-1">
          <button onClick={() => setShowFVG(!showFVG)} className={`px-1.5 py-0.5 rounded border ${showFVG ? 'bg-emerald-500/20 border-emerald-500 text-emerald-300' : 'border-slate-800 text-slate-500'}`}>FVG</button>
          <button onClick={() => setShowBOS(!showBOS)} className={`px-1.5 py-0.5 rounded border ${showBOS ? 'bg-green-500/20 border-green-500 text-green-300' : 'border-slate-800 text-slate-500'}`}>BOS</button>
          <button onClick={() => setShowOB(!showOB)} className={`px-1.5 py-0.5 rounded border ${showOB ? 'bg-blue-500/20 border-blue-500 text-blue-300' : 'border-slate-800 text-slate-500'}`}>OB</button>
        </div>

        <div className="flex items-center gap-1">
          <button onClick={() => setShowJump(true)} className="flex items-center gap-1 bg-indigo-600/20 text-indigo-300 border border-indigo-500/40 px-1.5 py-0.5 rounded"><Calendar className="w-3 h-3" />Date</button>
          <button onClick={doRandom} className="flex items-center gap-1 bg-purple-600/20 text-purple-300 border border-purple-500/40 px-1.5 py-0.5 rounded"><Shuffle className="w-3 h-3" />Rand</button>
          <button onClick={() => setBlind(!blind)} className={`flex items-center gap-1 px-1.5 py-0.5 rounded border ${blind ? 'bg-amber-500/25 border-amber-500 text-amber-300' : 'border-slate-800 text-slate-400'}`}>
            {blind ? <EyeOff className="w-3 h-3" /> : <Eye className="w-3 h-3" />}Blind
          </button>
          {replay && (
            <div className="flex items-center gap-1 bg-slate-900 border border-slate-700 rounded px-1">
              <button onClick={() => setRepIdx((i) => Math.max(10, (i || 10) - 1))}><SkipBack className="w-3.5 h-3.5" /></button>
              <button onClick={() => setPlaying(!playing)} className="text-emerald-400">{playing ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}</button>
              <button onClick={() => setRepIdx((i) => Math.min(tfData.length - 1, (i || 10) + 1))}><SkipForward className="w-3.5 h-3.5" /></button>
              <button onClick={() => { setReplay(false); setPlaying(false); setRepIdx(null); }} className="text-[10px] text-rose-400 font-bold ml-1">LIVE</button>
            </div>
          )}
        </div>
      </div>

      <div className="flex flex-1 overflow-hidden relative">
        <aside className="flex flex-col items-center gap-1.5 py-2 px-1 bg-[#111622] border-r border-slate-800 z-10">
          {[{ id: 'cursor', Icon: Crosshair }, { id: 'line', Icon: LineIcon }, { id: 'box', Icon: Square }, { id: 'fib', Icon: Sliders }].map(({ id, Icon }) => (
            <button key={id} onClick={() => setTool(id)} className={`p-1.5 rounded ${tool === id ? 'bg-blue-600 text-white' : 'text-slate-400'}`}><Icon className="w-4 h-4" /></button>
          ))}
          <button onClick={() => setView((v) => ({ ...v, barW: Math.min(48, v.barW * 1.25) }))} className="p-1.5 text-slate-400"><Plus className="w-4 h-4" /></button>
          <button onClick={() => setView((v) => ({ ...v, barW: Math.max(2, v.barW * 0.8) }))} className="p-1.5 text-slate-400"><Minus className="w-4 h-4" /></button>
          <button onClick={() => setView({ barW: 10, rightOff: 5, zoomY: 1, panY: 0 })} className="p-1.5 text-slate-400"><RotateCcw className="w-4 h-4" /></button>
          <button onClick={() => setDraws([])} className="p-1.5 text-rose-400 mt-auto"><Trash2 className="w-4 h-4" /></button>
        </aside>

        <div
          ref={boxRef}
          onPointerDown={(e) => {
            const c = toCoords(e.clientX, e.clientY);
            if (tool !== 'cursor') { setDraft({ t: tool, i1: c.idx, p1: c.price, i2: c.idx, p2: c.price }); return; }
            gest.current = { ...gest.current, drag: true, sx: e.clientX, sOff: view.rightOff };
            setCross({ x: c.x, y: c.y });
          }}
          onPointerMove={(e) => {
            const c = toCoords(e.clientX, e.clientY);
            setCross({ x: c.x, y: c.y });
            if (draft) { setDraft((p) => ({ ...p, i2: c.idx, p2: c.price })); return; }
            if (gest.current.drag) setView((v) => ({ ...v, rightOff: Math.max(-visible.length + 5, gest.current.sOff + (e.clientX - gest.current.sx) / view.barW) }));
          }}
          onPointerUp={() => {
            if (draft) { setDraws((p) => [...p, draft]); setDraft(null); setTool('cursor'); }
            gest.current.drag = false;
          }}
          onTouchStart={(e) => {
            if (e.touches.length === 2) {
              gest.current.pinch = true; gest.current.drag = false;
              gest.current.dist = Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY);
              gest.current.sBarW = view.barW;
            }
          }}
          onTouchMove={(e) => {
            if (e.touches.length === 2 && gest.current.pinch) {
              const d = Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY);
              setView((v) => ({ ...v, barW: Math.max(2, Math.min(48, gest.current.sBarW * (d / Math.max(1, gest.current.dist)))) }));
            }
          }}
          onTouchEnd={() => { gest.current.pinch = false; }}
          className="flex-1 relative touch-none overflow-hidden"
        >
          <canvas ref={canvasRef} className="block w-full h-full" />
          <div className="absolute top-2 left-2 flex gap-1.5 z-10">
            <button onClick={() => setOrders((p) => [{ side: 'SELL', id: Date.now() }, ...p])} className="bg-rose-600/90 text-white font-bold text-xs px-2.5 py-1 rounded">SELL</button>
            <button onClick={() => setOrders((p) => [{ side: 'BUY', id: Date.now() }, ...p])} className="bg-emerald-600/90 text-white font-bold text-xs px-2.5 py-1 rounded">BUY</button>
            {orders.length > 0 && <span className="bg-slate-900/90 border border-slate-700 text-[11px] px-2 py-1 rounded">Orders: {orders.length}</span>}
          </div>
        </div>
      </div>

      {showJump && (
        <div className="fixed inset-0 bg-black/70 flex items-center justify-center z-50 p-4">
          <div className="bg-[#151b28] border border-slate-700 rounded-xl p-4 w-full max-w-xs">
            <div className="flex justify-between mb-2"><span className="font-bold text-sm">วาร์ปไปวันที่ (2013–Now)</span><button onClick={() => setShowJump(false)}><X className="w-4 h-4" /></button></div>
            <input value={jumpDate} onChange={(e) => setJumpDate(e.target.value)} placeholder="10/06/2013" className="w-full bg-slate-900 border border-slate-700 rounded px-3 py-2 text-sm font-mono mb-3" />
            <button onClick={doJumpDate} className="w-full py-2 text-xs font-bold bg-indigo-600 rounded">ตัดกราฟไปวันนี้</button>
          </div>
        </div>
      )}

      {showSet && (
        <div className="fixed inset-0 bg-black/70 flex items-center justify-center z-50 p-4">
          <div className="bg-[#151b28] border border-slate-700 rounded-xl p-4 w-full max-w-xs space-y-2 text-xs">
            <div className="flex justify-between mb-2"><span className="font-bold text-sm">จัดการฐานข้อมูล 2013–Now</span><button onClick={() => setShowSet(false)}><X className="w-4 h-4" /></button></div>
            <button onClick={() => { setShowSet(false); syncData(symbol, true); }} className="flex items-center justify-center gap-1 w-full bg-blue-600 py-2 rounded font-bold"><RefreshCw className="w-3.5 h-3.5" />ซิงค์ประวัติราคา 2013–Now ใหม่</button>
            <button onClick={async () => { await clearCandles(symbol); setRaw([]); setShowSet(false); }} className="flex items-center justify-center gap-1 w-full bg-rose-600/20 text-rose-300 border border-rose-500/40 py-2 rounded"><Trash2 className="w-3.5 h-3.5" />ล้างข้อมูลในเครื่อง</button>
          </div>
        </div>
      )}
    </div>
  );
}
