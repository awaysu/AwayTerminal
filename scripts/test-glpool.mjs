// 回歸測試：WebGL context 名額管理（src/glpool.js）與「捲上去時清 scrollback 不丟位置」（src/scrollkeep.js）。
//
//   node scripts/test-glpool.mjs
//
// 用無頭 Edge／Chrome 開一張只有 xterm.js + WebGL addon 的網頁（不啟動 AwayTerminal、不碰 Tauri），
// 實際建立／關閉 pane、弄丟 context、捲動，檢查結果。找不到瀏覽器就略過（exit 0）。
//
// 收尾只砍自己啟動的那個瀏覽器 PID（`taskkill /PID … /T`）——絕不用名稱砍行程（見 CLAUDE.md）。
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repo = dirname(dirname(fileURLToPath(import.meta.url)));
const url = (rel) => pathToFileURL(join(repo, rel)).href;

const candidates = [
  process.env.AWAY_TEST_BROWSER,
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/microsoft-edge',
].filter(Boolean);
const browser = candidates.find((p) => existsSync(p));
if (!browser) {
  console.log('test-glpool: 找不到 Edge／Chrome（可用 AWAY_TEST_BROWSER 指定），略過');
  process.exit(0);
}

// ------------------------------------------------------------------ 測試頁
const page = `<!doctype html><html><head><meta charset="utf-8">
<link rel="stylesheet" href="${url('node_modules/@xterm/xterm/css/xterm.css')}">
<style>html,body{margin:0;height:100%;background:#111}#terminals{position:relative;width:900px;height:500px}
.term{position:absolute;inset:0;display:flex;flex-direction:column}.term-body{flex:1 1 auto;min-height:0;position:relative}</style>
<script src="${url('node_modules/@xterm/xterm/lib/xterm.js')}"></script>
<script src="${url('node_modules/@xterm/addon-webgl/lib/addon-webgl.js')}"></script>
</head><body><div id="terminals"></div>
<script type="module">
import { createGlPool } from '${url('src/glpool.js')}';
import { keepScrollOnClear } from '${url('src/scrollkeep.js')}';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const root = document.getElementById('terminals');
const w = (term, s) => new Promise((r) => term.write(s, r));
// 和 terminal.js 一樣的外框：#terminals > .term（display 切換）> .term-body > xterm
function mkPane(pool, shown, events) {
  const el = document.createElement('div'); el.className = 'term'; el.style.display = shown ? 'flex' : 'none';
  const body = document.createElement('div'); body.className = 'term-body'; el.appendChild(body); root.appendChild(el);
  const term = new Terminal({ scrollback: 5000, allowProposedApi: true });
  term.open(body);
  const p = { el, term, lost: 0 };
  all.push(p);
  if (pool) {
    pool.attach(term, mkPane.n = (mkPane.n || 0) + 1);
    // 計「活著的 pane 被瀏覽器收回 context」：關閉／回收時自己還名額造成的不算（那時 canvas 已經拔掉）
    term.element.addEventListener('webglcontextlost', () => { p.lost++; if (events) events.push('lost'); }, true);
  }
  return p;
}
const close = (p) => { p.term.dispose(); p.el.remove(); };
const show = (p, on) => { p.el.style.display = on ? 'flex' : 'none'; };
const all = [];
// 上一項留下的 pane 要真的關掉（把 context 還回去），不然會影響下一項的名額
function clearAll() { for (const p of all.splice(0)) { try { const cv = p.term.element.querySelector('.xterm-screen canvas:not(.xterm-link-layer)'); p.term.dispose(); const gl = cv && cv.getContext('webgl2'); const ext = gl && gl.getExtension('WEBGL_lose_context'); if (ext) ext.loseContext(); } catch {} } root.innerHTML = ''; }
function full(n, lines) { let s = '\\x1b[?2026h\\x1b[2J\\x1b[3J\\x1b[H'; for (let i = 0; i < lines; i++) s += 'history ' + n + ' line ' + i + '\\r\\n'; return s + '\\x1b[?2026l'; }
function frame(n) { let s = '\\x1b[?2026h\\x1b[5A\\r'; for (let i = 0; i < 6; i++) s += '\\x1b[2K' + (i === 5 ? '> input ' : 'live ' + i + ' ') + n + (i < 5 ? '\\r\\n' : ''); return s + '\\x1b[?2026l'; }
const pos = (t) => ({ y: t.buffer.active.viewportY, base: t.buffer.active.baseY });

const T = {};

// 1. 關掉的分頁要把名額還回來：一次只開一個，開關 40 次，最早那個不可以被收回
T.releaseOnClose = async () => {
  clearAll();
  const pool = createGlPool({ WebglAddon: WebglAddon.WebglAddon, root });
  const p0 = mkPane(pool, true);
  for (let i = 0; i < 40; i++) { const p = mkPane(pool, false); await w(p.term, 'x'); await sleep(15); close(p); await sleep(15); }
  await sleep(200);
  return { ok: p0.lost === 0 && pool.isWebgl(p0.term) && pool.stats().panes === 1, p0lost: p0.lost, stats: pool.stats() };
};

// 2. 同時開很多：WebGL 不超過上限、沒有任何 pane 被瀏覽器收回；切到被回收的分頁時在 rAF（fit）之前就換回 WebGL
T.capAndSwapBeforeFit = async () => {
  clearAll();
  let swaps = 0;
  const pool = createGlPool({ WebglAddon: WebglAddon.WebglAddon, root, max: 12, onSwap: () => swaps++ });
  const ps = [mkPane(pool, true)];
  for (let i = 1; i < 30; i++) { ps.push(mkPane(pool, false)); await sleep(5); }
  await sleep(100);
  const s1 = pool.stats();
  const evicted = ps.findIndex((p, i) => i > 0 && !pool.isWebgl(p.term));
  // 像 layout()：改 display，接著排 rAF 做 fit。rAF 跑到時必須已經是 WebGL
  show(ps[0], false); show(ps[evicted], true);
  const atRaf = await new Promise((r) => requestAnimationFrame(() => r(pool.isWebgl(ps[evicted].term))));
  await sleep(100);
  const lost = ps.reduce((n, p) => n + p.lost, 0);
  return { ok: s1.webgl <= 12 && pool.stats().webgl <= 12 && evicted > 0 && atRaf && lost === 0 && swaps >= 1 && pool.summary() === 'WebGL',
    created: s1, evictedIndex: evicted, webglAtRaf: atRaf, lost, swaps, summary: pool.summary() };
};

// 3. 看得見的 pane 的 context 真的被收回：立刻由 DOM 接手、不等 3 秒，之後自動換回 WebGL，並通知重新 fit
T.recoverFromLoss = async () => {
  clearAll();
  let swaps = 0;
  const pool = createGlPool({ WebglAddon: WebglAddon.WebglAddon, root, onSwap: () => swaps++ });
  const p = mkPane(pool, true);
  await w(p.term, full(0, 50)); await sleep(100);
  const cv = p.term.element.querySelector('.xterm-screen canvas:not(.xterm-link-layer)');
  cv.getContext('webgl2').getExtension('WEBGL_lose_context').loseContext();
  await sleep(100);                                   // 事件是非同步送的
  const domNow = !pool.isWebgl(p.term) && !!p.term.element.querySelector('.xterm-rows');
  const domText = (p.term.element.querySelector('.xterm-rows') || {}).textContent || '';
  await sleep(700);
  const cv2 = p.term.element.querySelector('.xterm-screen canvas:not(.xterm-link-layer)');
  const back = pool.isWebgl(p.term) && !!cv2 && cv2 !== cv && !cv2.getContext('webgl2').isContextLost();
  return { ok: domNow && domText.includes('history 0 line 49') && back && swaps >= 2, domTookOverWithin100ms: domNow, webglBack: back, swaps };
};

// 4. 捲上去看舊訊息時整頁重畫（清 scrollback 再重印）：留在「離最底 40 行」；沒有修正時會被丟到第 0 行
T.keepScrollOnClear = async () => {
  clearAll();
  const a = mkPane(null, true), b = mkPane(null, false);
  keepScrollOnClear(a.term);
  const out = {};
  for (const [name, p] of [['fixed', a], ['baseline', b]]) {
    show(a, p === a); show(b, p === b);
    await w(p.term, full(0, 800)); await sleep(60);
    p.term.scrollLines(-40); await sleep(60);
    const before = pos(p.term);
    await w(p.term, full(1, 800)); await sleep(60);             // 整頁重畫
    for (let i = 0; i < 5; i++) await w(p.term, frame(i));      // 之後的局部更新不可以再動到位置
    await sleep(500);                                           // 超過維持時間
    for (let i = 5; i < 10; i++) await w(p.term, frame(i) + '\\r\\nmore ' + i);
    await sleep(60);
    const after = pos(p.term);
    p.term.scrollToBottom(); await sleep(60);
    await w(p.term, frame(99) + '\\r\\nlast'); await sleep(60);
    const end = pos(p.term);
    out[name] = { distBefore: before.base - before.y, afterY: after.y, afterBase: after.base, followsAfterScrollToBottom: end.y === end.base };
  }
  // 重印期間每批都維持 40 行；放手後新增的 5 行不再跟（xterm 原本的行為）→ 距離 45
  const f = out.fixed, dist = f.afterBase - f.afterY;
  return { ok: f.distBefore === 40 && dist === 45 && f.followsAfterScrollToBottom && out.baseline.afterY === 0, ...out };
};

// 5. 本來就在最底的不受影響
T.atBottomUnaffected = async () => {
  clearAll();
  const p = mkPane(null, true); keepScrollOnClear(p.term);
  await w(p.term, full(0, 300)); await w(p.term, full(1, 400)); for (let i = 0; i < 5; i++) await w(p.term, frame(i) + '\\r\\nmore');
  await sleep(100);
  const e = pos(p.term);
  return { ok: e.y === e.base && e.base > 0, ...e };
};

// 對照組：不經過 pool（舊做法）同時開 20 個 → 最早那個會被瀏覽器收回。確認這個環境真的測得到問題。
// **一定要排最後**：xterm 對被收回的 context 呼叫了 preventDefault，瀏覽器之後有名額時會把它們
// 「還原」回來、再擠掉別的 context——排在前面會干擾後面各項的名額。
T.baselineWithoutPool = async () => {
  clearAll();
  let lost = 0;
  const mk = (shown) => { const p = mkPane(null, shown); const a = new WebglAddon.WebglAddon(); p.term.loadAddon(a);
    p.term.element.addEventListener('webglcontextlost', () => { if (p.first) lost++; }, true); return p; };
  const p0 = mk(true); p0.first = true;
  for (let i = 0; i < 20; i++) { const p = mk(false); await w(p.term, 'x'); await sleep(15); }
  await sleep(200);
  return { ok: lost > 0, firstPaneLost: lost };
};

window.runAll = async () => {
  const res = {};
  for (const k of Object.keys(T)) { try { res[k] = await T[k](); } catch (e) { res[k] = { ok: false, error: String(e && e.stack || e) }; } }
  return res;
};
window.ready = true;
</script></body></html>`;

