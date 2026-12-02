// 回歸測試：卡住診斷（src/diagwatch.js）的兩個純函式——
//   reconcile：前後端對帳，什麼時候該記 `[stall]`、什麼時候不可以誤報
//   verdict：重置前後兩份快照 → 判斷卡在哪一關
//
//   node scripts/test-diagwatch.mjs
//
// 純 node，不開瀏覽器、不啟動 AwayTerminal。

globalThis.window = {
  __TAURI_INTERNALS__: { transformCallback: () => 1, unregisterCallback() {} },
};

const { reconcile, verdict, _internals } = await import('../src/diagwatch.js');

const results = [];
function check(name, ok, detail = '') {
  results.push(ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
}
const reset = () => {
  _internals.ipcWatch.clear();
  _internals.pumpWatch.clear();
};
const rust = (o) => ({ id: 1, pushed: 0, sent: 0, chunks: 0, dropped: 0, sendErrors: 0, buffered: 0, stopped: false, draining: false, ...o });
const chan = (o) => ({ next: 0, pending: 0, received: 0, recvBytes: 0, delivered: 0, skipped: 0, late: 0, errors: 0, idleMs: 0, ...o });

// ---------------------------------------------------------------- reconcile
{
  reset();
  const all = [];
  // 兩邊一致 → 不記
  for (let i = 0; i < 5; i++) all.push(...reconcile([rust({ sent: 5000, chunks: 5 })], () => chan({ recvBytes: 5000, received: 5 })));
  check('兩邊一致不誤報', all.length === 0);
}
{
  reset();
  const all = [];
  // 正在大量輸出：每一輪都有差額，但差額一直在變（資料在路上）→ 不記
  let sent = 0;
  for (let i = 0; i < 6; i++) {
    sent += 100000 + i * 777;
    all.push(...reconcile([rust({ sent })], () => chan({ recvBytes: sent - 1000 - i * 13 })));
  }
  check('大量輸出中（差額在變）不誤報', all.length === 0, all[0] || '');
}
{
  reset();
  const all = [];
  // 掉了一包 2000 bytes：差額固定不變 → 第三輪記一次，之後不重複
  for (let i = 0; i < 6; i++) all.push(...reconcile([rust({ sent: 9000, chunks: 4 })], () => chan({ recvBytes: 7000, received: 3, next: 2, pending: 1 })));
  check('掉包（差額固定）記一次、不重複', all.length === 1 && all[0].includes('掉在 IPC') && all[0].includes('差 2000 bytes'), all[0] || '');
  // 之後還有輸出、差額仍然是 2000（跳過那包之後繼續正常）→ 不再記
  for (let i = 0; i < 4; i++) all.push(...reconcile([rust({ sent: 9000 + i * 500 })], () => chan({ recvBytes: 7000 + i * 500 })));
  check('同一個差額不重複記', all.length === 1);
  // 又掉一包（差額變大並固定）→ 再記一次
  for (let i = 0; i < 4; i++) all.push(...reconcile([rust({ sent: 20000 })], () => chan({ recvBytes: 15000 })));
  check('差額變大（又掉一包）再記一次', all.length === 2 && all[1].includes('差 5000 bytes'), all[1] || '');
}
{
  reset();
  const all = [];
  // pump 有緩衝但沒在送
  for (let i = 0; i < 5; i++) all.push(...reconcile([rust({ sent: 100, buffered: 4096 })], () => chan({ recvBytes: 100 })));
  check('pump 有緩衝沒在送記一次', all.length === 1 && all[0].includes('卡在 pump'), all[0] || '');
}
{
  reset();
  // 前端沒有這條 channel（分頁剛關）→ 不可以拋例外
  let ok = true;
  try {
    reconcile([rust({ sent: 100 })], () => null);
  } catch {
    ok = false;
  }
  check('沒有 channel 不拋例外', ok);
}

// ------------------------------------------------------------------ verdict
const snap = (o = {}) => ({
  rust: rust(o.rust || {}),
  ch: o.ch === null ? null : chan(o.ch || {}),
  toTerm: 0,
  parsedN: 0,
  renderedN: 0,
  shown: true,
  visible: 'visible',
  ...(o.top || {}),
});
const cases = [
  ['程式沒有新輸出', snap(), snap(), '程式沒有新輸出'],
  ['pump 沒送', snap(), snap({ rust: { pushed: 500 } }), '卡在 pump'],
  ['pump 已停', snap(), snap({ rust: { pushed: 0, dropped: 300, stopped: true } }), '輸出管線已停'],
  ['IPC 掉包', snap(), snap({ rust: { pushed: 5000, sent: 5000 }, ch: { recvBytes: 800 } }), '卡在 IPC'],
  ['channel 沒交給 xterm', snap(), snap({ rust: { pushed: 5000, sent: 5000 }, ch: { recvBytes: 5000 } }), '卡在 channel'],
  [
    'xterm 佇列',
    snap(),
    snap({ rust: { pushed: 5000, sent: 5000 }, ch: { recvBytes: 5000 }, top: { toTerm: 5000 } }),
    '卡在 xterm 輸出佇列',
  ],
  [
    '渲染',
    snap(),
    snap({ rust: { pushed: 5000, sent: 5000 }, ch: { recvBytes: 5000 }, top: { toTerm: 5000, parsedN: 3 } }),
    '卡在渲染',
  ],
  [
    '全部正常',
    snap(),
    snap({ rust: { pushed: 5000, sent: 5000 }, ch: { recvBytes: 5000 }, top: { toTerm: 5000, parsedN: 3, renderedN: 2 } }),
    '每一關都有進度',
  ],
  [
    '看不見的 pane 不算渲染卡住',
    snap(),
    snap({ rust: { pushed: 5000, sent: 5000 }, ch: { recvBytes: 5000 }, top: { toTerm: 5000, parsedN: 3, shown: false } }),
    '每一關都有進度',
  ],
  ['後端查不到', snap(), { ...snap(), rust: null }, '後端查不到'],
];
for (const [name, a, b, want] of cases) {
  const v = verdict(a, b);
  check(`verdict：${name}`, v.includes(want), v);
}

const bad = results.filter((r) => !r).length;
console.log(`\ntest-diagwatch: ${results.length - bad}/${results.length} PASS`);
process.exit(bad ? 1 : 0);
