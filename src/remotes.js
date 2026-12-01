// 工具列「遠端 ▾」（2.1.11，使用者要求）。
//
// 選單：儲存的 SSH／Telnet 連線（`settings.remoteSaved`）→ 分隔線 → SSH/Telnet… → 連接埠… → ADB
// - SSH/Telnet 對話框多一顆「儲存」：存到分隔線上面（不存密碼，同我的最愛）。
// - 點儲存的那一筆＝直接連線（密碼在終端機問，同我的最愛）。
// - 右鍵那一筆：編輯…（開對話框改，按「儲存」覆蓋、按「連線」直接連）／刪除。
//
// 選單的開關（hideMenus／showMenuUnder）沿用 tabbar.js 的，由 initRemotes 注入。

import { invoke } from '@tauri-apps/api/core';

import { T, fmt } from './strings.js';
import { log } from './bridge.js';
import { openConnDialog } from './sshdlg.js';
import { addConnFavorite } from './favs.js';
import { iconImg } from './icons.js';

let hooks = {};
const el = {};
let saved = [];

/** 一筆儲存連線在選單上的名字：`user@host:port`（預設埠不寫），Telnet 後面標 (Telnet)。 */
export function remoteLabel(r) {
  const p = r.params || {};
  const defPort = r.kind === 'telnet' ? 23 : 22;
  let s = (p.user ? `${p.user}@` : '') + (p.host || '');
  if (p.port && Number(p.port) !== defPort) s += `:${p.port}`;
  if (r.kind === 'telnet') s += ' (Telnet)';
  return s;
}

function sameTarget(a, b) {
  const pa = a.params || {};
  const pb = b.params || {};
  return (
    a.kind === b.kind &&
    String(pa.host || '').toLowerCase() === String(pb.host || '').toLowerCase() &&
    Number(pa.port) === Number(pb.port) &&
    String(pa.user || '') === String(pb.user || '')
  );
}

async function load() {
  try {
    saved = (await invoke('remote_saved_get')) || [];
  } catch (e) {
    log(`[remote] 讀不到儲存的連線：${e}`);
    saved = [];
  }
}

async function store(list) {
  try {
    saved = (await invoke('remote_saved_set', { list })) || [];
  } catch (e) {
    log(`[remote] 儲存失敗：${e}`);
  }
}

/** 存一筆。`replaceIdx`＝編輯中的那一筆；沒有的話同主機／埠／帳號的舊筆會被取代。 */
async function saveRemote(kind, params, replaceIdx) {
  const item = { kind, params };
  const list = saved.slice();
  if (Number.isInteger(replaceIdx) && replaceIdx >= 0 && replaceIdx < list.length) {
    list[replaceIdx] = item;
  } else {
    const i = list.findIndex((x) => sameTarget(x, item));
    if (i >= 0) list[i] = item;
    else list.push(item);
  }
  await store(list);
  hooks.toast?.(T['remote.saved']);
}

async function connect(kind, params) {
  await hooks.createSession(kind === 'telnet' ? { kind: 'telnet', telnet: params } : { kind: 'ssh', ssh: params });
}

/**
 * 開 SSH/Telnet 對話框並處理結果（連線／儲存／加到我的最愛）。
 * `editIdx`＝從「編輯…」進來的那一筆（儲存時覆蓋它）。
 */
export async function openRemoteDialog(editIdx) {
  try {
    const s = await invoke('settings_get');
    let defaults = {
      port: 22,
      useAgent: true,
      keepaliveMins: s.keepAliveMins,
      autoReconnect: s.autoReconnect,
    };
    let kind = 'ssh';
    const editing = Number.isInteger(editIdx) ? saved[editIdx] : null;
    if (editing) {
      defaults = { ...editing.params };
      kind = editing.kind;
    }
    const r = await openConnDialog(defaults, kind);
    if (!r) return;
    if (r.action === 'favorite') {
      await addConnFavorite(r.kind, r.params);
      return;
    }
    if (r.action === 'save') {
      await saveRemote(r.kind, r.params, editing ? editIdx : undefined);
      return;
    }
    await connect(r.kind, r.params);
  } catch (err) {
    log(`[remote] ${T['msg.connectFail']}：${err}`);
    await hooks.showInfo?.(T['msg.connectFail'], String(err));
  }
}

