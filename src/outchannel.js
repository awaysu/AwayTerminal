// 連線輸出用的 Channel：一包沒送到，分頁不可以從此停住（2.1.13）。
//
// 2.1.12 修過一次「畫面停在最後下指令那一行」（writeguard.js：xterm 的輸出佇列卡住），
// 但同樣的畫面在 2.1.12 又出現，而且診斷檔是空的——xterm 的佇列根本沒卡，是**資料沒進來**。
//
// 原因在 tauri 自己的 `Channel`（@tauri-apps/api 2.12 `core.js`）：它照編號依序交付，
// 編號接不上的先放進 `#pendingMessages` 等前面那一包。有兩條路會讓「前面那一包」永遠不來：
//
//   1. 大於等於 1024 bytes 的輸出不是直接送，而是後端 eval 一段
//      `invoke('plugin:__TAURI_CHANNEL__|fetch').then(交付).catch(console.error)`
//      （tauri `ipc/channel.rs`）。這個 invoke 只要失敗一次，那一包就沒了，只留一行
//      console.error（安裝版看不到）。
//   2. `onmessage` 裡拋例外：`core.js` 是「先呼叫 onmessage、再把編號加一」，拋了就不會加一。
//
// 兩條路的下場一樣：之後每一包的編號都對不上，全部排進 pending、**永遠不交付**。
// 程式其實還在跑、打字也照樣送出，但畫面停在出事那一刻；「重置」「清除」只動得到 xterm，
// 救不了還沒進到 xterm 的資料。
//
// 這裡自己實作同一個協定（後端完全不用改：它只認 `__CHANNEL__:<callback id>`），差別只有：
//   - `onmessage` 拋例外照樣往下走（記一行診斷）。
//   - 缺的那一包等了 GAP_MS 還沒來 → 記一行診斷、跳過它、把後面排著的補上。
//     最多掉一包輸出（畫面可能缺一塊，「重置」或程式下一次重繪就回來），不會整個分頁停住。
//   - 跳過之後才到的那一包直接丟掉（補在後面只會把畫面弄亂）。

import { transformCallback, SERIALIZE_TO_IPC_FN } from '@tauri-apps/api/core';

/** 缺的那一包等多久才放棄。正常的 fetch 是幾毫秒；這個值只在真的掉包時才會用到。 */
const GAP_MS = 2000;
/** 時間到之後再讓出一輪：主執行緒剛忙完時，那一包的回覆可能已經排在 task queue 裡。 */
const GRACE_MS = 100;

/** 還開著的 channel（diagwatch.js 的快照與卡住偵測用）。 */
export const liveChannels = new Set();

export class OutputChannel {
  /**
   * @param {object} [opts]
   * @param {(message: any) => void} [opts.onmessage]
   * @param {(msg: string) => void} [opts.report]  寫進診斷檔
   * @param {() => string|number|null} [opts.label]  診斷用的名字（session id）
   * @param {number} [opts.gapMs]
   */
  constructor(opts = {}) {
    this.onmessage = opts.onmessage || (() => {});
    this._report = opts.report || (() => {});
    this._label = opts.label || (() => '?');
    this._gapMs = typeof opts.gapMs === 'number' ? opts.gapMs : GAP_MS;
    this._graceMs = typeof opts.graceMs === 'number' ? opts.graceMs : GRACE_MS;
    this._next = 0;
    /** @type {Map<number, any>} */
    this._pending = new Map();
    this._endIndex = undefined;
    this._timer = 0;
    this._closed = false;
    /** 統計（診斷與測試用）。 */
    this.stats = { delivered: 0, skipped: 0, late: 0, errors: 0, received: 0, recvBytes: 0, lastRecv: 0 };
    this.id = transformCallback((raw) => this._receive(raw));
    liveChannels.add(this);
  }

  /** 診斷用的名字（session id；還不知道時是 null）。 */
  get label() {
    return this._label();
  }

  /**
   * 目前的狀態（診斷用）。`recvBytes`／`received` 只算二進位訊息（＝後端 pump 送的畫面資料），
   * 可以直接和後端 `out_stats` 的 `sent`／`chunks` 對。
   */
  snapshot() {
    const s = this.stats;
    return {
      next: this._next,
      pending: this._pending.size,
      received: s.received,
      recvBytes: s.recvBytes,
      delivered: s.delivered,
      skipped: s.skipped,
      late: s.late,
      errors: s.errors,
      idleMs: s.lastRecv ? Math.round(performance.now() - s.lastRecv) : -1,
    };
  }

