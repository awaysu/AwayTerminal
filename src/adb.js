// ADB 分頁的裝置流程（搬移舊版 `MainWindow.OpenAdbFlow`）。
//
// 舊版 v1.0.18 起 **ADB 不是內建選單項目**，而是一般的「自訂連線」（`KnownTools` 裡的 `ADB`，
// 參數固定 `shell`）。但**開它的時候不直接跑 `adb shell`**：`OpenCustom` 看到執行檔叫 adb
// 就轉去 `OpenAdbFlow`，先問 `adb devices`——接了兩台以上直接跑會噴錯。
//
// 流程（逐項照舊版）：
//   找不到 adb  → 說明 ＋ 問要不要開官方下載頁（`adb.notInstalled`）
//   0 台        → 提示（`adb.noDevice`）
//   1 台        → **直接開**，分頁名稱 `ADB`
//   2 台以上    → 選單選序號，分頁名稱＝**序號**
//
// ⚠️ 和舊版的一個差異：舊版 `AdbDevices` 只留 `state == "device"` 的，所以插了
// 沒授權的手機時會顯示「沒有偵測到 adb 裝置」，讓人以為線沒插好。我們**把
// offline／unauthorized 也列出來**（灰掉、不能選、旁邊寫狀態），這樣看得出問題在哪。

import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';

import { T, fmt } from './strings.js';
import { log } from './bridge.js';

let hooks = {};

export function initAdb(injected) {
  hooks = injected || {};
}

/**
 * 開 ADB 分頁。`adbPath`＝自訂連線裡填的路徑（優先用它，同舊版）。
 * @returns {Promise<boolean>} 有沒有真的開出分頁
 */
export async function openAdb(adbPath) {
  let info;
  try {
    info = await invoke('adb_devices', { adbPath: adbPath || null });
  } catch (e) {
    log(`[adb] ${T['msg.connectFail']}：${e}`);
    await hooks.showInfo?.(T['msg.connectFail'], String(e));
    return false;
  }

  // 找不到 adb → 說明 ＋ 問要不要開下載頁（同舊版 `PromptInstallAdb`）
  if (!info.adb) {
    const go = await hooks.askYesNo?.(T['adb.notInstalled']);
    if (go) await invoke('open_url', { url: info.downloadUrl }).catch(() => {});
    return false;
  }

  return await withDevices(info);
}

/** 拿到 adb 路徑與裝置清單之後：0 台提示、1 台直接開、2 台以上選。 */
async function withDevices(info) {
  const usable = (info.devices || []).filter((d) => d.state === 'device');
  const others = (info.devices || []).filter((d) => d.state !== 'device');

  if (usable.length === 0) {
    // 沒有能用的：如果有 offline／unauthorized 的，把狀態一起講出來（比舊版多的資訊）
    const extra = others.length
      ? '\n\n' + others.map((d) => `${d.serial}　${d.state}`).join('\n')
      : '';
    await hooks.showInfo?.(T['adb.pickDevice'], T['adb.noDevice'] + extra);
    return false;
  }

  if (usable.length === 1) {
    // 一台 → 直接開（分頁名稱 ADB，同舊版 `NextName("ADB")`）
    return await open(info.adb, null);
  }

  // 兩台以上 → 選裝置
  const serial = await hooks.pickFromList?.(
    T['adb.pickDevice'],
    usable.map((d) => ({ value: d.serial, label: d.serial })),
    others.map((d) => ({ value: '', label: `${d.serial}　${d.state}`, disabled: true })),
  );
  if (!serial) return false;
  return await open(info.adb, serial);
}

let downloading = false;

/**
 * 「地端 ▾ → ADB」（2.1.11，使用者要求）：**不搜尋**，只看固定位置
 *（`<app_local_data_dir>/platform-tools`）；沒有就依作業系統從 Google 下載 platform-tools 解到那裡，
 * 下載完接著走同一套裝置流程。
 */
export async function openBuiltinAdb() {
  if (downloading) {
    hooks.toast?.(fmt('adb.downloading', ''));
    return false;
  }
  let info;
  try {
    info = await invoke('adb_devices', { adbPath: null, builtin: true });
  } catch (e) {
    log(`[adb] ${T['msg.connectFail']}：${e}`);
    await hooks.showInfo?.(T['msg.connectFail'], String(e));
    return false;
  }
  if (!info.adb) {
    downloading = true;
    const un = await listen('adb-download', (ev) => {
      const { got = 0, total = 0 } = ev.payload || {};
      const mb = (n) => (n / 1048576).toFixed(1);
      const pct = total > 0 ? `${Math.floor((got * 100) / total)}%（${mb(got)} / ${mb(total)} MB）` : `${mb(got)} MB`;
      hooks.toast?.(fmt('adb.downloading', pct));
    });
    hooks.toast?.(fmt('adb.downloading', ''));
    try {
      const path = await invoke('adb_download');
      log(`[adb] 下載完成：${path}`);
      hooks.toast?.(T['adb.downloaded']);
    } catch (e) {
      log(`[adb] 下載失敗：${e}`);
      await hooks.showInfo?.(T['tb.adb'], fmt('adb.downloadFail', String(e)));
      return false;
    } finally {
      downloading = false;
      un();
    }
    try {
      info = await invoke('adb_devices', { adbPath: null, builtin: true });
    } catch (e) {
      await hooks.showInfo?.(T['msg.connectFail'], String(e));
      return false;
    }
    if (!info.adb) {
      await hooks.showInfo?.(T['tb.adb'], fmt('adb.downloadFail', 'adb'));
      return false;
    }
  }
  return await withDevices(info);
}

async function open(adb, serial) {
  try {
    await hooks.createSession({ kind: 'adb', adb: { path: adb, serial: serial || null } });
    log(`[adb] 開了 ADB 分頁：${serial ? fmt('adb.opened', serial) : 'ADB'}`);
    return true;
  } catch (e) {
    log(`[adb] ${T['msg.connectFail']}：${e}`);
    await hooks.showInfo?.(T['msg.connectFail'], String(e));
    return false;
  }
}

/** 這條自訂連線指向 adb 嗎（同舊版 `IsAdbExe`：看檔名）。 */
export function isAdbConn(conn) {
  if (!conn || conn.viaPowerShell) return false; // 舊版：走 PowerShell 的不轉（`!conn.ViaPowerShell &&`）
  const base = String(conn.path || '')
    .split(/[\\/]/)
    .pop()
    .toLowerCase();
  return base === 'adb' || base === 'adb.exe';
}
