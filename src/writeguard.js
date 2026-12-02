// 分頁「畫面停在最後下指令那一行、重置／清除都沒用」的保護（2.1.12）。
//
// 原因：xterm 6 的 `WriteBuffer._innerWrite()` 沒有 try/catch。解析某一段輸出時只要拋一次例外
// （parser handler、事件 listener、renderer 任何一處），這一輪就中斷：`_writeBuffer` 還留著沒處理完
// 的資料，而 `write()` 只有在佇列**是空的**時候才排下一輪 `_innerWrite`——佇列永遠不空，
// 就永遠不會再排。之後 PTY 送來的輸出、「重置」寫進去的控制碼全部排在後面不處理，
// 程式其實還在跑、打字也照樣送出，但畫面停在出事那一刻（通常就是剛按 Enter 的那一行：
// 使用者打字後的第一段輸出是在 `write()` 裡同步解析的）。
// 「清除」走 `term.clear()`（不經佇列），只會把游標那一行搬到最上面，所以看起來還是那一行。
//
// 做法（不改 terminal.js 的輸入／輸出邏輯）：
//   1. 包住 `_action`（＝解析一段輸出）：拋例外就記下來、當這段處理完，佇列繼續跑。
//      最多丟掉出事那一段剩下的字，不會整個分頁停住。
//   2. 看門狗：視窗看得見時，佇列頭同一段資料停了 3 秒以上（沒有 async handler 的情況下不可能）
//      → 跳過那一段、重新啟動佇列。這是 1. 沒蓋到的路（例如 write callback 拋例外）的保險。
//   3. `kick(term)`：「重置」時立刻做一次 2. 的檢查，不等看門狗。
//
// 動到的是 xterm 的私有欄位（`_core._writeBuffer` 的 `_action`／`_innerWrite`／`_writeBuffer`／
// `_bufferOffset`／`_pendingData`）。名字對不上（xterm 升版改掉了）就整個不掛，回報一行 log，
// 行為退回原本的 xterm——升級 xterm 時要跑 `scripts/test-writeguard.mjs` 確認。

const STALL_MS = 3000;
const CHECK_MS = 1000;
const REPORT_GAP_MS = 5000;

/** @type {Set<any>} */
const guarded = new Set();
let timer = 0;

function writeBufferOf(term) {
  const wb = term && term._core && term._core._writeBuffer;
  if (!wb) return null;
  if (typeof wb._action !== 'function' || typeof wb._innerWrite !== 'function') return null;
  if (!Array.isArray(wb._writeBuffer) || typeof wb._bufferOffset !== 'number') return null;
  return wb;
}

function describe(e) {
  if (!e) return String(e);
  const s = e.stack || e.message || String(e);
  return String(s).split('\n').slice(0, 6).join(' | ');
}

/**
 * 解析到一半拋例外時，parser 停在當時的狀態（例如 OSC 字串進行中）——不重設的話，後面所有輸出
 * 都會被當成那個 OSC 的內容吃掉，畫面一樣不動。重設回 GROUND（等於這個控制序列作廢）。
 */
function resetParser(term) {
  const p = term._core && term._core._inputHandler && term._core._inputHandler._parser;
  if (!p) return;
  try {
    p.reset();
  } catch {
    // reset 會對進行中的 OSC／DCS handler 呼叫 end(false)，那裡又拋的話就硬清
    try {
      p.currentState = p.initialState;
      for (const sub of [p._oscParser, p._dcsParser]) {
        if (!sub) continue;
        sub._state = 0;
        sub._active = [];
        sub._id = -1;
        if (sub._stack) sub._stack.paused = false;
      }
    } catch {
      /* 沒辦法了，至少佇列還會繼續 */
    }
  }
}

/** 佇列頭那一段跳過、重新啟動佇列。回傳有沒有動手。 */
function unstick(st, why) {
  const wb = st.wb;
  if (wb._writeBuffer.length <= wb._bufferOffset) return false;
  const head = wb._writeBuffer[wb._bufferOffset];
  wb._bufferOffset++;
  if (typeof wb._pendingData === 'number' && head && typeof head.length === 'number') {
    wb._pendingData = Math.max(0, wb._pendingData - head.length);
  }
  st.report(`[writeguard] pane ${st.id} 輸出佇列卡住（${why}）→ 跳過一段 ${head ? head.length : 0} bytes，重新啟動`);
  st.headRef = null;
  try {
    wb._innerWrite();
  } catch (e) {
    st.report(`[writeguard] pane ${st.id} 重新啟動佇列時又出錯：${describe(e)}`);
  }
  return true;
}

