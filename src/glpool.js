// WebGL context 的名額管理（2.1.11）。
//
// 為什麼需要：Chromium（WebView2）與 WebKit 同一個頁面最多只給 **16 個** WebGL context，
// 第 17 個一建立，**最舊的那個**就被瀏覽器強制收回（console：`Too many active WebGL contexts.
// Oldest context will be lost`）。而我們每個 pane 一個 `WebglAddon`＝一個 context，而且：
//
//   1. `WebglAddon.dispose()` 不會釋放 context——要等 GC。所以**關掉的分頁仍然佔名額**：
//      從程式啟動算起「累計」開到第 17 個分頁（代理團隊一次就 4 個），開最久的那個分頁
//      （通常正是一直在用的那個）畫面就被收回。
//   2. 被收回之後 xterm 的 WebGL renderer 先等 3 秒看 context 會不會回來，這 3 秒畫面是
//      壞掉的 canvas、完全不更新（程式其實還在跑）；等不到才通知 `onContextLoss`，舊版在那裡
//      卸掉 addon 退回 DOM——從此那個分頁永遠是比較慢的 DOM 繪製，而且 DOM 的格寬和 WebGL
//      不同（WebGL 把字寬 floor 到整數裝置像素），沒有重新 fit 就會欄數對不上。
//
//   （無頭 Edge 實測：開關 16 個分頁後第一個分頁 `webglcontextlost`，3 秒後才 `onContextLoss`。）
//
// 做法：
//   - **釋放**：卸 addon 時自己呼叫 `WEBGL_lose_context.loseContext()`，名額馬上還回去，不等 GC；
//     分頁關閉（`term.dispose()`）時也一樣。
//   - **上限**：同時最多 `max` 個 pane 用 WebGL（預設 12，離 16 留餘裕）。超過時把「看不到、
//     最久沒顯示」的 pane 的 addon 卸掉（它退回 DOM，反正看不到），等它再顯示時拿回來。
//     12 個以內的使用情境行為和以前完全一樣：建立時就掛上、不會被換掉。
//   - **被收回時**：直接聽 canvas 的 `webglcontextlost`（不等 xterm 的 3 秒），立刻卸掉 addon
//     讓畫面由 DOM 接手，0.3 秒後再掛一個新的 WebGL。短時間內連續被收回（GPU 有狀況）就先
//     停在 DOM 一分鐘，免得來回抖動。
//   - 看得見的 pane 換了繪製方式（DOM↔WebGL）之後一定要重新 fit（格寬不同）→ `onSwap`。
//
// 「看得見」怎麼知道：`terminal.js` 的 `layout()` 是改 pane／組外框的 `style.display`，
// 這裡用 MutationObserver 看那些外框的屬性——它的回呼是 microtask，一定排在 `layout()` 用
// `requestAnimationFrame` 排的 `refit()` **之前**，所以切到被回收過的分頁時是「先換回 WebGL、
// 再 fit」，不會先用 DOM 的格寬算一次欄數、多送一次 resize 給程式。只觀察外框本身
// （不含 xterm 內部的 DOM），輸出再多也不會被叫起來。
//
// 這個檔案不碰 Tauri，方便用純網頁測試（`scripts/test-glpool.mjs`）。

const COOLDOWN_MS = 60000;
const REACQUIRE_MS = 300;

/**
 * @param {object} o
 * @param {new () => any} o.WebglAddon  `@xterm/addon-webgl` 的 `WebglAddon`
 * @param {(msg: string) => void} [o.log]
 * @param {number} [o.max]  同時最多幾個 pane 用 WebGL
 * @param {Element} [o.root]  pane 的最外層容器（`#terminals`）；觀察到這一層為止
 * @param {(addon: any) => void} [o.onAddon]  每次掛上新的 addon 之後呼叫（atlasguard.js 用）
 * @param {() => void} [o.onSwap]  看得見的 pane 換了繪製方式 → 呼叫端要重新 fit
 */
