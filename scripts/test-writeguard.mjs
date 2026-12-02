// 回歸測試：輸出佇列保護（src/writeguard.js）——解析輸出時拋一次例外，分頁不可以從此停住。
//
//   node scripts/test-writeguard.mjs
//
// 用無頭 Edge／Chrome 開一張只有 xterm.js 的網頁（不啟動 AwayTerminal），含「沒掛保護」的對照組。
// 升級 xterm 時一定要跑：writeguard 動到的是 xterm 的私有欄位。
// 收尾只砍自己啟動的那個瀏覽器 PID——絕不用名稱砍行程（見 CLAUDE.md）。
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
  console.log('test-writeguard: 找不到 Edge／Chrome（可用 AWAY_TEST_BROWSER 指定），略過');
  process.exit(0);
}

// ------------------------------------------------------------------ 測試頁
const page = `<!doctype html><html><head><meta charset="utf-8">
<script src="${url('node_modules/@xterm/xterm/lib/xterm.js')}"></script>
</head><body><div id="t" style="width:800px;height:400px"></div>
<script type="module">
import { guardWrites, kickWrites } from '${url('src/writeguard.js')}';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const lastLine = (t) => { const b = t.buffer.active; for (let i = b.length - 1; i >= 0; i--) { const s = b.getLine(i).translateToString(true).trim(); if (s) return s; } return ''; };
function mk(guard, logs) {
  const el = document.createElement('div'); el.style.cssText = 'width:800px;height:200px'; document.body.appendChild(el);
  const t = new Terminal({ cols: 80, rows: 10 }); t.open(el);
  // 模擬「某個 handler 解析到特定輸出時拋例外」
  t.parser.registerOscHandler(7777, () => { throw new Error('boom'); });
  if (guard) guardWrites(t, 'x', (m) => logs.push(m));
  return t;
}
const T = {};
// 1. 沒有保護：拋一次之後再也不處理輸出（就是使用者看到的「停在最後那一行」）
T.baselineWedges = async () => {
  const t = mk(false);
  t.write('before\\r\\n'); await sleep(50);
  try { t.write('\\x1b]7777;x\\x07bad\\r\\n'); } catch {}
  await sleep(50);
  t.write('after\\r\\n'); await sleep(300);
  return { ok: lastLine(t) !== 'after', last: lastLine(t) };
};
// 2. 有保護：例外被攔下，後面的輸出照常顯示、有寫 log
T.guardKeepsGoing = async () => {
  const logs = []; const t = mk(true, logs);
  t.write('before\\r\\n'); await sleep(50);
  t.write('\\x1b]7777;x\\x07bad\\r\\n'); await sleep(50);
  t.write('after\\r\\n'); await sleep(100);
  return { ok: lastLine(t) === 'after' && logs.some((l) => l.includes('boom')), last: lastLine(t), logs };
};
// 3. 使用者打字後第一段輸出是同步解析的那條路（_didUserInput）
T.guardSyncPath = async () => {
  const logs = []; const t = mk(true, logs);
  t._core._writeBuffer.handleUserInput();
  t.write('\\x1b]7777;x\\x07echo\\r\\n');
  t.write('next\\r\\n'); await sleep(100);
  return { ok: lastLine(t) === 'next', last: lastLine(t) };
};
// 4. 保險：write callback 拋例外（_action 攔不到的路）→ 重置時 kickWrites 救回來
T.kickRecoversCallbackThrow = async () => {
  const logs = []; const t = mk(true, logs);
  try { t.write('cb\\r\\n', () => { throw new Error('cb boom'); }); } catch {}
  await sleep(50);
  t.write('after\\r\\n'); await sleep(100);
  const stuck = lastLine(t) !== 'after';
  const kicked = await kickWrites(t);
  await sleep(100);
  return { ok: stuck && kicked && lastLine(t) === 'after', stuck, kicked, last: lastLine(t), logs };
};
// 5. 正常輸出時 kickWrites 不可以亂跳
T.kickNoFalsePositive = async () => {
  const t = mk(true, []);
  t.write('a\\r\\n'); const k = await kickWrites(t); await sleep(50);
  return { ok: k === false && lastLine(t) === 'a', k, last: lastLine(t) };
};
window.onerror = () => true;
window.runAll = async () => { const res = {}; for (const k of Object.keys(T)) { try { res[k] = await T[k](); } catch (e) { res[k] = { ok: false, error: String(e && e.stack || e) }; } } return res; };
window.ready = true;
</script></body></html>`;

// ------------------------------------------------------------------ 啟動與 CDP
const work = mkdtempSync(join(tmpdir(), 'awayterm-wguard-'));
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
  console.log(failed ? `test-writeguard: ${failed} 項失敗` : 'test-writeguard: 全部通過');
  finish(failed ? 1 : 0);
} catch (e) {
  console.error('test-writeguard: 執行失敗：', e);
  finish(1);
}
