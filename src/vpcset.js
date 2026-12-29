// 設定 → AwayVirtualPC（2.1.16）：安裝 AwayTerminal 預設的範本 VM，給「在 AwayVirtualPC 執行」的
// agent 分頁用（後端 `src-tauri/src/vpc.rs`）。
//
// 使用者 2026-12-17 定案：
//   - 只有 Windows 11、Windows 10、Ubuntu、Android 四種
//   - 前三種選 ISO 就自動安裝；先提醒要花一段時間，安裝中顯示進度條
//   - 裝好一台，分頁右鍵的「在 AwayVirtualPC 執行」才能勾
//     （2026-12-28 放寬：AwayVirtualPC 裡有現成的 VM 也能勾，勾的時候選要用哪一台）
//
// 2026-12-29：裝好的 Windows 10／Ubuntu 可以「匯出」成一個檔，換電腦或重灌後「匯入」就不必重裝
// （要 AwayVirtualPC 0.1.8）；Ubuntu 另外可以「下載」現成的（清單由後端抓，有才顯示按鈕）。
// **Windows 不提供下載**：裝好的 Windows 映像不能散布。
//
// AwayVirtualPC 不回報安裝進度：進度條是後端拿「VM 磁碟長了多大」估的，旁邊另外顯示經過時間。
// 按鈕立刻生效（同 OpenCode 資料庫的「清理」），不等設定視窗的「確定」；安裝在背景跑，
// 關掉設定視窗也不影響，裝好或失敗會跳提示。

import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';

import { T, fmt } from './strings.js';
import { log } from './bridge.js';
import { isWindowsOS } from './i18n.js';

const el = {};
/** AwayVirtualPC 的下載頁（同後端 `vpc::DOWNLOAD_URL`）。 */
const DOWNLOAD_URL = 'https://www.awaysu.cc/software/awayvirtualpc';
let hooks = {};
/** 最近一次 `vpc_status` 的結果（事件來的進度直接改這裡再重畫）。 */
let status = null;
/** 可以下載的現成範本（`vpc_catalog`）：key → `{ url, bytes, label }`。抓不到＝空的，不顯示按鈕。 */
let catalog = {};
/** 安裝以外的背景工作（取消時問的話不一樣、按鈕叫「取消」）。 */
const TRANSFER_PHASES = ['exporting', 'importing', 'downloading'];

/** 這個平台有沒有 AwayVirtualPC 整合（先只做 Windows）。 */
export function vpcSupported() {
  return isWindowsOS();
}

function $(id) {
  return document.getElementById(id);
}