  _receive(raw) {
    if (this._closed || !raw) return;
    const index = raw.index;
    if ('end' in raw) {
      if (index <= this._next) this.cleanupCallback();
      else this._endIndex = index;
      return;
    }
    const size = sizeOf(raw.message);
    if (size || raw.message instanceof ArrayBuffer) {
      this.stats.received++;
      this.stats.recvBytes += size;
      this.stats.lastRecv = performance.now();
    }
    if (index === this._next) {
      this._deliver(raw.message);
      this._next++;
      this._drain();
    } else if (index < this._next) {
      // 已經放棄的那一包現在才到
      this.stats.late++;
      this._say(`第 ${index} 包在跳過之後才到，丟掉（${sizeOf(raw.message)} bytes）`);
    } else {
      this._pending.set(index, raw.message);
      this._arm();
    }
  }

  _deliver(message) {
    this.stats.delivered++;
    try {
      this.onmessage(message);
    } catch (e) {
      // 不可以讓例外跑出去：編號照樣要往下走，否則後面全部卡住
      this.stats.errors++;
      this._say(`處理第 ${this._next} 包時例外（這包略過，繼續後面的輸出）：${describe(e)}`);
    }
  }

  _drain() {
    while (this._pending.has(this._next)) {
      const m = this._pending.get(this._next);
      this._pending.delete(this._next);
      this._deliver(m);
      this._next++;
    }
    if (this._pending.size === 0) this._disarm();
    else this._arm(true); // 有進度：重新計時
    if (this._endIndex !== undefined && this._next >= this._endIndex) this.cleanupCallback();
  }

  _arm(restart = false) {
    if (this._timer) {
      if (!restart) return;
      clearTimeout(this._timer);
    }
    const waitingFor = this._next;
    this._timer = setTimeout(() => {
      this._timer = 0;
      if (this._closed || this._next !== waitingFor || this._pending.size === 0) return;
      // 再讓一輪，確定不是「回覆已經排在佇列裡、只是還沒輪到」
      this._timer = setTimeout(() => {
        this._timer = 0;
        if (this._closed || this._next !== waitingFor || this._pending.size === 0) return;
        this._skip();
      }, this._graceMs);
    }, this._gapMs);
  }

  _disarm() {
    if (this._timer) clearTimeout(this._timer);
    this._timer = 0;
  }

  /** 缺的那幾包放棄：跳到排著的最小編號，把後面的補上。 */
  _skip() {
    let min = Infinity;
    for (const k of this._pending.keys()) if (k < min) min = k;
    if (!Number.isFinite(min)) return;
    const lost = min - this._next;
    this.stats.skipped += lost;
    this._say(
      `第 ${this._next} 包等了 ${Math.round((this._gapMs + this._graceMs) / 100) / 10} 秒沒送到 → 跳過 ${lost} 包，補上後面排著的 ${this._pending.size} 包`
    );
    this._next = min;
    this._drain();
  }

  _say(msg) {
    try {
      this._report(`[outchannel] session ${this._label()} ${msg}`);
    } catch {
      /* 診斷自己不可以出事 */
    }
  }

  cleanupCallback() {
    if (this._closed) return;
    this._closed = true;
    liveChannels.delete(this);
    this._disarm();
    this._pending.clear();
    try {
      window.__TAURI_INTERNALS__.unregisterCallback(this.id);
    } catch {
      /* webview 正在關 */
    }
  }

  [SERIALIZE_TO_IPC_FN]() {
    return `__CHANNEL__:${this.id}`;
  }

  toJSON() {
    return this[SERIALIZE_TO_IPC_FN]();
  }
}

function sizeOf(m) {
  if (m && typeof m.byteLength === 'number') return m.byteLength;
  return 0;
}

function describe(e) {
  if (!e) return String(e);
  const s = e.stack || e.message || String(e);
  return String(s).split('\n').slice(0, 6).join(' | ');
}

// 後端送大包時用的是 `.catch(console.error)`——掉包的真正原因只會出現在 console。
// 安裝版沒有 console，所以把「跟 channel 有關」的 console.error 也抄一份進診斷檔。
let teeInstalled = false;
/** @param {(msg: string) => void} report */
export function teeChannelErrors(report) {
  if (teeInstalled) return;
  teeInstalled = true;
  const orig = console.error;
  let last = -Infinity;
  console.error = function (...args) {
    try {
      const text = args.map((a) => (a && a.stack ? a.stack : typeof a === 'string' ? a : safeJson(a))).join(' ');
      const now = performance.now();
      if (now - last >= 1000) {
        last = now;
        report(`[console.error] ${text.slice(0, 600)}`);
      }
    } catch {
      /* 不影響原本的 console.error */
    }
    return orig.apply(this, args);
  };
}

function safeJson(a) {
  try {
    return JSON.stringify(a);
  } catch {
    return String(a);
  }
}

/** 測試用。 */
export const _internals = { GAP_MS, GRACE_MS };
