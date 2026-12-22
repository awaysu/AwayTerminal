// 回歸測試：共用字形快取的修正（src/atlasguard.js）——快取塞滿合併／被清掉之後，每個分頁的字都要對。
//
//   node scripts/test-atlasguard.mjs
//
// 用無頭 Edge／Chrome 開只有 xterm.js + WebGL addon 的網頁，拿實際畫出來的像素和「自己獨享一份快取」
// 的對照 terminal 比。**未修補的對照組要能重現碎片**（不然這個測試沒有意義），掛上修正跑同樣的劇本要全對。
// 升級 @xterm/addon-webgl 時一定要跑：atlasguard 動到的是私有欄位。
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
  console.log('test-atlasguard: 找不到 Edge／Chrome（可用 AWAY_TEST_BROWSER 指定），略過');
  process.exit(0);
}

// 兩個階段互不相干（各開一個瀏覽器）→ 不帶參數時同時跑
const phase = process.argv[2];
if (phase !== 'before' && phase !== 'after') {
  const run = (ph) => new Promise((r) => spawn(process.execPath, [fileURLToPath(import.meta.url), ph], { stdio: 'inherit' }).on('exit', r));
  const codes = await Promise.all([run('before'), run('after')]);
  const ok = codes.every((c) => c === 0);
  console.log(ok ? 'test-atlasguard: 全部通過' : 'test-atlasguard: 有失敗');
  process.exit(ok ? 0 : 1);
}

