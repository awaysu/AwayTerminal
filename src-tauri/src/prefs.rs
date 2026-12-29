//! 設定視窗的後端（搬移舊版 `Dialogs/SettingsDialog` 的「按確定才套用」那一段）。
//!
//! | 舊版 | 出處 | 這裡 |
//! |---|---|---|
//! | 按「確定」→ 寫進 `AppSettings` → `Save()` | `Ok_Click` | [`settings_apply`]（一次收全部欄位，走既有的防抖寫檔） |
//! | 按確定後 `PostTheme()` 重送 `T{json}` | `Settings_Click` | 同（[`settings_apply`] 自己 emit） |
//! | 按確定後 `ApplyWebDefaultBg()` | 同上 | 前端自己設 `body` 背景（我們沒有 WebView2 的 `DefaultBackgroundColor`） |
//! | `Loc.SetLang(lang)` | 同上 | [`crate::i18n::set_lang`] ＋前端 `setLang()`，**不必重啟** |
//! | 按「取消」什麼都不動 | `IsCancel` | 前端不呼叫這個 command 就好 |
//!
//! 舊版對話框只有 5 個欄位（語言／字型／字級／前景／背景／`imeQuietMs`／檔案總管選單）。
//! PM 在 TASK-015 要求「`settings.json` 已有的欄位全部要能從這裡改」，所以多收了
//! `restoreBufferLines`／`keepAliveMins`／`autoReconnect`／log 三項／`exitRestoreTabs`／
//! 沙盒預設。哪些是舊版就有的、哪些是新版多的，對照表在 `docs/SETTINGS.md`。

use std::sync::Arc;

use tauri::{AppHandle, State};

use crate::settings::{AppSettings, SettingsStore};

/// 設定視窗按「確定」時送回來的東西。**每個欄位都是 `Option`**：
/// 沒帶的就不動（前端只送它真的有 UI 的欄位，之後加欄位不必改這個結構）。
#[derive(Debug, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrefsPatch {
    pub language: Option<String>,
    pub font_family: Option<String>,
    /// 終端機渲染器（`auto`／`webgl`／`canvas`／`dom`）。改了要重開分頁才生效。
    pub renderer: Option<String>,
    pub font_size: Option<u32>,
    pub foreground: Option<String>,
    pub background: Option<String>,
    pub ime_quiet_ms: Option<u32>,
    pub restore_buffer_lines: Option<u32>,
    pub keep_alive_mins: Option<u32>,
    pub auto_reconnect: Option<bool>,
    pub log_dir: Option<String>,
    pub log_timestamp: Option<bool>,
    pub log_append: Option<bool>,
    pub exit_restore_tabs: Option<bool>,
    pub sandbox_default: Option<bool>,
    pub vpc_default: Option<bool>,
    /// 「開啟時可選模型」（2.0.3）。
    pub ask_model_on_open: Option<bool>,
    /// 模型清單「自動更新」與它的整點（2.0.7）。
    pub model_auto_refresh: Option<bool>,
    pub model_auto_refresh_hour: Option<u8>,
}

/// 自動更新模型清單可以選的整點：01:00、03:00、…、23:00（使用者 2026-10-05 指定）。
pub fn valid_refresh_hour(h: u8) -> bool {
    (1..=23).contains(&h) && h % 2 == 1
}

/// 顏色字串的驗證（舊版 `ValidColor`：認不出來就退回預設）。
///
/// 只接受 `#RGB`／`#RRGGBB`——xterm.js 的 `theme` 也只吃這種，
/// 舊版 WPF 的 `ColorConverter` 還吃 `Red` 這類名稱，但那些在 CSS 與 xterm 之間
/// 行為不一致（`Red` 在 xterm 6 是可以的，但 `#` 開頭才保證一致），所以收窄。
pub fn valid_color(text: &str, fallback: &str) -> String {
    let t = text.trim();
    let hex = t.strip_prefix('#').unwrap_or("");
    if (hex.len() == 3 || hex.len() == 6) && hex.chars().all(|c| c.is_ascii_hexdigit()) {
        t.to_string()
    } else {
        fallback.to_string()
    }
}