function check(st) {
  const wb = st.wb;
  if (wb._writeBuffer.length <= wb._bufferOffset) {
    st.headRef = null;
    return false;
  }
  const head = wb._writeBuffer[wb._bufferOffset];
  const now = performance.now();
  if (st.headRef !== head || st.headOffset !== wb._bufferOffset) {
    st.headRef = head;
    st.headOffset = wb._bufferOffset;
    st.headSince = now;
    return false;
  }
  // 有 async handler 在等（例如之後加了 image addon）時佇列頭本來就會停著——那不是卡住
  if (st.asyncPending) return false;
  if (now - st.headSince >= STALL_MS) return unstick(st, `${Math.round((now - st.headSince) / 1000)} 秒沒有進度`);
  return false;
}

function tick() {
  // 視窗看不見時計時器會被節流，佇列本來就會慢——不判斷
  if (document.visibilityState !== 'visible') {
    for (const st of guarded) st.headRef = null;
    return;
  }
  for (const st of guarded) {
    try {
      check(st);
    } catch {
      /* 看門狗自己不可以出事 */
    }
  }
}

/**
 * 掛上保護（`term.open()` 之後）。
 * @param {any} term
 * @param {string|number} id
 * @param {(msg: string) => void} report  寫進診斷檔／log
 * @returns {boolean} 有沒有掛上
 */
export function guardWrites(term, id, report = () => {}) {
  const wb = writeBufferOf(term);
  if (!wb) {
    report(`[writeguard] pane ${id}：xterm 內部結構對不上，沒有掛保護`);
    return false;
  }
  const st = { term, id, wb, report, headRef: null, headOffset: -1, headSince: 0, asyncPending: false, errors: 0, lastReport: -Infinity };
  term.__awayWriteGuard = st;

  const action = wb._action;
  wb._action = function (data, promiseResult) {
    let r;
    try {
      r = action.call(this, data, promiseResult);
    } catch (e) {
      resetParser(term);
      st.errors++;
      const now = performance.now();
      if (now - st.lastReport >= REPORT_GAP_MS) {
        st.lastReport = now;
        report(`[writeguard] pane ${id} 解析輸出時例外（累計 ${st.errors} 次；這段剩下的字略過，繼續處理後面的輸出）：${describe(e)}`);
      }
      return undefined;
    }
    if (r && typeof r.then === 'function') {
      st.asyncPending = true;
      r.then(
        () => (st.asyncPending = false),
        () => (st.asyncPending = false)
      );
    }
    return r;
  };

  guarded.add(st);
  // 分頁關閉（term.dispose()）時一起收掉
  term.loadAddon({
    activate() {},
    dispose() {
      guarded.delete(st);
      if (!guarded.size && timer) {
        clearInterval(timer);
        timer = 0;
      }
    },
  });
  if (!timer) timer = setInterval(tick, CHECK_MS);
  return true;
}

/**
 * 「重置」用：佇列頭有資料，0.4 秒後還是同一段（正常的佇列一個 setTimeout 就會吃掉）
 * → 跳過那段、重新啟動，不等看門狗的 3 秒。回傳 Promise<有沒有動手>。
 */
export function kickWrites(term) {
  const st = term && term.__awayWriteGuard;
  if (!st) return Promise.resolve(false);
  const wb = st.wb;
  if (wb._writeBuffer.length <= wb._bufferOffset) return Promise.resolve(false);
  const head = wb._writeBuffer[wb._bufferOffset];
  const off = wb._bufferOffset;
  return new Promise((resolve) => {
    setTimeout(() => {
      try {
        if (!guarded.has(st) || st.asyncPending) return resolve(false);
        if (wb._bufferOffset !== off || wb._writeBuffer[wb._bufferOffset] !== head) return resolve(false);
        resolve(unstick(st, '重置'));
      } catch {
        resolve(false);
      }
    }, 400);
  });
}

/** 測試用。 */
export const _internals = { STALL_MS, tick, guarded };