export function createGlPool({ WebglAddon, log = () => {}, max = 12, root = document.body, onAddon = () => {}, onSwap = () => {} }) {
  /** @type {Map<any, any>} term → 狀態 */
  const panes = new Map();
  const watched = new WeakSet();
  let tick = 0;
  let everWorked = false;
  let failStreak = 0;
  let sweepQueued = false;
  let fullLogged = false;

  const isShown = (st) => {
    const el = st.term.element;
    return !!el && el.isConnected && el.getClientRects().length > 0;
  };
  const glCount = () => {
    let n = 0;
    for (const st of panes.values()) if (st.addon) n++;
    return n;
  };

  function loseContext(canvas) {
    try {
      const gl = canvas && canvas.getContext('webgl2');
      const ext = gl && gl.getExtension('WEBGL_lose_context');
      if (ext) ext.loseContext();
    } catch {
      /* 已經失去的 context 拿不到 extension——那就不用還了 */
    }
  }

  /** 卸掉 addon（xterm 自己退回 DOM）並把 context 名額還回去。 */
  function release(st) {
    const { addon, canvas } = st;
    if (!addon) return;
    st.addon = null;
    st.canvas = null;
    try {
      addon.dispose();
    } catch (e) {
      log(`[glpool] pane ${st.id} 卸載 WebGL 失敗：${e && e.message ? e.message : e}`);
    }
    loseContext(canvas);
  }

  /** 看不到、最久沒顯示、而且手上有 WebGL 的 pane。 */
  function pickVictim(except) {
    let best = null;
    for (const st of panes.values()) {
      if (st === except || !st.addon || isShown(st)) continue;
      if (!best || st.lastShown < best.lastShown) best = st;
    }
    return best;
  }

  function acquire(st) {
    if (st.addon) return true;
    if (performance.now() < st.cooldownUntil) return false;
    if (glCount() >= max) {
      const victim = pickVictim(st);
      if (!victim) {
        if (!fullLogged) {
          fullLogged = true;
          log(`[glpool] 同時顯示的 pane 超過 ${max} 個，多出來的用 DOM 繪製`);
        }
        return false;
      }
      release(victim);
    }
    let addon = null;
    try {
      addon = new WebglAddon();
      st.term.loadAddon(addon);
    } catch (e) {
      try {
        if (addon) addon.dispose();
      } catch {
        /* 建到一半的 addon，丟掉就好 */
      }
      failStreak++;
      st.cooldownUntil = performance.now() + COOLDOWN_MS;
      log(`[glpool] pane ${st.id} WebGL 掛不起來（${e && e.message ? e.message : e}）`);
      return false;
    }
    everWorked = true;
    failStreak = 0;
    try {
      onAddon(addon);
    } catch (e) {
      log(`[glpool] pane ${st.id} onAddon 失敗：${e && e.message ? e.message : e}`);
    }
    st.addon = addon;
    // WebGL renderer 的 canvas 沒有 class；另一張 `.xterm-link-layer` 是 2D 的
    st.canvas = st.term.element.querySelector('.xterm-screen canvas:not(.xterm-link-layer)');
    // 保險：萬一沒收到 canvas 的事件，xterm 等 3 秒後還是會通知
    addon.onContextLoss(() => onLost(st, addon));
    return true;
  }

  function onLost(st, addon) {
    if (!addon || st.addon !== addon) return;
    const now = performance.now();
    st.losses = st.losses.filter((t) => now - t < COOLDOWN_MS);
    st.losses.push(now);
    const shown = isShown(st);
    release(st);
    if (st.losses.length >= 3) {
      st.cooldownUntil = now + COOLDOWN_MS;
      log(`[glpool] pane ${st.id} 的 WebGL context 一分鐘內被收回 3 次 → 先用 DOM 繪製`);
      if (shown) onSwap();
      return;
    }
    log(`[glpool] pane ${st.id} 的 WebGL context 被收回 → DOM 接手，稍後重掛`);
    if (shown) onSwap();
    setTimeout(() => {
      if (!panes.has(st.term) || st.addon || !isShown(st)) return; // 看不到的等顯示時再說
      if (acquire(st)) onSwap();
    }, REACQUIRE_MS);
  }

  const observer = new MutationObserver(queueSweep);
  /**
   * pane 往上到 root 的每一層外框都看（代理團隊的 pane 之後會被搬進組外框，所以每次 sweep 都補）。
   * 從 `.xterm` 的**上一層**開始：`.xterm` 自己的 class 會隨焦點變（`focus`），不需要為那個醒來。
   */
  function watchAncestors(st) {
    for (let el = st.term.element && st.term.element.parentElement; el; el = el.parentElement) {
      if (!watched.has(el)) {
        watched.add(el);
        observer.observe(el, { attributes: true, attributeFilter: ['style', 'class'], childList: true });
      }
      if (el === root) break;
    }
  }

  function queueSweep() {
    if (sweepQueued) return;
    sweepQueued = true;
    queueMicrotask(sweep);
  }

  /** 看得見的 pane：記下「剛顯示過」，沒有 WebGL 的補上。 */
  function sweep() {
    sweepQueued = false;
    let swapped = false;
    for (const st of panes.values()) {
      watchAncestors(st);
      if (!isShown(st)) continue;
      st.lastShown = ++tick;
      if (!st.addon && acquire(st)) swapped = true;
    }
    if (swapped) onSwap();
  }

  /**
   * 新 pane（`term.open()` 之後呼叫）。回傳這個 pane 目前是不是 WebGL。
   * 名額還有就當場掛上（和以前一樣）；滿了就等它真的顯示時再換別人下來。
   */
  function attach(term, id) {
    const st = { term, id, addon: null, canvas: null, lastShown: ++tick, losses: [], cooldownUntil: 0 };
    panes.set(term, st);
    // 分頁關閉：terminal.js 呼叫 `term.dispose()`，addon 跟著被 dispose → 把名額還回去
    term.loadAddon({
      activate() {},
      dispose() {
        panes.delete(term);
        const { canvas } = st;
        st.addon = null;
        st.canvas = null;
        loseContext(canvas);
      },
    });
    // `webglcontextlost` 不會冒泡，但 capture 階段會經過外層 → 比 xterm 自己的 listener 早一步
    term.element.addEventListener(
      'webglcontextlost',
      (e) => {
        if (st.canvas && e.target === st.canvas) onLost(st, st.addon);
      },
      true
    );
    watchAncestors(st);
    if (glCount() < max) acquire(st);
    else queueSweep();
    return !!st.addon;
  }

  return {
    attach,
    /** 這台機器根本開不了 WebGL（從來沒成功過）。 */
    unsupported: () => !everWorked && failStreak > 0,
    /** 關於頁／設定頁顯示用：看得見的 pane 現在用什麼畫。 */
    summary() {
      let gl = 0;
      let dom = 0;
      for (const st of panes.values()) {
        if (!isShown(st)) continue;
        if (st.addon) gl++;
        else dom++;
      }
      if (gl && dom) return 'WebGL + DOM';
      if (gl) return 'WebGL';
      return dom ? 'DOM' : everWorked ? 'WebGL' : 'DOM';
    },
    /** 測試／診斷用。 */
    stats: () => ({ panes: panes.size, webgl: glCount(), max }),
    isWebgl: (term) => !!(panes.get(term) && panes.get(term).addon),
    /**
     * 「重置」用（2.1.12）：把這個 pane 的 WebGL 整個卸掉再重掛一個新的 context（canvas 壞掉、
     * 畫面不更新時的保險），並清掉「一分鐘內被收回 3 次」的冷卻。回傳現在是不是 WebGL。
     */
    reset(term) {
      const st = panes.get(term);
      if (!st) return false;
      release(st);
      st.losses = [];
      st.cooldownUntil = 0;
      const ok = isShown(st) && acquire(st);
      onSwap();
      return ok;
    },
    sweep,
  };
}
