//! 診斷檔 `<app_local_data_dir>/diag.log`（2.1.12 起；2.1.13 搬成獨立模組）。
//!
//! 安裝版沒有 console、stdout 也看不到，「畫面卡住」這類只在使用者機器上發生的事
//! 只能靠這個檔案。前端用 `diag_line` command 寫，後端（輸出 pump 等沒有 `AppHandle`
//! 的地方）直接呼叫 [`line`]。超過 1 MB 就改名成 `diag.old.log` 重來（只留一份舊的）。

use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

static DIR: OnceLock<PathBuf> = OnceLock::new();
/// 寫檔要排隊：pump 執行緒與 IPC 執行緒可能同時寫，輪替那一步不可以交錯。
static LOCK: Mutex<()> = Mutex::new(());

const MAX: u64 = 1024 * 1024;

/// 啟動時設定一次目錄（`setup` 裡呼叫）。重複呼叫只認第一次。
pub fn init(dir: PathBuf) {
    let _ = DIR.set(dir);
}

/// 寫一行。還沒 [`init`]、或寫檔失敗都安靜略過——診斷不可以反過來弄壞程式。
pub fn line(msg: &str) {
    let Some(dir) = DIR.get() else {
        return;
    };
    let _guard = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let _ = append(dir, msg);
}

fn append(dir: &Path, msg: &str) -> std::io::Result<()> {
    use std::io::Write;
    std::fs::create_dir_all(dir)?;
    let path = dir.join("diag.log");
    if std::fs::metadata(&path).map(|m| m.len() > MAX).unwrap_or(false) {
        let _ = std::fs::rename(&path, dir.join("diag.old.log"));
    }
    let mut f = std::fs::OpenOptions::new().create(true).append(true).open(&path)?;
    let line: String = msg.chars().take(4000).collect();
    writeln!(
        f,
        "{} v{} {}",
        chrono::Local::now().format("%Y-%m-%d %H:%M:%S%.3f"),
        env!("CARGO_PKG_VERSION"),
        line.replace(['\r', '\n'], " ")
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn append_writes_one_line_and_rotates() {
        let dir = std::env::temp_dir().join(format!("awayterm-diag-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        append(&dir, "hello\r\nworld").unwrap();
        let text = std::fs::read_to_string(dir.join("diag.log")).unwrap();
        assert_eq!(text.lines().count(), 1);
        assert!(text.contains("hello  world"));

        // 超過上限 → 下一次寫入前輪替
        std::fs::write(dir.join("diag.log"), vec![b'x'; (MAX + 1) as usize]).unwrap();
        append(&dir, "after").unwrap();
        assert!(dir.join("diag.old.log").is_file());
        let text = std::fs::read_to_string(dir.join("diag.log")).unwrap();
        assert!(text.contains("after") && text.lines().count() == 1);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