/// 設定檔存不進去的原因（`None`＝正常）。BUG D6：settings.json 解析失敗時整個工作階段
/// 只改記憶體、不寫檔——設定視窗按確定後要問一次，存不進去就告訴使用者，別默默吞掉。
#[tauri::command]
pub fn settings_readonly_reason(settings: State<'_, Arc<SettingsStore>>) -> Option<String> {
    settings.readonly_reason()
}

/// 套用設定（舊版 `Ok_Click` ＋ `Settings_Click` 的後半段）。
///
/// 回傳套用後的完整設定，前端拿去重畫（也用來驗證 clamp 的結果）。
#[tauri::command]
pub fn settings_apply(
    app: AppHandle,
    patch: PrefsPatch,
    settings: State<'_, Arc<SettingsStore>>,
) -> AppSettings {
    // log 資料夾被清空時的預設值：有 AI agent 工作目錄就 `<工作目錄>\log`（2.1.5），
    // 沒有才是啟動時 `fill_log_dir` 的「我的文件\AwayTerminalLogs」
    let default_log_dir = {
        use tauri::Manager;
        let work = settings.get().agent_work_dir;
        if work.trim().is_empty() {
            app.path()
                .document_dir()
                .ok()
                .map(|d| d.join("AwayTerminalLogs").to_string_lossy().to_string())
        } else {
            Some(std::path::Path::new(work.trim()).join("log").to_string_lossy().to_string())
        }
    };
    let after = settings.update(|s| {
        if let Some(lang) = &patch.language {
            // 認得的八種才收（前端的 `LANGS`）；認不出來就不動，避免把設定寫壞
            if crate::i18n::is_supported_lang(lang) {
                s.language = lang.clone();
            }
        }
        if let Some(r) = &patch.renderer {
            // 只認這四個，別的值忽略（前端下拉只會送這四個，但設定檔可能被手改）
            if ["auto", "webgl", "canvas", "dom"].contains(&r.as_str()) {
                s.renderer = r.clone();
            }
        }
        if let Some(f) = &patch.font_family {
            // 舊版：空白就退回 Cascadia Mono
            let f = f.trim();
            s.font_family = if f.is_empty() {
                AppSettings::default().font_family
            } else {
                f.to_string()
            };
        }
        if let Some(size) = patch.font_size {
            // 舊版收 6~72 再由 xterm 自己處理；我們照 `z` 協定的 6~40（見 clamp_font_size）
            s.font_size = AppSettings::clamp_font_size(size).unwrap_or(s.font_size);
        }
        if let Some(c) = &patch.foreground {
            s.foreground = valid_color(c, &AppSettings::default().foreground);
        }
        if let Some(c) = &patch.background {
            s.background = valid_color(c, &AppSettings::default().background);
        }
        if let Some(ms) = patch.ime_quiet_ms {
            s.ime_quiet_ms = ms.min(150); // 舊版 Math.Clamp(q, 0, 150)
        }
        if let Some(n) = patch.restore_buffer_lines {
            s.restore_buffer_lines = n.min(100_000);
        }
        if let Some(m) = patch.keep_alive_mins {
            s.keep_alive_mins = m.min(1440);
        }
        if let Some(b) = patch.auto_reconnect {
            s.auto_reconnect = b;
        }
        if let Some(d) = &patch.log_dir {
            let d = d.trim();
            if !d.is_empty() {
                s.log_dir = d.to_string();
            } else if let Some(def) = &default_log_dir {
                // 空字串不能存：log 會寫到程式的工作目錄（D11）→ 回到預設的「我的文件\AwayTerminalLogs」
                s.log_dir = def.clone();
            }
            // 連文件資料夾都拿不到就保留原值
        }
        if let Some(b) = patch.log_timestamp {
            s.log_timestamp = b;
        }
        if let Some(b) = patch.log_append {
            s.log_append = b;
        }
        if let Some(b) = patch.exit_restore_tabs {
            s.exit_restore_tabs = b;
        }
        if let Some(b) = patch.vpc_default {
            s.vpc_default = b;
        }
        if let Some(b) = patch.sandbox_default {
            s.sandbox_default = b;
        }
        if let Some(b) = patch.ask_model_on_open {
            s.ask_model_on_open = b;
        }
        if let Some(b) = patch.model_auto_refresh {
            s.model_auto_refresh = b;
        }
        if let Some(h) = patch.model_auto_refresh_hour {
            // 只收奇數整點；別的值不動（下拉只會送這幾個，但設定檔可能被手改）
            if valid_refresh_hour(h) {
                s.model_auto_refresh_hour = h;
            }
        }
    });

    // 語言要在重送 `T{json}` 之前設好（那包 JSON 裡有搜尋列與代理狀態的字）
    crate::i18n::set_lang(&after.language);
    crate::host::emit_host(&app, format!("T{}", after.theme_json()));
    println!(
        "[AwayTerminal] 設定已套用：語言={} 字型={} {}px 前景={} 背景={} imeQuiet={}ms",
        after.language,
        after.font_family,
        after.font_size,
        after.foreground,
        after.background,
        after.ime_quiet_ms
    );
    after
}