function mmss(secs) {
  const m = Math.floor(secs / 60);
  const s = secs % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function stateText(tpl) {
  const p = tpl.progress;
  switch (tpl.state) {
    case 'ready':
      return T['vpc.stReady'];
    case 'incomplete':
      return p && p.phase === 'failed' ? fmt('vpc.stFailed', p.error) : T['vpc.stIncomplete'];
    case 'installing':
      return fmt('vpc.stInstalling', T[`vpc.phase.${p.phase}`] || p.phase, mmss(p.elapsedSecs || 0));
    default:
      if (p && p.phase === 'failed') return fmt('vpc.stFailed', p.error);
      return T['vpc.stNone'];
  }
}

function button(text, onClick, disabled = false) {
  const b = document.createElement('button');
  b.type = 'button';
  b.textContent = text;
  b.disabled = disabled;
  b.addEventListener('click', onClick);
  return b;
}

function render() {
  if (!el.list) return;
  el.list.textContent = '';
  if (!status) return;
  const found = !!status.exe;
  // 匯出／匯入要新版的 AwayVirtualPC：舊版照樣顯示按鈕但灰掉，滑鼠移上去說要哪一版
  const packOk = status.packSupported === true;
  const packTip = found && !packOk ? fmt('vpc.needNewer', status.packMinVersion || '') : '';
  const packButton = (text, onClick) => {
    const b = button(text, onClick, !packOk);
    b.title = packTip;
    return b;
  };
  el.exe.textContent = found ? status.exe : T['vpc.notFound'];
  el.exe.title = found ? status.exe : '';
  el.download.hidden = found;
  for (const tpl of status.templates) {
    const name = document.createElement('span');
    name.className = 'vpc-name';
    name.textContent = tpl.label;

    const st = document.createElement('span');
    st.className = 'vpc-state';
    const txt = document.createElement('span');
    txt.className = 'sd-hint';
    txt.textContent = stateText(tpl);
    txt.title = txt.textContent;
    st.append(txt);
    if (tpl.state === 'installing') {
      const bar = document.createElement('progress');
      bar.max = 100;
      bar.value = tpl.progress.percent || 0;
      st.append(bar);
    }

    const btns = document.createElement('span');
    btns.className = 'vpc-btns';
    if (tpl.state === 'installing') {
      const transfer = TRANSFER_PHASES.includes(tpl.progress && tpl.progress.phase);
      btns.append(button(T[transfer ? 'dlg.cancel' : 'vpc.cancel'], () => cancel(tpl)));
    } else if (tpl.state === 'none') {
      btns.append(button(T['vpc.install'], () => install(tpl), !found));
      // 不必安裝的兩條路：匯入自己以前匯出的檔；有現成的就下載
      if (tpl.portable) btns.append(packButton(T['vpc.import'], () => importTpl(tpl)));
      if (tpl.downloadable && catalog[tpl.key]) btns.append(packButton(T['vpc.downloadTpl'], () => download(tpl)));
    } else {
      // 裝好的可以重裝、匯出或移除；沒裝完的只能移除（再重新安裝）
      if (tpl.state === 'ready') btns.append(button(T['vpc.reinstall'], () => install(tpl, true)));
      if (tpl.state === 'ready' && tpl.portable) btns.append(packButton(T['vpc.export'], () => exportTpl(tpl)));
      btns.append(button(T['vpc.remove'], () => remove(tpl)));
    }
    el.list.append(name, st, btns);
  }
}

/** 執行中的虛擬主機那一區：每 5 秒問一次（設定視窗開著、而且看得到這一類時才問）。 */
let runningTimer = null;
/** 正在關機的 VM（按鈕灰掉、顯示「關機中」，下一次列表沒有它就算關好了）。 */
const stopping = new Set();

function pageVisible() {
  const setdlg = document.getElementById('setdlg');
  const page = el.running && el.running.closest('.st-page');
  return !!(setdlg && !setdlg.hidden && page && !page.classList.contains('st-off'));
}

async function refreshRunning() {
  if (!el.running) return;
  let vms;
  try {
    vms = await invoke('vpc_running');
  } catch (e) {
    el.running.textContent = String(e);
    return;
  }
  for (const n of [...stopping]) if (!vms.some((v) => v.name === n)) stopping.delete(n);
  el.running.textContent = '';
  if (vms.length === 0) {
    const none = document.createElement('span');
    none.className = 'sd-hint';
    none.style.gridColumn = '1 / -1';
    none.textContent = T['vpc.noRunning'];
    el.running.append(none);
    return;
  }
  for (const vm of vms) {
    const name = document.createElement('span');
    name.className = 'vpc-name';
    name.textContent = vm.name;
    const who = document.createElement('span');
    who.className = 'sd-hint';
    let desc = vm.tabTitle
      ? fmt('vpc.ownerTab', vm.tabTitle)
      : vm.template
        ? T['vpc.ownerTemplate']
        : T['vpc.ownerOther'];
    if (vm.temporary) desc += `　${T['vpc.temporary']}`;
    if (stopping.has(vm.name)) desc += `　${T['vpc.stopping']}`;
    else if (vm.state !== 'running') desc += `　${T[`vpc.state.${vm.state}`] || vm.state}`;
    who.textContent = desc;
    who.title = desc;
    const btns = document.createElement('span');
    btns.className = 'vpc-btns';
    btns.append(
      button(T['vpc.showVm'], () => invoke('vpc_show', { name: vm.name }).catch((e) => (el.note.textContent = String(e)))),
      button(T['vpc.stop'], () => stopVm(vm), stopping.has(vm.name))
    );
    el.running.append(name, who, btns);
  }
}

async function stopVm(vm) {
  // 安裝中的範本關掉＝安裝失敗，要講清楚；臨時 VM 關機後會自己刪掉
  const body = vm.template
    ? fmt('vpc.askStopTemplate', vm.name)
    : vm.temporary
      ? fmt('vpc.askStopTemp', vm.name)
      : fmt('vpc.askStop', vm.name);
  if (!(await hooks.askYesNo?.(T['vpc.stop'], body))) return;
  stopping.add(vm.name);
  refreshRunning();
  try {
    await invoke('vpc_stop', { name: vm.name });
  } catch (e) {
    el.note.textContent = String(e);
  }
  stopping.delete(vm.name);
  refreshRunning();
  refreshVpc();
}

function startRunningTimer() {
  clearInterval(runningTimer);
  runningTimer = setInterval(() => {
    if (!document.getElementById('setdlg') || document.getElementById('setdlg').hidden) {
      clearInterval(runningTimer);
      runningTimer = null;
      return;
    }
    if (pageVisible()) refreshRunning();
  }, 5000);
}

/** 重新讀一次狀態並重畫（開設定視窗、按了按鈕之後）。 */
export async function refreshVpc() {
  if (!el.list) return;
  try {
    status = await invoke('vpc_status');
  } catch (e) {
    status = null;
    el.note.textContent = String(e);
  }
  render();
  // 有沒有現成的可以下載（要連網路，不等它：回來再補上按鈕）
  if (status && status.exe && status.templates.some((t) => t.downloadable)) {
    invoke('vpc_catalog')
      .then((list) => {
        catalog = Object.fromEntries((list || []).map((d) => [d.key, d]));
        render();
      })
      .catch(() => {});
  }
  if (status && status.exe) {
    refreshRunning();
    if (!runningTimer) startRunningTimer();
  } else if (el.running) {
    el.running.textContent = '';
  }
}

async function install(tpl, reinstall = false) {
  el.note.textContent = '';
  if (reinstall) {
    // 重裝＝先移除再裝（從它複製出來的 VM 還在時 AwayVirtualPC 會拒絕移除，錯誤照實顯示）
    if (!(await hooks.askYesNo?.(tpl.label, fmt('vpc.askReinstall', tpl.label)))) return;
    try {
      await invoke('vpc_remove', { key: tpl.key });
    } catch (e) {
      el.note.textContent = String(e);
      await refreshVpc();
      return;
    }
  }
  let iso = null;
  if (tpl.needsIso) {
    iso = await invoke('vpc_pick_iso').catch((e) => {
      el.note.textContent = String(e);
      return null;
    });
    if (!iso) {
      await refreshVpc();
      return;
    }
    // 檔名看起來是別的系統（例如 Windows 10 那格選了 Windows 11 的光碟）：多問一句，不擋
    const other = await invoke('vpc_iso_check', { key: tpl.key, iso }).catch(() => null);
    if (other && !(await hooks.askYesNo?.(tpl.label, fmt('vpc.isoMismatch', tpl.label, other)))) {
      await refreshVpc();
      return;
    }
  }
  // 先講清楚要花多久（使用者要求）：不用一直盯著，關掉設定視窗也會繼續裝
  const time = T[`vpc.time.${tpl.key}`] || '';
  if (!(await hooks.askYesNo?.(tpl.label, fmt('vpc.askInstall', tpl.label, time)))) {
    await refreshVpc();
    return;
  }
  try {
    await invoke('vpc_install', { key: tpl.key, iso });
    log(`[vpc] 開始安裝 ${tpl.key}（${iso || '-'}）`);
  } catch (e) {
    el.note.textContent = String(e);
  }
  await refreshVpc();
}

/** 匯出：後端先跳存檔視窗（取消＝null），開始後進度走 `vpc-install` 事件。 */
async function exportTpl(tpl) {
  el.note.textContent = '';
  if (!(await hooks.askYesNo?.(tpl.label, fmt('vpc.askExport', tpl.label)))) return;
  try {
    const file = await invoke('vpc_export', { key: tpl.key });
    if (file) log(`[vpc] 開始匯出 ${tpl.key} → ${file}`);
  } catch (e) {
    el.note.textContent = String(e);
  }
  await refreshVpc();
}

/** 匯入：後端跳選檔視窗（取消＝null）。 */
async function importTpl(tpl) {
  el.note.textContent = '';
  try {
    const file = await invoke('vpc_import', { key: tpl.key });
    if (file) log(`[vpc] 開始匯入 ${tpl.key} ← ${file}`);
  } catch (e) {
    el.note.textContent = String(e);
  }
  await refreshVpc();
}

/** 下載現成的並匯入。先講清楚是什麼、多大。 */
async function download(tpl) {
  el.note.textContent = '';
  const entry = catalog[tpl.key];
  if (!entry) return;
  const size = `${(entry.bytes / 1024 / 1024 / 1024).toFixed(1)} GB`;
  if (!(await hooks.askYesNo?.(tpl.label, fmt('vpc.askDownload', tpl.label, entry.label || tpl.label, size)))) return;
  try {
    await invoke('vpc_download', { key: tpl.key });
    log(`[vpc] 開始下載 ${tpl.key}（${size}）`);
  } catch (e) {
    el.note.textContent = String(e);
  }
  await refreshVpc();
}

async function cancel(tpl) {
  // 匯出取消不會刪掉範本，問的話不一樣；匯入／下載取消和安裝一樣，做到一半的 VM 會被刪掉
  const exporting = tpl.progress && tpl.progress.phase === 'exporting';
  if (!(await hooks.askYesNo?.(tpl.label, fmt(exporting ? 'vpc.askCancelExport' : 'vpc.askCancel', tpl.label)))) return;
  await invoke('vpc_install_cancel', { key: tpl.key }).catch(() => {});
  el.note.textContent = T['vpc.cancelling'];
}

async function remove(tpl) {
  if (!(await hooks.askYesNo?.(tpl.label, fmt('vpc.askRemove', tpl.label)))) return;
  el.note.textContent = '';
  try {
    await invoke('vpc_remove', { key: tpl.key });
  } catch (e) {
    el.note.textContent = String(e);
  }
  await refreshVpc();
}

export function applyVpcTexts() {
  if (!el.list) return;
  el.title.textContent = T['vpc.groupTemplates'];
  el.lRunning.textContent = T['vpc.groupRunning'];
  el.lDl.textContent = T['vpc.dlLabel'];
  el.dlLink.textContent = DOWNLOAD_URL;
  el.pick.textContent = T['vpc.pickExeBtn'];
  el.download.textContent = T['vpc.download'];
  el.hint.textContent = T['vpc.settingsHint'];
  render();
}

export function initVpcSettings(injected) {
  hooks = injected || {};
  el.title = $('vpc-l-title');
  el.exe = $('vpc-exe');
  el.pick = $('vpc-exe-pick');
  el.download = $('vpc-download');
  el.list = $('vpc-list');
  el.hint = $('vpc-hint');
  el.note = $('vpc-note');
  el.running = $('vpc-running');
  el.lRunning = $('vpc-l-running');
  el.lDl = $('vpc-l-dl');
  el.dlLink = $('vpc-dl-link');
  if (!el.list) return;
  el.dlLink.addEventListener('click', (e) => {
    e.preventDefault();
    invoke('open_url', { url: DOWNLOAD_URL }).catch(() => {});
  });

  el.pick.addEventListener('click', async () => {
    const p = await invoke('vpc_pick_path').catch((e) => {
      el.note.textContent = String(e);
      return null;
    });
    if (p) await refreshVpc();
  });
  el.download.addEventListener('click', () => {
    invoke('open_url', { url: DOWNLOAD_URL }).catch(() => {});
  });

  // 安裝進度（後端每 2 秒一次）。設定視窗關著也要聽：裝好或失敗要跳提示
  listen('vpc-install', (e) => {
    const p = e.payload;
    if (status) {
      const tpl = status.templates.find((t) => t.key === p.key);
      if (tpl) {
        tpl.progress = p;
        // 匯出不管成不成功，範本都還是裝好的
        if (p.phase === 'done' || p.phase === 'exported' || p.phase === 'exportFailed') tpl.state = 'ready';
        else if (p.phase === 'cancelled') tpl.state = 'none';
        else if (p.phase === 'failed') tpl.state = 'incomplete';
        else tpl.state = 'installing';
      }
      render();
    }
    const label = status?.templates.find((t) => t.key === p.key)?.label || p.key;
    if (p.phase === 'done') {
      hooks.toast?.(fmt('vpc.doneToast', label));
      log(`[vpc] ${p.key} 安裝完成（${p.elapsedSecs} 秒）`);
    } else if (p.phase === 'failed') {
      hooks.toast?.(fmt('vpc.failToast', label, p.error));
      log(`[vpc] ${p.key} 安裝失敗：${p.error}`);
      // 匯入／下載失敗時 VM 不在，照後端的狀態重畫（不是「沒裝完」）
      refreshVpc();
    } else if (p.phase === 'cancelled') {
      el.note.textContent = '';
      refreshVpc();
    } else if (p.phase === 'exported') {
      // 匯出成功：`error` 欄位放的是存檔路徑
      hooks.toast?.(fmt('vpc.exportedToast', label, p.error));
      el.note.textContent = fmt('vpc.exportedToast', label, p.error);
      log(`[vpc] ${p.key} 匯出完成（${p.elapsedSecs} 秒）：${p.error}`);
    } else if (p.phase === 'exportFailed') {
      // 取消也走這裡（錯誤是「已取消」）：範本還在，只把原因留在說明列
      el.note.textContent = fmt('vpc.exportFailToast', label, p.error);
      hooks.toast?.(fmt('vpc.exportFailToast', label, p.error));
      log(`[vpc] ${p.key} 匯出失敗：${p.error}`);
    }
  }).catch(() => {});
}
