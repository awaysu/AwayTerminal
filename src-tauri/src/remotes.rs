//! 「遠端 ▾」儲存的 SSH／Telnet 連線（2.1.11，使用者要求）。
//!
//! SSH/Telnet 對話框多一顆「儲存」→ 存進 `settings.remote_saved`，顯示在「遠端 ▾」
//! 分隔線上面。每筆是 `{ kind: "ssh"|"telnet", params: {...} }`，params 就是對話框
//! 送出的那個物件（**不含密碼**，同我的最愛）。前端整份讀、整份寫。

use std::sync::Arc;

use tauri::State;

use crate::settings::SettingsStore;

/// 最多存幾筆（選單太長就不好用了；超過時丟最舊的）。
const MAX_SAVED: usize = 50;

#[tauri::command]
pub fn remote_saved_get(settings: State<'_, Arc<SettingsStore>>) -> Vec<serde_json::Value> {
    settings.get().remote_saved
}

#[tauri::command]
pub fn remote_saved_set(
    list: Vec<serde_json::Value>,
    settings: State<'_, Arc<SettingsStore>>,
) -> Vec<serde_json::Value> {
    let mut list: Vec<serde_json::Value> = list
        .into_iter()
        .filter(|v| {
            let kind = v.get("kind").and_then(|k| k.as_str()).unwrap_or("");
            let host = v
                .get("params")
                .and_then(|p| p.get("host"))
                .and_then(|h| h.as_str())
                .unwrap_or("");
            (kind == "ssh" || kind == "telnet") && !host.trim().is_empty()
        })
        .map(|mut v| {
            // 保險：就算前端送了密碼也不存
            if let Some(p) = v.get_mut("params").and_then(|p| p.as_object_mut()) {
                p.remove("password");
            }
            v
        })
        .collect();
    if list.len() > MAX_SAVED {
        list.drain(..list.len() - MAX_SAVED);
    }
    let after = settings.update(|s| s.remote_saved = list);
    after.remote_saved
}
