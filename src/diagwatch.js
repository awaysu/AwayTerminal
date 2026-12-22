// 「畫面停在最後一行」的診斷（2.1.13）：下次再發生時，要能從 diag.log 看出資料停在哪一段。
//
// 一段輸出從程式到螢幕要過這幾關：
//
//   程式 → PTY 讀取執行緒 → pump（output.rs）→ tauri channel（IPC）→ OutputChannel（outchannel.js）
//        → terminal.js writeOutput → xterm 輸出佇列／parser → 渲染器（WebGL／DOM）
//
// 每一關都有計數：後端的 `out_stats`（pushed／sent）、channel 的 recvBytes、交給 xterm 的 bytes、
// xterm 的 onWriteParsed／onRender。這裡做三件事，全部只寫診斷檔、**不改任何行為**：
//
//   1. 啟動時記一行環境（WebView 版本等），沒人接住的例外也記下來。
//   2. 每 3 秒對一次帳（視窗看得見時）：後端送出的比前端收到的多、而且差額連續兩輪沒變
//      ＝有東西掉在 IPC → 記一行 `[stall]`。pump 有緩衝卻沒在送也記。
//   3. 使用者按「畫面 ▾ → 重置」時（＝他覺得畫面不對）記一份完整快照，1.5 秒後再記一份並比較：
//      重置會對程式送 resize、程式會整個重繪，所以這 1.5 秒內每一關都應該有進度——
//      哪一關沒動，就是卡在哪一關，直接寫出判斷。

import { liveChannels } from './outchannel.js';
import { atlasStats } from './atlasguard.js';

const TICK_MS = 3000;
const RESCUE_WAIT_MS = 1500;
const MAX_ERROR_LINES = 200;

let invokeFn = null;
let diagFn = () => {};
let rendererFn = () => '?';
let timer = 0;

/** id → { term, toTerm, parsed, parsedN, rendered, renderedN } */
const terms = new Map();
/** id → { deficit, same, reported } */
const ipcWatch = new Map();
/** id → { sent, buffered, same, reported } */
const pumpWatch = new Map();

const key = (id) => String(id);

function rec(id) {
  const k = key(id);
  let r = terms.get(k);
  if (!r) {
    r = { term: null, toTerm: 0, parsed: 0, parsedN: 0, rendered: 0, renderedN: 0 };
    terms.set(k, r);
  }
  return r;
}

/** bridge.js：這些 bytes 已經交給 terminal.js 的 writeOutput。 */
export function noteToTerm(id, n) {
  rec(id).toTerm += n;
}

/** main.js（`AwayWebgl`）：開始記這個 pane 的解析／繪製時間。 */
export function watchTerm(term, id) {
  const r = rec(id);
  r.term = term;
  const subs = [];
  try {
    subs.push(
      term.onWriteParsed(() => {
        r.parsed = performance.now();
        r.parsedN++;
      })
    );
    subs.push(
      term.onRender(() => {
        r.rendered = performance.now();
        r.renderedN++;
      })
    );
  } catch {
    /* xterm 沒有這兩個事件就算了，快照裡會是 -1 */
  }
  term.loadAddon({
    activate() {},
    dispose() {
      for (const s of subs) {
        try {
          s.dispose();
        } catch {
          /* 正在關 */
        }
      }
      terms.delete(key(id));
      ipcWatch.delete(key(id));
      pumpWatch.delete(key(id));
    },
  });
}

function channelOf(id) {
  for (const ch of liveChannels) if (key(ch.label) === key(id)) return ch;
  return null;
}

async function rustStats() {
  if (!invokeFn) return [];
  try {
    return (await invokeFn('out_stats')) || [];
  } catch {
    return [];
  }
}

const ago = (t) => (t ? Math.round(performance.now() - t) : -1);

/** 這個 session 各關的計數（純資料，方便比較與測試）。 */
export function collect(id, rust) {
  const r = terms.get(key(id)) || null;
  const ch = channelOf(id);
  const c = ch ? ch.snapshot() : null;
  const term = r && r.term;
  let queue = -1;
  let queueBytes = -1;
  let guardErr = -1;
  let size = '?';
  let shown = false;
  try {
    const wb = term && term._core && term._core._writeBuffer;
    if (wb && Array.isArray(wb._writeBuffer)) {
      queue = wb._writeBuffer.length - (wb._bufferOffset || 0);
      if (typeof wb._pendingData === 'number') queueBytes = wb._pendingData;
    }
    if (term && term.__awayWriteGuard) guardErr = term.__awayWriteGuard.errors;
    if (term) size = `${term.cols}x${term.rows}`;
    shown = !!(term && term.element && term.element.offsetParent !== null);
  } catch {
    /* 私有欄位對不上就留 -1 */
  }
  return {
    id: key(id),
    rust: rust || null,
    ch: c,
    toTerm: r ? r.toTerm : -1,
    queue,
    queueBytes,
    guardErr,
    parsedN: r ? r.parsedN : -1,
    renderedN: r ? r.renderedN : -1,
    parsedAgo: r ? ago(r.parsed) : -1,
    renderedAgo: r ? ago(r.rendered) : -1,
    shown,
    size,
    atlas: term ? atlasStats(term) : null,
    visible: typeof document !== 'undefined' ? document.visibilityState : '?',
  };
}