function render() {
  el.saved.textContent = '';
  saved.forEach((r, i) => {
    const item = document.createElement('div');
    item.className = 'menu-item with-icon';
    item.dataset.remote = String(i);
    item.appendChild(iconImg('ssh-telnet', 'menu-ico'));
    const label = document.createElement('span');
    label.className = 'menu-label';
    label.textContent = remoteLabel(r);
    item.appendChild(label);
    el.saved.appendChild(item);
  });
  // 沒有儲存的連線時分隔線也不要（不然選單最上面是一條線）
  el.sep.hidden = saved.length === 0;
}

function applyTexts() {
  const lbl = el.btn.querySelector('.tool-label');
  if (lbl) lbl.textContent = T['tb.remote'] + ' ▾';
  el.btn.title = T['tip.remote'];
  const ssh = el.menu.querySelector('[data-kind="ssh"] .menu-label');
  if (ssh) ssh.textContent = T['tb.ssh'] + '…';
  const com = el.menu.querySelector('[data-kind="com"] .menu-label');
  if (com) com.textContent = T['tb.com'] + '…';
  const adb = el.menu.querySelector('[data-kind="adb"] .menu-label');
  if (adb) adb.textContent = T['tb.adb'];
  el.itemMenu.querySelector('[data-ritem="edit"]').textContent = T['remote.edit'];
  el.itemMenu.querySelector('[data-ritem="delete"]').textContent = T['remote.delete'];
  render();
}

/**
 * @param {object} injected  { createSession, showInfo, askYesNo, toast, hideMenus, showMenu, showMenuUnder, onLangChange }
 */
export async function initRemotes(injected) {
  hooks = injected || {};
  el.btn = document.getElementById('btn-remote');
  el.menu = document.getElementById('remote-menu');
  el.saved = document.getElementById('remote-saved');
  el.sep = document.getElementById('remote-sep');
  el.itemMenu = document.getElementById('remote-item-menu');

  await load();
  render();
  hooks.onLangChange?.(applyTexts);
  applyTexts();

  el.btn.addEventListener('click', async (e) => {
    e.stopPropagation();
    const show = el.menu.hidden;
    hooks.hideMenus();
    if (!show) return;
    await load();
    render();
    hooks.showMenuUnder(el.menu, el.btn);
  });

  el.menu.addEventListener('click', async (e) => {
    const one = e.target.closest('[data-remote]');
    if (one) {
      hooks.hideMenus();
      const r = saved[Number(one.dataset.remote)];
      if (!r) return;
      try {
        await connect(r.kind, r.params);
      } catch (err) {
        log(`[remote] ${T['msg.connectFail']}：${err}`);
        await hooks.showInfo?.(T['msg.connectFail'], String(err));
      }
      return;
    }
    const kind = e.target.closest('[data-kind]');
    if (!kind) return;
    hooks.hideMenus();
    if (kind.dataset.kind === 'ssh') await openRemoteDialog();
    // 連接埠、ADB（2.1.11 從「地端」搬來）：流程照舊，在 tabbar.js 的 newSession
    else await hooks.newSession?.(kind.dataset.kind);
  });

  // 右鍵儲存的那一筆 → 編輯／刪除
  el.menu.addEventListener('contextmenu', (e) => {
    const one = e.target.closest('[data-remote]');
    e.preventDefault();
    if (!one) return;
    e.stopPropagation();
    hooks.showMenu(el.itemMenu, e.clientX, e.clientY, { idx: one.dataset.remote });
  });

  el.itemMenu.addEventListener('click', async (e) => {
    const act = e.target.closest('[data-ritem]');
    if (!act) return;
    const idx = Number(el.itemMenu.dataset.idx);
    hooks.hideMenus();
    const r = saved[idx];
    if (!r) return;
    if (act.dataset.ritem === 'edit') {
      await openRemoteDialog(idx);
      return;
    }
    const ok = await hooks.askYesNo?.(T['remote.delete'], fmt('remote.deleteConfirm', remoteLabel(r)));
    if (!ok) return;
    await store(saved.filter((_, i) => i !== idx));
    render();
  });
}
