// 捲上去看舊訊息時，程式把 scrollback 清掉重印 → 留在原本的位置（2.1.11）。
//
// Claude Code 之類的程式在整頁重畫時會送 `ESC[2J ESC[3J ESC[H` 再把整段對話重印一次
// （對話越長越常發生）。`ESC[3J` 清掉 scrollback 的那一刻，xterm 把檢視位置夾到第 0 行；
// 使用者如果正好捲上去在看舊訊息（xterm 的「使用者捲動中」狀態），重印的內容就不會帶著畫面
// 往下走——畫面被丟到**整段對話的最上面**、停在那裡不動，程式其實一直在跑。對話有幾千行時，
// 要自己捲很久才回得到最底，看起來就是「畫面亂掉、卡住」。
// （無頭 Edge 實測：往上捲 40 行後來一次整頁重畫 → viewportY 0／baseY 774。）
//
// 做法：`ESC[3J` 進來時如果使用者不在最底，記下「距離最底幾行」，重印期間每處理完一批輸出
// 就把檢視位置放回「最底往上那麼多行」。重印的是同一段對話，所以看到的還是原本那一帶。
// 只維持很短的時間（重印結束就放手），之後回到 xterm 原本的行為：往上捲時畫面不跟著輸出動。
// 使用者在這段時間自己動了滾輪／按鍵／滑鼠＝以使用者為準，立刻放手。
//
// 本來就在最底的不受影響（那條路 xterm 自己會跟到最底）。不碰輸入路徑、不碰 terminal.js。

const HOLD_MS = 400;

export function keepScrollOnClear(term) {
  let dist = 0; // 要維持的「距離最底幾行」；0＝沒有在維持
  let until = 0;

  term.parser.registerCsiHandler({ final: 'J' }, (params) => {
    if (params[0] === 3) {
      const b = term.buffer.active;
      const d = b.baseY - b.viewportY;
      const now = performance.now();
      if (dist && now < until) {
        // 重印到一半又清一次：這時量到的距離是半成品，不能拿來縮小原本記的
        dist = Math.max(dist, d);
        until = now + HOLD_MS;
      } else if (d > 0) {
        dist = d;
        until = now + HOLD_MS;
      }
    }
    return false; // 交回 xterm 內建的處理
  });

  term.onWriteParsed(() => {
    if (!dist) return;
    if (performance.now() >= until) {
      dist = 0; // 重印結束：放手，回到 xterm 原本的行為
      return;
    }
    const b = term.buffer.active;
    const want = Math.max(b.baseY - dist, 0);
    if (b.viewportY !== want) term.scrollToLine(want);
  });

  const letGo = () => {
    dist = 0;
  };
  const el = term.element;
  if (el) {
    el.addEventListener('wheel', letGo, { capture: true, passive: true });
    el.addEventListener('mousedown', letGo, true);
    el.addEventListener('keydown', letGo, true);
  }
}