export function format(s) {
  const b = s.rust;
  const c = s.ch;
  const rust = b
    ? `pushed=${b.pushed} sent=${b.sent}/${b.chunks}包 buffered=${b.buffered} dropped=${b.dropped} sendErr=${b.sendErrors} stopped=${b.stopped} draining=${b.draining}`
    : '（查不到）';
  const chan = c
    ? `recv=${c.recvBytes}/${c.received}包 next=${c.next} pending=${c.pending} skipped=${c.skipped} late=${c.late} errors=${c.errors} 轉換=${c.converted}包/${c.convertedBytes}bytes 距上次收到=${c.idleMs}ms`
    : '（已關閉或還沒建立）';
  const a = s.atlas;
  const atlas = a ? ` 字形快取=${a.pages}頁/${a.glyphs}字 合併=${a.merges} 清空=${a.resets}` : '';
  return (
    `後端 ${rust}｜channel ${chan}｜` +
    `xterm 交付=${s.toTerm} 佇列=${s.queue}段/${s.queueBytes}bytes guardErr=${s.guardErr} 解析=${s.parsedN}次(${s.parsedAgo}ms前) 繪製=${s.renderedN}次(${s.renderedAgo}ms前)｜` +
    `畫面 視窗=${s.visible} pane顯示=${s.shown} 尺寸=${s.size} renderer=${rendererFn()}${atlas}`
  );
}

/**
 * 重置前後兩份快照 → 哪一關沒動。重置會讓程式重繪，所以每一關都應該有進度。
 * 只在「前一關有動、這一關沒動」時下判斷。
 */
export function verdict(a, b) {
  if (!a.rust || !b.rust) return '後端查不到這條連線（分頁已關或 pump 不存在）';
  const dPushed = b.rust.pushed - a.rust.pushed;
  const dSent = b.rust.sent - a.rust.sent;
  const dDropped = b.rust.dropped - a.rust.dropped;
  const dRecv = (b.ch ? b.ch.recvBytes : 0) - (a.ch ? a.ch.recvBytes : 0);
  const dTo = b.toTerm - a.toTerm;
  const dParsed = b.parsedN - a.parsedN;
  const dRender = b.renderedN - a.renderedN;
  const d = `Δpushed=${dPushed} Δsent=${dSent} Δdropped=${dDropped} Δrecv=${dRecv} Δ交付=${dTo} Δ解析=${dParsed} Δ繪製=${dRender}`;
  let v;
  if (dDropped > 0 || b.rust.stopped) v = '卡在 pump：輸出管線已停，程式的輸出被丟掉';
  else if (dPushed <= 0) v = '程式沒有新輸出（resize 之後沒有重繪）——PTY／程式那一端沒有送資料';
  else if (dSent <= 0) v = '卡在 pump：後端收到程式的輸出，但沒有送給前端';
  else if (!b.ch) v = '前端沒有這條連線的 channel';
  else if (dRecv < dSent) v = `卡在 IPC：後端送了 ${dSent} bytes，前端只收到 ${dRecv} bytes`;
  else if (dTo <= 0) v = '卡在 channel → terminal.js：收到了但沒有交給 xterm（排在 pending，或 pane 還沒建好）';
  else if (dParsed <= 0) v = '卡在 xterm 輸出佇列：資料交給 xterm 了但沒有被解析';
  else if (dRender <= 0 && b.shown && b.visible === 'visible') v = '卡在渲染：資料都解析了，但畫面沒有重繪';
  else v = '每一關都有進度（這次資料有流到畫面）';
  return `${v}｜${d}`;
}

