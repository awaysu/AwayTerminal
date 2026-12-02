// 回歸測試：輸出 Channel（src/outchannel.js）——掉一包、或 onmessage 拋例外，分頁不可以從此停住。
//
//   node scripts/test-outchannel.mjs
//
// 純 node（不開瀏覽器、不啟動 AwayTerminal）：假造 `window.__TAURI_INTERNALS__` 的 callback 表，
// 照後端的格式（`{ message, index }`／`{ end: true, index }`）餵資料。
// 含對照組：tauri 內建的 `Channel` 在同樣情況下會永遠停住——升級 @tauri-apps/api 之後如果對照組
// 不再停住，代表上游修好了，可以考慮把 outchannel.js 拿掉。

const callbacks = new Map();
let nextId = 1;
globalThis.window = {
  __TAURI_INTERNALS__: {
    transformCallback(fn) {
      const id = nextId++;
      callbacks.set(id, fn);
      return id;
    },
    unregisterCallback(id) {
      callbacks.delete(id);
    },
  },
};
const send = (ch, raw) => {
  const fn = callbacks.get(ch.id);
  if (fn) fn(raw);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const { Channel } = await import('@tauri-apps/api/core');
const { OutputChannel } = await import('../src/outchannel.js');

const results = [];
function check(name, ok, detail = '') {
  results.push(ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
}

const mk = (logs, got, extra = {}) => {
  const ch = new OutputChannel({ report: (m) => logs.push(m), label: () => 7, gapMs: 150, graceMs: 20, ...extra });
  ch.onmessage = (m) => got.push(m);
  return ch;
};

// 1. 對照組：內建 Channel 掉一包 → 後面全部不交付
{
  const got = [];
  const ch = new Channel();
  ch.onmessage = (m) => got.push(m);
  send(ch, { message: 'a', index: 0 });
  // index 1 沒送到
  send(ch, { message: 'c', index: 2 });
  send(ch, { message: 'd', index: 3 });
  await sleep(400);
  check('對照組：內建 Channel 掉一包就永遠停住', got.join('') === 'a', `收到 ${JSON.stringify(got)}`);
}

// 2. 對照組：內建 Channel 的 onmessage 拋一次例外 → 後面全部不交付
{
  const got = [];
  const ch = new Channel();
  ch.onmessage = (m) => {
    if (m === 'boom') throw new Error('boom');
    got.push(m);
  };
  send(ch, { message: 'a', index: 0 });
  try {
    send(ch, { message: 'boom', index: 1 });
  } catch {
    /* 預期 */
  }
  send(ch, { message: 'c', index: 2 });
  await sleep(100);
  check('對照組：內建 Channel 的 onmessage 拋例外就永遠停住', got.join('') === 'a', `收到 ${JSON.stringify(got)}`);
}

// 3. 正常：亂序到達照編號交付，不回報任何事
{
  const logs = [];
  const got = [];
  const ch = mk(logs, got);
  send(ch, { message: 'a', index: 0 });
  send(ch, { message: 'c', index: 2 });
  send(ch, { message: 'b', index: 1 });
  send(ch, { message: 'd', index: 3 });
  await sleep(300);
  check('亂序到達照編號交付', got.join('') === 'abcd' && logs.length === 0, `收到 ${got.join('')}，診斷 ${logs.length} 行`);
}

// 4. 掉一包：等一下之後跳過，後面的補上，之後照常
{
  const logs = [];
  const got = [];
  const ch = mk(logs, got);
  send(ch, { message: 'a', index: 0 });
  send(ch, { message: 'c', index: 2 });
  send(ch, { message: 'd', index: 3 });
  const early = got.join('');
  await sleep(400);
  send(ch, { message: 'e', index: 4 });
  check(
    '掉一包：先等、再跳過、後面補上',
    early === 'a' && got.join('') === 'acde' && ch.stats.skipped === 1 && logs.length === 1,
    `收到 ${got.join('')}；${logs[0] || '（沒有診斷）'}`
  );
  // 跳過之後才到的那一包要丟掉，不可以插在後面
  send(ch, { message: 'b', index: 1 });
  check('跳過之後才到的那一包丟掉', got.join('') === 'acde' && ch.stats.late === 1, `收到 ${got.join('')}`);
}

// 5. 慢、但有在進：每次有進度就重新計時，不可以誤跳
{
  const logs = [];
  const got = [];
  const ch = mk(logs, got);
  send(ch, { message: 'b', index: 1 });
  await sleep(100);
  send(ch, { message: 'a', index: 0 }); // 交付 a、b
  send(ch, { message: 'd', index: 3 });
  await sleep(100);
  send(ch, { message: 'c', index: 2 }); // 交付 c、d
  await sleep(300);
  check('慢但有進度不會誤跳', got.join('') === 'abcd' && ch.stats.skipped === 0, `收到 ${got.join('')}`);
}

// 6. onmessage 拋例外：後面照樣交付
{
  const logs = [];
  const got = [];
  const ch = mk(logs, got);
  ch.onmessage = (m) => {
    if (m === 'boom') throw new Error('boom');
    got.push(m);
  };
  send(ch, { message: 'a', index: 0 });
  send(ch, { message: 'boom', index: 1 });
  send(ch, { message: 'c', index: 2 });
  check(
    'onmessage 拋例外：後面照樣交付',
    got.join('') === 'ac' && ch.stats.errors === 1 && logs.length === 1,
    `收到 ${got.join('')}`
  );
}

// 7. 結束：end 到了就登出 callback；掉包之後的 end 也收得掉
{
  const logs = [];
  const got = [];
  const ch = mk(logs, got);
  send(ch, { message: 'a', index: 0 });
  send(ch, { end: true, index: 1 });
  const a = !callbacks.has(ch.id);
  const ch2 = mk(logs, got);
  send(ch2, { message: 'x', index: 1 }); // index 0 掉了
  send(ch2, { end: true, index: 2 });
  await sleep(400);
  check('end 之後登出 callback（含掉包的情況）', a && !callbacks.has(ch2.id) && got.join('') === 'ax', `收到 ${got.join('')}`);
}

// 8. 序列化給後端的格式
{
  const ch = mk([], []);
  check('序列化成 __CHANNEL__:<id>', JSON.stringify({ c: ch }) === `{"c":"__CHANNEL__:${ch.id}"}`);
  ch.cleanupCallback();
}

const bad = results.filter((r) => !r).length;
console.log(`\ntest-outchannel: ${results.length - bad}/${results.length} PASS`);
process.exit(bad ? 1 : 0);