// ------------------------------------------------------------------ 啟動與 CDP
const work = mkdtempSync(join(tmpdir(), 'awayterm-glpool-'));
const pagePath = join(work, 'page.html');
writeFileSync(pagePath, page);
const port = 9400 + Math.floor(Math.random() * 400);
const child = spawn(
  browser,
  [
    '--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${join(work, 'profile')}`,
    '--no-first-run', '--disable-extensions', '--disable-sync', '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows', '--window-size=1000,700',
    '--enable-unsafe-swiftshader', '--allow-file-access-from-files', pathToFileURL(pagePath).href,
  ],
  { stdio: 'ignore' }
);

function finish(code) {
  const after = () => {
    try { rmSync(work, { recursive: true, force: true }); } catch { /* 瀏覽器還沒放手就留給系統清 */ }
    process.exit(code);
  };
  if (process.platform === 'win32') {
    // 只砍自己啟動的 PID 那棵樹
    spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }).on('exit', () => setTimeout(after, 300));
  } else {
    try { child.kill('SIGKILL'); } catch { /* 已經結束 */ }
    setTimeout(after, 300);
  }
}

try {
  let target = null;
  for (let i = 0; i < 75 && !target; i++) {
    await new Promise((r) => setTimeout(r, 200));
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
      target = list.find((t) => t.type === 'page' && t.url.startsWith('file:'));
    } catch { /* 還沒起來 */ }
  }
  if (!target) throw new Error('瀏覽器沒有起來');
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.addEventListener('open', r); ws.addEventListener('error', j); });
  let seq = 0;
  const pending = new Map();
  ws.addEventListener('message', (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  });
  const send = (method, params) => new Promise((r) => { const id = ++seq; pending.set(id, r); ws.send(JSON.stringify({ id, method, params })); });
  const evaluate = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.result.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 800));
    return r.result.result.value;
  };
  // 無頭瀏覽器的分頁要在前景，rAF 才會跑
  await send('Page.bringToFront');
  await send('Emulation.setFocusEmulationEnabled', { enabled: true });
  for (let i = 0; i < 50; i++) {
    if (await evaluate('window.ready === true')) break;
    if (i === 49) throw new Error('測試頁沒有載入完成（模組載入失敗？）');
    await new Promise((r) => setTimeout(r, 200));
  }
  const res = await evaluate('window.runAll()');
  let failed = 0;
  for (const [name, r] of Object.entries(res)) {
    const { ok, ...rest } = r;
    if (!ok) failed++;
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  ${JSON.stringify(rest)}`);
  }
  console.log(failed ? `test-glpool: ${failed} 項失敗` : 'test-glpool: 全部通過');
  finish(failed ? 1 : 0);
} catch (e) {
  console.error('test-glpool: 執行失敗：', e);
  finish(1);
}