// ------------------------------------------------------------------ 測試頁
const page = `<!doctype html><html><head><meta charset="utf-8">
<link rel="stylesheet" href="${url('node_modules/@xterm/xterm/css/xterm.css')}">
<style>body{margin:0;background:#111}body>div{position:absolute;left:0;top:0}</style>
<script src="${url('node_modules/@xterm/xterm/lib/xterm.js')}"></script>
<script src="${url('node_modules/@xterm/addon-webgl/lib/addon-webgl.js')}"></script>
</head><body>
<script type="module">
import { guardAtlas, atlasStats } from '${url('src/atlasguard.js')}';
const COLS = 80, ROWS = 20;
let guard = false;
const notes = [];
const errors = [];
window.addEventListener('error', (e) => errors.push(String(e.message)));
const raf = () => new Promise((r) => requestAnimationFrame(() => r()));
const w = (p, s) => new Promise((r) => p.term.write(s, r));
let live = [];
// 全部疊在同一個位置：捲到視窗外的 terminal xterm 不會畫（IntersectionObserver）
function mk(theme) {
  const el = document.createElement('div'); document.body.appendChild(el);
  const term = new Terminal({ cols: COLS, rows: ROWS, allowProposedApi: true, cursorBlink: false, theme });
  term.open(el);
  const addon = new WebglAddon.WebglAddon(true);
  term.loadAddon(addon);
  if (guard && !guardAtlas(addon, (m) => notes.push(m))) throw new Error('guardAtlas 沒有掛上');
  const p = { el, term, addon }; live.push(p); return p;
}
function closeAll() { for (const p of live) { const c = canvasOf(p); p.term.dispose(); p.el.remove(); const x = c.getContext('webgl2').getExtension('WEBGL_lose_context'); if (x) x.loseContext(); } live = []; }
const canvasOf = (p) => p.addon._renderer._canvas;
const atlasOf = (p) => p.addon._renderer._charAtlas;
function pixels(p) {
  const c = canvasOf(p), d = document.createElement('canvas'); d.width = c.width; d.height = c.height;
  const x = d.getContext('2d', { willReadFrequently: true }); x.drawImage(c, 0, 0); return x.getImageData(0, 0, d.width, d.height).data;
}
// 有幾個格子和對照組不一樣（允許抗鋸齒等級的小誤差）
function badCells(p, ref) {
  const a = pixels(p), b = pixels(ref), c = canvasOf(p), cw = c.width / COLS, ch = c.height / ROWS, bad = new Set();
  for (let i = 0; i < a.length; i += 4) {
    if (Math.abs(a[i] - b[i]) > 40 || Math.abs(a[i + 1] - b[i + 1]) > 40 || Math.abs(a[i + 2] - b[i + 2]) > 40) {
      const n = i / 4; bad.add(Math.floor((n % c.width) / cw) + ',' + Math.floor(Math.floor(n / c.width) / ch));
    }
  }
  return bad.size;
}
const HAN = '測試程式每次按鍵遊戲蛇會前進撞到自己離開後游標恢復顯示時器重設分數設定編譯權重';
let seed = 1;
const rnd = (n) => (seed = (seed * 48271) % 2147483647) % n;
// 整頁漸變色文字（像 Claude Code 的動畫，但一次塞比較多）
function flood() {
  let s = '\\x1b[H';
  for (let y = 0; y < ROWS - 1; y++) { for (let x = 0; x < 38; x++) s += '\\x1b[38;2;' + rnd(256) + ';' + rnd(256) + ';' + rnd(256) + 'm' + HAN[rnd(HAN.length)]; s += '\\x1b[0m\\r\\n'; }
  return s;
}
function page(n) {
  let s = '\\x1b[H';
  for (let y = 0; y < ROWS - 2; y++) { s += '\\x1b[2K' + y + ' '; for (let x = 0; x < 30; x++) s += HAN[(x * 7 + y * 3 + n) % HAN.length]; s += '\\r\\n'; }
  return s;
}
// 對照組的配色只差一個沒用到的顏色 → 不會和別人共用快取
const REF = { extendedAnsi: ['#010203'] };

const T = {};
// 背景分頁隔很久才被畫一次（切過去才畫），期間快取合併過好幾次：畫出來要對。
// 未修補版只比 version 數字，同一格換了頁、數字剛好一樣就用舊貼圖＝使用者 2026-12-22 截圖的樣子
// （大部分的字對、少數是別的字的碎片）。撞號要看時機，所以用很多個不同間隔的分頁一起等。
T.mergeWhileOthersIdle = async () => {
  const a = mk(), ref = mk(REF), bs = [];
  for (let i = 0; i < 6; i++) bs.push(mk());
  const shared = bs.every((b) => atlasOf(b) === atlasOf(a)) && atlasOf(a) !== atlasOf(ref);
  // 各分頁的字用不同顏色，散在快取的各頁
  const text = (k) => page(k).replace(/([0-9]+) /g, (m, n) => '\\x1b[38;5;' + (20 + ((+n * 11 + k * 5) % 200)) + 'm' + m);
  let badRounds = 0, worst = 0, checks = 0;
  for (let i = 0; i < 100; i++) {
    await w(a, flood()); await raf(); await raf();
    for (let k = 0; k < bs.length; k++) {
      if (i % (3 + 2 * k)) continue;
      await w(bs[k], text(k + i)); await w(ref, text(k + i)); await raf(); await raf();
      const n = badCells(bs[k], ref); checks++;
      if (n) badRounds++;
      worst = Math.max(worst, n);
    }
  }
  return { ok: shared && !badRounds, shared, checks, badRounds, worst, stats: atlasStats(a.term) };
};
// 塞快取的那個分頁自己：畫到一半合併，那一格畫面之後沒有新輸出，也要是對的
T.mergeMidFrame = async () => {
  const a = mk();
  let bad = 0, worst = 0;
  for (let i = 0; i < 60; i++) {
    const keep = seed, before = atlasOf(a).pages.length;
    await w(a, flood()); await raf(); await raf();
    if (atlasOf(a).pages.length >= before) continue;       // 這一輪沒有合併
    const ref = mk({ extendedAnsi: ['#0102' + (16 + i).toString(16)] });
    const after = seed; seed = keep; await w(ref, flood()); seed = after;
    await raf(); await raf();
    const n = badCells(a, ref); if (n) bad++; worst = Math.max(worst, n);
    live.pop(); const c = canvasOf(ref); ref.term.dispose(); ref.el.remove(); const x = c.getContext('webgl2').getExtension('WEBGL_lose_context'); if (x) x.loseContext();
    T.mergeMidFrame.n = (T.mergeMidFrame.n || 0) + 1;
  }
  const merges = T.mergeMidFrame.n || 0; T.mergeMidFrame.n = 0;
  return { ok: merges > 0 && !bad, merges, bad, worst };
};
// 「重置」清掉共用快取：別的分頁之後更新一行，其他行不可以變成別的字
T.clearShared = async () => {
  const a = mk(), b = mk(), ref = mk(REF);
  await w(b, page(3)); await w(ref, page(3)); await raf(); await raf();
  a.term.clearTextureAtlas();
  await w(a, flood()); await raf(); await raf();
  await w(b, '\\x1b[' + ROWS + ';1Hok'); await w(ref, '\\x1b[' + ROWS + ';1Hok'); await raf(); await raf();
  const n = badCells(b, ref);
  return { ok: n === 0, bad: n };
};
// GPU 貼圖格數的極限：湊不到四張可以合併時不可以拋例外、字要對
T.cannotMerge = async () => {
  const a = mk(), b = mk(), ref = mk(REF);
  const A = atlasOf(a).constructor, save = A.maxTextureSize, n0 = errors.length;
  A.maxTextureSize = 512;                                    // 512 的頁不能再放大 → 永遠不能合併
  try {
    await w(b, page(5)); await w(ref, page(5));
    for (let i = 0; i < 40; i++) { w(a, flood()); await raf(); await raf(); }
    await w(b, '\\x1b[' + ROWS + ';1Hok'); await w(ref, '\\x1b[' + ROWS + ';1Hok'); await raf(); await raf();
    const n = badCells(b, ref);
    return { ok: n === 0 && errors.length === n0 && atlasOf(a).pages.length <= A.maxAtlasPages, bad: n, errors: errors.slice(n0, n0 + 1), pages: atlasOf(a).pages.length };
  } finally { A.maxTextureSize = save; }
};
// 沒有搬動快取時不可以每一格都整頁重建（未修補版合併過一次之後就會）
T.noFullRebuild = async () => {
  const a = mk();
  for (let i = 0; i < 45; i++) { await w(a, flood()); await raf(); }
  const r = a.addon._renderer, orig = r._clearModel; let n = 0;
  await w(a, '\\x1b[H\\x1b[0mx'); await raf(); await raf();
  r._clearModel = function (v) { n++; return orig.call(this, v); };
  for (let i = 0; i < 20; i++) { await w(a, '\\x1b[Hx'); await raf(); }
  delete r._clearModel;
  return { ok: n === 0, rebuildsIn20Frames: n };
};

window.runAll = async (g) => {
  guard = g; seed = 1;
  const res = {};
  for (const k of Object.keys(T)) { try { res[k] = await T[k](); } catch (e) { res[k] = { ok: false, error: String(e && e.stack || e) }; } closeAll(); }
  if (g) res.notes = { ok: notes.length > 0 && !notes.some((m) => m.includes('對不上')), n: notes.length, first: notes[0] };
  return res;
};
window.ready = true;
</script></body></html>`;

// ------------------------------------------------------------------ 啟動與 CDP
const work = mkdtempSync(join(tmpdir(), 'awayterm-atlas-'));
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
  let failed = 0;
  const show = (name, ok, rest) => {
    if (!ok) failed++;
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  ${JSON.stringify(rest)}`);
  };
  // before＝未修補的對照組：每一項都**應該**出錯，不然這個測試沒有意義
  const before = phase === 'before';
  for (const [name, { ok, ...rest }] of Object.entries(await evaluate(`window.runAll(${!before})`))) {
    show(before ? `對照組重現 ${name}` : name, before ? !ok && !rest.error : ok, rest);
  }
  console.log(failed ? `test-atlasguard: ${failed} 項失敗` : `test-atlasguard ${phase}: 通過`);
  finish(failed ? 1 : 0);
} catch (e) {
  console.error('test-atlasguard: 執行失敗：', e);
  finish(1);
}