/// 「清除已接受的弱演算法記錄」（設定視窗的按鈕）。回傳清掉幾筆。
///
/// 這類「記錄型」的欄位不給一般的編輯 UI（PM 在 TASK-015 A2 定的），只給一個清除鈕。
#[tauri::command]
pub fn ssh_weak_clear(settings: State<'_, Arc<SettingsStore>>) -> usize {
    let n = settings.get().ssh_weak_accepted.len();
    settings.update(|s| s.ssh_weak_accepted.clear());
    println!("[AwayTerminal] 已清除弱演算法記錄：{n} 筆");
    n
}

/// 字型清單（設定視窗的字型下拉）。
///
/// 實作在 [`crate::fonts`]：自帶字型（`builtin`）、使用者下載／匯入的（`user`）、
/// 這台機器裝的（`system`），每一筆都帶 `mono` 與 `source`，等寬排前面。
/// 掃描結果有快取，而且啟動時就在背景暖機，所以這個 command 幾乎是立即回。
///
/// 下拉最後一項是「自訂…」，清單之外的名稱使用者仍然可以自己打。
#[tauri::command]
pub fn font_list() -> Vec<crate::fonts::FontFamily> {
    crate::fonts::families()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 顏色驗證：認得的照用，認不出來的退回預設（同舊版 `ValidColor`）。
    #[test]
    fn validates_colors() {
        assert_eq!(valid_color("#E0E0E0", "#fallback"), "#E0E0E0");
        assert_eq!(valid_color("  #1e1e1e  ", "#fallback"), "#1e1e1e");
        assert_eq!(valid_color("#abc", "#fallback"), "#abc");
        // 名稱式顏色**刻意不收**（見 `valid_color` 的註解）
        assert_eq!(valid_color("Red", "#fallback"), "#fallback");
        assert_eq!(valid_color("#12345", "#fallback"), "#fallback");
        assert_eq!(valid_color("", "#fallback"), "#fallback");
        assert_eq!(valid_color("#GGGGGG", "#fallback"), "#fallback");
    }

    /// 自動更新的整點只收 01／03／…／23。
    #[test]
    fn refresh_hour_is_odd_and_in_range() {
        for h in [1u8, 3, 5, 7, 9, 11, 13, 15, 17, 19, 21, 23] {
            assert!(valid_refresh_hour(h), "{h}");
        }
        for h in [0u8, 2, 4, 12, 22, 24, 25, 255] {
            assert!(!valid_refresh_hour(h), "{h}");
        }
    }

    /// 字型清單不會是空的（不然下拉會是空白，使用者以為壞了）。
    /// 內容本身的斷言在 `crate::fonts` 的測試裡。
    #[test]
    fn font_list_is_never_empty() {
        assert!(!font_list().is_empty());
    }
}