/** 「畫面 ▾ → 重置」：記快照、1.5 秒後再記一份並寫出判斷。 */
export function rescueSnapshot(id) {
  (async () => {
    const before = collect(id, (await rustStats()).find((x) => key(x.id) === key(id)));
    diagFn(`[snap] session ${key(id)} 重置前｜${format(before)}`);
    await new Promise((r) => setTimeout(r, RESCUE_WAIT_MS));
    const after = collect(id, (await rustStats()).find((x) => key(x.id) === key(id)));
    diagFn(`[snap] session ${key(id)} 重置後 ${RESCUE_WAIT_MS / 1000} 秒｜${format(after)}`);
    diagFn(`[snap] session ${key(id)} 判斷：${verdict(before, after)}`);
  })().catch(() => {});
}

/**
 * 對帳一輪（純函式，測試直接呼叫）。回傳要寫的診斷行。
 * @param {any[]} stats  後端 `out_stats`
 * @param {(id: string) => any} snapOf  拿 channel 的 snapshot（沒有回 null）
 */
export function reconcile(stats, snapOf) {
  const lines = [];
  for (const b of stats) {
    const k = key(b.id);
    const c = snapOf(k);

    // IPC：後端送的比前端收的多，差額連續兩輪沒變（正在傳的資料幾毫秒就到，不會停兩輪）
    if (c) {
      const deficit = b.sent - c.recvBytes;
      const w = ipcWatch.get(k) || { deficit: 0, same: 0, reported: 0 };
      if (deficit > 0 && deficit === w.deficit) w.same++;
      else w.same = 0;
      w.deficit = deficit;
      if (deficit > 0 && w.same >= 2 && w.reported !== deficit) {
        w.reported = deficit;
        lines.push(
          `[stall] session ${k} 掉在 IPC：後端已送 ${b.sent} bytes／${b.chunks} 包，前端只收到 ${c.recvBytes} bytes／${c.received} 包` +
            `（差 ${deficit} bytes，已持續 ${(w.same * TICK_MS) / 1000} 秒以上）｜channel next=${c.next} pending=${c.pending} skipped=${c.skipped} late=${c.late}`
        );
      }
      if (deficit <= 0) w.reported = 0;
      ipcWatch.set(k, w);
    }

    // pump：有緩衝卻沒在送
    const p = pumpWatch.get(k) || { sent: -1, buffered: 0, same: 0, reported: false };
    if (b.buffered > 0 && b.sent === p.sent) p.same++;
    else {
      p.same = 0;
      p.reported = false;
    }
    p.sent = b.sent;
    p.buffered = b.buffered;
    if (p.same >= 2 && !p.reported) {
      p.reported = true;
      lines.push(
        `[stall] session ${k} 卡在 pump：緩衝裡有 ${b.buffered} bytes 但 ${(p.same * TICK_MS) / 1000} 秒沒有送出` +
          `（sent=${b.sent} stopped=${b.stopped} draining=${b.draining} sendErr=${b.sendErrors}）`
      );
    }
    pumpWatch.set(k, p);
  }
  return lines;
}

async function tick() {
  // 看不見時計時器與 IPC 都會被節流，對帳沒有意義
  if (document.visibilityState !== 'visible') return;
  const stats = await rustStats();
  if (!stats.length) return;
  const lines = reconcile(stats, (k) => {
    const ch = channelOf(k);
    return ch ? ch.snapshot() : null;
  });
  for (const l of lines) diagFn(l);
}

/**
 * main.js 啟動時呼叫一次。
 * @param {{ invoke: Function, diag: (msg: string) => void, renderer?: () => string }} o
 */
export function initDiagWatch(o) {
  if (timer) return;
  invokeFn = o.invoke;
  diagFn = o.diag;
  if (o.renderer) rendererFn = o.renderer;

  diagFn(
    `[start] UA=${navigator.userAgent}｜dpr=${window.devicePixelRatio} cores=${navigator.hardwareConcurrency} lang=${navigator.language}`
  );

  // 沒人接住的例外：以前只有 dev 的 console 看得到
  let errors = 0;
  let last = -Infinity;
  const note = (kind, text) => {
    const now = performance.now();
    if (errors >= MAX_ERROR_LINES || now - last < 1000) return;
    last = now;
    errors++;
    diagFn(`[${kind}] ${String(text).split('\n').slice(0, 6).join(' | ').slice(0, 800)}`);
  };
  window.addEventListener('error', (e) => {
    const err = e && e.error;
    note('uncaught', err && err.stack ? err.stack : `${e && e.message} @ ${e && e.filename}:${e && e.lineno}`);
  });
  window.addEventListener('unhandledrejection', (e) => {
    const r = e && e.reason;
    note('unhandledrejection', r && r.stack ? r.stack : r);
  });

  timer = setInterval(() => {
    tick().catch(() => {});
  }, TICK_MS);
}

/** 測試用。 */
export const _internals = { TICK_MS, ipcWatch, pumpWatch, terms };
