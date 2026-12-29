//! AwayVirtualPC 整合（2.1.16）：**AI agent 照樣在本機寫程式，執行與測試交給 VM**。
//!
//! 使用者 2026-12-17 定案的做法（取代先前做到一半的「VM 分頁」）：
//!
//! - 只有本機開的 AI agent 分頁（Claude Code、Codex）會用到 AwayVirtualPC；遠端連線、
//!   PowerShell 分頁都不碰它。
//! - 「設定 → AwayVirtualPC」安裝 AwayTerminal 預設的四台範本 VM（[`TEMPLATES`]）：
//!   Windows 11／10、Ubuntu 選 ISO 自動安裝，Android 用電腦上的 Android SDK。
//! - 分頁右鍵「在 AwayVirtualPC 執行」：至少裝好一台範本才能勾。勾了之後開 agent 時接上
//!   AwayVirtualPC 的 MCP（`AwayVirtualPC mcp`），並附一段指示：程式要在**從範本複製的
//!   臨時 VM** 裡跑，VM 名稱用這個分頁專屬的前綴（[`new_prefix`]）。
//! - 前綴讓 AwayTerminal 認得「這個分頁的 VM」：右鍵「顯示 VM 畫面」打開 AwayVirtualPC
//!   的視窗看它；關分頁時把它們關掉（臨時 VM 關機後 AwayVirtualPC 會自己刪掉）。
//!
//! AwayVirtualPC（https://github.com/awaysu/AwayVirtualPC）是**另外下載的獨立程式**，
//! 兩邊不共用程式碼，只靠它的命令列（`--json`）與 MCP 溝通。目前只在 Windows 上提供。

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use tauri::Emitter;

use crate::i18n::{t, tf};
use crate::settings::{CustomConn, SettingsStore};

/// 下載頁。
pub const DOWNLOAD_URL: &str = "https://www.awaysu.cc/software/awayvirtualpc";

/// MCP 伺服器在 agent 那邊的名字（工具會叫 `mcp__awayvpc__vm_clone` 之類）。
const MCP_NAME: &str = "awayvpc";

#[cfg(windows)]
const EXE_NAME: &str = "AwayVirtualPC.exe";
#[cfg(not(windows))]
const EXE_NAME: &str = "AwayVirtualPC";

/// AwayTerminal 預設的一台範本 VM。
#[derive(Debug, Clone, Copy)]
pub struct Template {
    /// 設定檔（`vpc_ready`）與前端用的 key。
    pub key: &'static str,
    /// AwayVirtualPC 裡的 VM 名稱。
    pub vm: &'static str,
    /// `create --guest` 的值。
    pub guest: &'static str,
    pub label: &'static str,
    /// 要使用者選安裝光碟（Android 不用：系統映像來自 Android SDK）。
    pub needs_iso: bool,
    /// 裝好時磁碟大約多大（GB）。AwayVirtualPC 不回報安裝進度，進度條拿磁碟長了多少來估。
    pub expect_gb: u64,
    /// 給 agent 的說明：`guest_exec` 跑的是什麼。
    pub shell: &'static str,
    /// 可以匯出成一個檔、在別台電腦匯入（2026-12-29，要 AwayVirtualPC 0.1.8）。只有 QEMU 的 VM：
    /// Windows 11 走 Hyper-V（虛擬 TPM 綁在這台電腦上），Android 的系統映像是 Android SDK 的。
    pub portable: bool,
    /// 可以提供「下載現成的」（[`CATALOG_URL`]）。**Windows 一律不行**：裝好的 Windows 映像不能散布。
    pub downloadable: bool,
}

pub const TEMPLATES: &[Template] = &[
    Template {
        key: "win11",
        vm: "awayterm-win11",
        guest: "windows11",
        label: "Windows 11",
        needs_iso: true,
        expect_gb: 14,
        shell: "PowerShell",
        portable: false,
        downloadable: false,
    },
    Template {
        key: "win10",
        vm: "awayterm-win10",
        guest: "windows10",
        label: "Windows 10",
        needs_iso: true,
        expect_gb: 11,
        shell: "PowerShell",
        portable: true,
        downloadable: false,
    },
    Template {
        key: "ubuntu",
        vm: "awayterm-ubuntu",
        guest: "linux",
        label: "Ubuntu",
        needs_iso: true,
        expect_gb: 6,
        shell: "sh",
        portable: true,
        downloadable: true,
    },
    Template {
        key: "android",
        vm: "awayterm-android",
        guest: "android",
        label: "Android",
        needs_iso: false,
        expect_gb: 0,
        shell: "adb shell",
        portable: false,
        downloadable: false,
    },
];

pub fn template(key: &str) -> Option<&'static Template> {
    TEMPLATES.iter().find(|t| t.key == key)
}

/// 這個平台有沒有 AwayVirtualPC 整合（2026-12-17 使用者決定先只做 Windows）。
pub const fn platform_supported() -> bool {
    cfg!(windows)
}

/// 找 AwayVirtualPC 的執行檔：設定裡指定的 → PATH → 常見安裝位置。
pub fn find(settings: &SettingsStore) -> Option<PathBuf> {
    let configured = settings.get().vpc_path;
    let configured = configured.trim();
    if !configured.is_empty() {
        let p = PathBuf::from(configured);
        // 指定的是資料夾也接受
        let p = if p.is_dir() { p.join(EXE_NAME) } else { p };
        if p.is_file() {
            return Some(p);
        }
    }
    if let Some(path) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path) {
            let p = dir.join(EXE_NAME);
            if p.is_file() {
                return Some(p);
            }
        }
    }
    let mut candidates = Vec::new();
    for var in ["LOCALAPPDATA", "ProgramFiles", "ProgramFiles(x86)"] {
        if let Some(base) = std::env::var_os(var) {
            let base = PathBuf::from(base);
            candidates.push(base.join("Programs").join("AwayVirtualPC").join(EXE_NAME));
            candidates.push(base.join("AwayVirtualPC").join(EXE_NAME));
        }
    }
    candidates.into_iter().find(|p| p.is_file())
}

/// 執行 `AwayVirtualPC <args> --json`，回傳解析後的 JSON。
///
/// ⚠️ 輸出**寫到暫存檔、不用管線**：`start` 會開 QEMU（或 Hyper-V／Android 的監看行程），
/// 它們活得比 `start` 久；Windows 上子行程可能繼承到我們給的管線寫入端，那樣讀管線
/// 會一直等到 VM 關機。寫檔就沒有這個問題——等指令本身結束再讀。
///
/// `cancel` 回傳 true 就砍掉**這個自己開的子行程**（只用它的 PID）。
pub fn run_json(
    exe: &Path,
    args: &[&str],
    timeout: Duration,
    cancel: &dyn Fn() -> bool,
) -> Result<serde_json::Value, String> {
    let out_path = std::env::temp_dir().join(format!(
        "awayterminal-vpc-{}-{}.json",
        std::process::id(),
        next_seq()
    ));
    let out_file = std::fs::File::create(&out_path).map_err(|e| e.to_string())?;
    let mut cmd = Command::new(exe);
    cmd.args(args)
        .arg("--json")
        .stdin(Stdio::null())
        .stdout(out_file)
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW); // 不要閃一個黑窗
    }
    let mut child = cmd
        .spawn()
        .map_err(|e| tf("err.launchFailed", &[&exe.display().to_string(), &e.to_string()]))?;
    let start = Instant::now();
    let result = loop {
        match child.try_wait() {
            Ok(Some(_)) => break Ok(()),
            Ok(None) if cancel() => {
                let _ = child.kill();
                let _ = child.wait();
                break Err(t("vpc.cancelled").to_string());
            }
            Ok(None) if start.elapsed() < timeout => std::thread::sleep(Duration::from_millis(100)),
            Ok(None) => {
                let _ = child.kill();
                let _ = child.wait();
                break Err(tf("vpc.timeout", &[&timeout.as_secs().to_string()]));
            }
            Err(e) => break Err(e.to_string()),
        }
    };
    let text = std::fs::read_to_string(&out_path).unwrap_or_default();
    let _ = std::fs::remove_file(&out_path);
    result?;
    parse_reply(&text)
}

/// `--json` 的輸出：最後一行才是 JSON（保險：前面若有其他輸出也不影響）；
/// `{"error": …}` 轉成 `Err`。
fn parse_reply(text: &str) -> Result<serde_json::Value, String> {
    let line = text.lines().rev().find(|l| !l.trim().is_empty()).unwrap_or("");
    let value: serde_json::Value =
        serde_json::from_str(line.trim()).map_err(|_| tf("vpc.badOutput", &[text.trim()]))?;
    if let Some(e) = value.get("error").and_then(|e| e.as_str()) {
        return Err(e.to_string());
    }
    Ok(value)
}

fn next_seq() -> u64 {
    use std::sync::atomic::{AtomicU64, Ordering};
    static SEQ: AtomicU64 = AtomicU64::new(0);
    SEQ.fetch_add(1, Ordering::Relaxed)
}

/// `list --json` 裡的一台 VM（只取用得到的欄位）。
#[derive(Debug, Clone, PartialEq)]
pub struct VmEntry {
    pub name: String,
    /// `stopped`／`running`／`paused`／`restarting`／`unknown`
    pub state: String,
    pub temporary: bool,
}

/// 解析 `list --json`（抽出來方便測試）。
pub fn parse_list(v: &serde_json::Value) -> Vec<VmEntry> {
    let Some(arr) = v.as_array() else {
        return Vec::new();
    };
    arr.iter()
        .filter_map(|vm| {
            Some(VmEntry {
                name: vm.get("name")?.as_str()?.to_string(),
                state: vm
                    .get("state")
                    .and_then(|s| s.as_str())
                    .unwrap_or("unknown")
                    .to_lowercase(),
                temporary: vm
                    .get("config")
                    .and_then(|c| c.get("temporary"))
                    .and_then(|t| t.as_bool())
                    .unwrap_or(false),
            })
        })
        .collect()
}

fn list(exe: &Path) -> Result<Vec<VmEntry>, String> {
    run_json(exe, &["list"], Duration::from_secs(30), &|| false).map(|v| parse_list(&v))
}

/// 已經裝好、可以給 agent 用的範本：設定裡記著裝好了（`vpc_ready`），**而且** AwayVirtualPC
/// 裡真的有那台 VM（使用者可能在 AwayVirtualPC 裡刪掉了）。
pub fn ready_templates(settings: &SettingsStore, vms: &[VmEntry]) -> Vec<&'static Template> {
    let ready = settings.get().vpc_ready;
    TEMPLATES
        .iter()
        .filter(|t| ready.iter().any(|k| k == t.key) && vms.iter().any(|v| v.name == t.vm))
        .collect()
}

/// AwayVirtualPC 裡有沒有**不是 AwayTerminal 範本**的 VM（使用者自己的、或以前的分頁留下來的）。
/// 沒裝完的範本不算：那種不能拿來用。
pub fn has_own_vms(vms: &[VmEntry]) -> bool {
    own_vms(vms).next().is_some()
}

/// 不是 AwayTerminal 範本的 VM。
pub fn own_vms(vms: &[VmEntry]) -> impl Iterator<Item = &VmEntry> {
    vms.iter().filter(|v| !TEMPLATES.iter().any(|t| t.vm == v.name))
}

/// 能不能勾「虛擬電腦執行」：有裝好的範本，**或** AwayVirtualPC 裡有現成的 VM
/// （使用者 2026-12-28：不想裝範本、已經有 VM 的人也要能接上）。
pub fn attachable(settings: &SettingsStore, vms: &[VmEntry]) -> bool {
    !ready_templates(settings, vms).is_empty() || has_own_vms(vms)
}

// ------------------------------------------------------------------ 給 agent 的啟動參數

/// 每個分頁一個 VM 名稱前綴，例如 `at-3f9a1c-`（AwayVirtualPC 的名稱只能有英數、`-`、`_`）。
pub fn new_prefix() -> String {
    // 不必是密碼學等級，只要同時開著的分頁不撞名：RandomState 每次都是新的亂數種子
    use std::hash::{BuildHasher, Hasher};
    let mut h = std::collections::hash_map::RandomState::new().build_hasher();
    h.write_u64(next_seq());
    format!("at-{:06x}-", h.finish() & 0xff_ffff)
}

/// agent 要遵守的指示（英文：給模型看的）。
///
/// 三種情況：`chosen`＝使用者勾的時候指定了一台現成的 VM（2026-12-28）→ 就用那一台；
/// 沒指定但有範本 → 從範本複製臨時 VM（2.1.16 原本的做法）；兩者都沒有 → 用現成的 VM，哪一台問使用者。
pub fn instructions(prefix: &str, ready: &[&Template], chosen: Option<&str>) -> String {
    instructions_for(prefix, ready, chosen, false)
}

/// 代理團隊（2026-12-29）：整組共用同一個前綴＝同一台 VM，所以多一段「VM 是大家的」。
pub fn team_instructions(prefix: &str, ready: &[&Template]) -> String {
    instructions_for(prefix, ready, None, true)
}

fn instructions_for(prefix: &str, ready: &[&Template], chosen: Option<&str>, team: bool) -> String {
    let mut s = body(prefix, ready, chosen);
    if team {
        s.push_str(&format!(
            "\nYou are one of several agents in a team, and the whole team shares the virtual machines \
             whose names start with `{prefix}`. Use the VM a teammate already made instead of making \
             another one, and never stop, delete or roll back a VM a teammate may be using: tell the \
             team through the mailbox first.\n"
        ));
    }
    s
}

fn body(prefix: &str, ready: &[&Template], chosen: Option<&str>) -> String {
    let mut s = String::new();
    s.push_str("# Run programs in AwayVirtualPC virtual machines\n\n");
    s.push_str(
        "The user turned on \"Run in AwayVirtualPC\" for this session, so that running and testing \
         programs does not disturb the desktop they are using. Whenever you need to run, install or \
         test a program (anything that opens windows, installs software, changes system settings or \
         runs for a long time), do it inside a virtual machine through the MCP server `awayvpc`, not \
         on this computer. Editing files and quick builds may stay on this computer.\n\n",
    );
    if chosen.is_some() || ready.is_empty() {
        // 用 AwayVirtualPC 裡現成的 VM（那是使用者的東西，不可以亂動）
        match chosen {
            Some(vm) => s.push_str(&format!(
                "The user picked the virtual machine `{vm}` for this session. It already exists in \
                 AwayVirtualPC and belongs to the user. Work only in `{vm}`.\n\n\
                 Steps:\n\n\
                 1. Call `vm_list` first. If `{vm}` is stopped, start it with `vm_start` without `show`.\n"
            )),
            None => s.push_str(
                "AwayTerminal has no template VM installed, so work in a virtual machine that already \
                 exists in AwayVirtualPC. Those VMs belong to the user.\n\n\
                 Steps:\n\n\
                 1. Call `vm_list` first. Use the VM the user named. If they named none and exactly one \
                 fits the task, use it; otherwise ask the user which one to use. If it is stopped, start \
                 it with `vm_start` without `show`.\n",
            ),
        }
        s.push_str(&format!(
            "\
             2. Do not create, clone, delete or reconfigure a VM, and do not restore a snapshot, unless \
             the user asks. If the user asks for a new VM, give it a name that starts with `{prefix}`, \
             for example `{prefix}1`: AwayTerminal uses this prefix to show, start and shut down the \
             VM of this tab.\n\
             3. `guest_push` the files (host paths must be inside the project folder), run them with \
             `guest_exec` or `guest_launch`, and look at the screen with `vm_screenshot`.\n\
             4. When you are done, **leave the VM running** with the result on its screen, so the user \
             can look at it. Do not call `vm_stop` unless the user asks.\n\n\
             Do not open a VM window (`vm_show`, or `show` = true) unless the user asks for it. At most \
             two VMs can run at the same time.\n"
        ));
        return s;
    }
    s.push_str("Templates prepared by AwayTerminal. Never start, change or delete a template:\n\n");
    for t in ready {
        s.push_str(&format!("- `{}`: {} (`guest_exec` runs {})\n", t.vm, t.label, t.shell));
    }
    s.push_str(&format!(
        "\nSteps:\n\n\
         1. Call `vm_list` first. If a VM whose name starts with `{prefix}` already exists, use it \
         (start it with `vm_start` if it is stopped) instead of making another one. Otherwise \
         `vm_clone` with `source` = a template, `temporary` = true and a `name` that starts with \
         `{prefix}`, for example `{prefix}1`. Always use this prefix: AwayTerminal uses it to show, \
         start and shut down the VM of this tab.\n\
         2. `vm_start` without `show`. Then `guest_push` the files (host paths must be inside the \
         project folder), run them with `guest_exec` or `guest_launch`, and look at the screen with \
         `vm_screenshot`.\n\
         3. When you are done, **leave the VM running** with the result on its screen, so the user \
         can look at it. Do not call `vm_stop` unless the user asks; AwayTerminal shuts the VM down \
         when the user wants.\n\n\
         Do not open a VM window (`vm_show`, or `show` = true) unless the user asks for it: the user \
         can open it from the tab's right-click menu. At most two VMs can run at the same time.\n"
    ));
    s
}

/// 給 agent 的指示檔（每個分頁一個，關分頁時刪掉）。
fn instructions_path(settings: &SettingsStore, prefix: &str) -> PathBuf {
    settings
        .dir()
        .join("vpc")
        .join(format!("agent-{}.md", prefix.trim_end_matches('-')))
}

/// 開 agent 時要加的參數，以及這個分頁的 VM 前綴。
pub struct AgentLaunch {
    pub extra_args: String,
    pub prefix: String,
    /// 使用者指定的現成 VM（`None`＝沒指定）。
    pub vm_name: Option<String>,
}

/// 可以接上 VM 的 CLI（要能掛 MCP）：Claude Code、Codex。
pub fn backend_supported(backend: crate::agent::adapters::Backend) -> bool {
    use crate::agent::adapters::Backend;
    matches!(backend, Backend::ClaudeCode | Backend::Codex)
}

/// 接上 VM 的共同前半段（單一分頁與代理團隊共用）：找到 AwayVirtualPC、列出 VM、確認接得上。
struct Probe {
    exe: PathBuf,
    ready: Vec<&'static Template>,
}

/// `chosen`＝使用者指定的現成 VM：要真的在 AwayVirtualPC 裡，而且不是 AwayTerminal 的範本
/// （範本不可以直接拿來跑，會弄髒之後每一台複製品）。
fn probe(settings: &SettingsStore, chosen: Option<&str>) -> Result<Probe, String> {
    let exe = find(settings).ok_or_else(|| t("vpc.notFound").to_string())?;
    let vms = list(&exe)?;
    let ready = ready_templates(settings, &vms);
    if let Some(c) = chosen {
        if !own_vms(&vms).any(|v| v.name == c) {
            return Err(tf("vpc.unknownTemplate", &[c]));
        }
    }
    // 沒有範本但有現成的 VM：照樣接上，指示改成「用現成的」（見 `instructions`）
    if ready.is_empty() && !has_own_vms(&vms) {
        return Err(t("vpc.noTemplate").to_string());
    }
    Ok(Probe { exe, ready })
}

/// 掛上 AwayVirtualPC 的 MCP 伺服器要加的參數（不含指示）。
fn mcp_args(
    settings: &SettingsStore,
    backend: crate::agent::adapters::Backend,
    exe: &Path,
) -> Result<String, String> {
    use crate::agent::adapters::Backend;
    // 路徑用正斜線：JSON、TOML 都不必跳脫，Windows 也認得
    let exe_s = exe.to_string_lossy().replace('\\', "/");
    match backend {
        Backend::ClaudeCode => {
            // 寫在 AwayTerminal 自己的資料夾，不動使用者專案裡的 `.mcp.json`
            let dir = settings.dir().join("vpc");
            std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
            let cfg = serde_json::json!({
                "mcpServers": { MCP_NAME: { "command": exe_s, "args": ["mcp"] } }
            });
            let json = dir.join("mcp.json");
            std::fs::write(&json, serde_json::to_vec_pretty(&cfg).unwrap_or_default())
                .map_err(|e| e.to_string())?;
            Ok(format!(" --mcp-config \"{}\"", json.to_string_lossy().replace('\\', "/")))
        }
        Backend::Codex => Ok(format!(
            " -c \"mcp_servers.{MCP_NAME}.command='{exe_s}'\" -c \"mcp_servers.{MCP_NAME}.args=['mcp']\" \
             -c mcp_servers.{MCP_NAME}.tool_timeout_sec=600"
        )),
        _ => Err(t("vpc.unsupportedTool").to_string()),
    }
}

/// 「在 AwayVirtualPC 執行」勾著的自訂連線：組 agent 的啟動參數。
///
/// 做不到（不是 Claude Code／Codex、找不到 AwayVirtualPC、沒有範本也沒有現成的 VM）就回 `Err(原因)`，
/// 呼叫端照常開 agent、不接 VM——分頁開不了比沒有 VM 更糟。
pub fn agent_launch(settings: &SettingsStore, conn: &CustomConn, chosen: Option<&str>) -> Result<AgentLaunch, String> {
    use crate::agent::adapters::Backend;
    let backend = crate::agent::adapters::backend_of(conn)
        .filter(|b| backend_supported(*b))
        .ok_or_else(|| t("vpc.unsupportedTool").to_string())?;
    let chosen = chosen.map(str::trim).filter(|c| !c.is_empty());
    let Probe { exe, ready } = probe(settings, chosen)?;
    let prefix = new_prefix();
    let mcp = mcp_args(settings, backend, &exe)?;
    let text = instructions(&prefix, &ready, chosen);
    let md = instructions_path(settings, &prefix);
    if let Some(dir) = md.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    std::fs::write(&md, &text).map_err(|e| e.to_string())?;
    let md_s = md.to_string_lossy().replace('\\', "/");
    let extra_args = match backend {
        Backend::ClaudeCode => format!("{mcp} --append-system-prompt-file \"{md_s}\""),
        // Codex 沒有檔案版的附加指示（`agent/adapters.rs`）：帶一句短指引叫它先讀檔
        _ => format!(
            "{mcp} -c \"developer_instructions='Run and test programs only inside AwayVirtualPC virtual \
             machines through the {MCP_NAME} MCP server. Before you run any program, read {md_s} and follow it.'\""
        ),
    };
    println!(
        "[AwayTerminal] AwayVirtualPC：{} 接上 MCP，前綴 {prefix}，範本 {}",
        conn.name,
        if let Some(c) = chosen {
            format!("（不用，使用者指定 {c}）")
        } else if ready.is_empty() {
            "（沒有，用現成的 VM）".to_string()
        } else {
            ready.iter().map(|t| t.vm).collect::<Vec<_>>().join("、")
        }
    );
    Ok(AgentLaunch { extra_args, prefix, vm_name: chosen.map(str::to_string) })
}

/// 代理團隊接上 VM（2026-12-29）：**整組共用一個前綴**（＝同一台 VM；一人一台太吃記憶體，
/// AwayVirtualPC 的 MCP 也限制同時執行的台數）。指示不另外給檔案，而是接在每一格的角色檔後面
/// （`roles::compose`）：Claude Code 的 `--append-system-prompt-file`、Codex 的
/// `developer_instructions` 在團隊裡都已經被角色用掉，各只能給一次。
#[derive(Debug, Clone, PartialEq)]
pub struct TeamVm {
    pub prefix: String,
    /// 接在角色檔後面的指示。
    pub text: String,
    exe: PathBuf,
}

impl TeamVm {
    /// 測試用（別的模組組不出私有欄位）。
    #[cfg(test)]
    pub fn for_test(prefix: &str) -> Self {
        TeamVm {
            prefix: prefix.to_string(),
            text: team_instructions(prefix, &[]),
            exe: PathBuf::from("AwayVirtualPC.exe"),
        }
    }

    /// 這一格的 CLI 要加的 MCP 參數（不能接 VM 的 CLI 回 `None`）。
    pub fn slot_args(&self, settings: &SettingsStore, backend: crate::agent::adapters::Backend) -> Option<String> {
        if !backend_supported(backend) {
            return None;
        }
        mcp_args(settings, backend, &self.exe)
            .map_err(|e| println!("[AwayTerminal] AwayVirtualPC：代理團隊掛不上 MCP：{e}"))
            .ok()
    }
}

/// 準備代理團隊的 VM 設定。做不到就回 `Err(原因)`，團隊照常開、不接 VM。
pub fn team_attach(settings: &SettingsStore) -> Result<TeamVm, String> {
    if !platform_supported() {
        return Err(t("vpc.notFound").to_string());
    }
    let Probe { exe, ready } = probe(settings, None)?;
    let prefix = new_prefix();
    let text = team_instructions(&prefix, &ready);
    Ok(TeamVm { prefix, text, exe })
}

/// 這台 VM 是不是這個分頁的：名稱以**這個分頁的**前綴開頭。前綴固定是 `at-` + 6 碼 + `-`，
/// 結尾的 `-` 讓一個分頁的前綴不可能是另一個分頁前綴的開頭——A 分頁的右鍵碰不到 B 分頁的 VM。
fn belongs_to(name: &str, prefix: &str) -> bool {
    !prefix.is_empty() && name.starts_with(prefix)
}

/// 這台 VM 是不是這個分頁在用的：前綴對得上，或就是使用者為這個分頁指定的那一台現成 VM。
fn used_by(name: &str, prefix: &str, chosen: Option<&str>) -> bool {
    belongs_to(name, prefix) || chosen == Some(name)
}

/// 這個分頁的 VM（`chosen`＝使用者指定的現成 VM，見 [`used_by`]）。
fn vms_of(exe: &Path, prefix: &str, chosen: Option<&str>) -> Result<Vec<VmEntry>, String> {
    Ok(list(exe)?.into_iter().filter(|v| used_by(&v.name, prefix, chosen)).collect())
}

/// 收掉一台分頁的 VM 要下的指令：開著的關機（臨時 VM 關機後自己刪除），沒開過機的臨時 VM 直接刪；
/// 不是臨時的（agent 沒照指示）只關機不刪。`None`＝不用動。
fn cleanup_args(vm: &VmEntry) -> Option<Vec<String>> {
    let a = |v: &[&str]| Some(v.iter().map(|s| s.to_string()).collect());
    if vm.state == "stopped" {
        vm.temporary.then(|| a(&["delete", &vm.name, "--yes"])).flatten()
    } else {
        a(&["stop", &vm.name, "--timeout", "30", "--force"])
    }
}

/// 關分頁：把這個分頁 agent 開的 VM 關掉（背景執行，不擋關分頁）。
///
/// 臨時 VM 關機後 AwayVirtualPC 會自己刪掉；還沒開過機的臨時 VM 直接刪。
/// 不是臨時的（agent 沒照指示）只關機、不刪——裡面可能有使用者要的東西。
pub fn cleanup_tab(settings: Arc<SettingsStore>, prefix: String) {
    std::thread::spawn(move || {
        // 這個分頁的指示檔用完了（每開一次 agent 一個檔，不刪會一直累積）
        let _ = std::fs::remove_file(instructions_path(&settings, &prefix));
        let Some(exe) = find(&settings) else { return };
        // 只收前綴對得上的（agent 開的）；使用者指定的現成 VM **不動**——那是使用者的，關分頁不該關它
        let vms = match vms_of(&exe, &prefix, None) {
            Ok(v) => v,
            Err(e) => {
                println!("[AwayTerminal] AwayVirtualPC：關分頁時列不出 VM：{e}");
                return;
            }
        };
        for vm in vms {
            let Some(args) = cleanup_args(&vm) else { continue };
            let args: Vec<&str> = args.iter().map(String::as_str).collect();
            let r = run_json(&exe, &args, Duration::from_secs(120), &|| false);
            println!("[AwayTerminal] AwayVirtualPC：關分頁，收掉 {}：{:?}", vm.name, r.map(|_| ()));
        }
    });
}

// ------------------------------------------------------------------ 安裝範本

/// 一台範本的安裝進度（設定頁的進度條）。
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    pub key: String,
    /// 安裝：`creating`／`installing`／`firstBoot`／`done`／`failed`／`cancelled`。
    /// 匯出：`exporting`／`exported`／`exportFailed`（範本還在，只是沒匯出成功）。
    /// 匯入與下載：`downloading`／`importing`，結束同安裝（`done`／`failed`／`cancelled`）。
    pub phase: String,
    /// 0–100。AwayVirtualPC 不回報安裝進度：安裝中這段是拿磁碟大小估的。
    pub percent: u8,
    pub elapsed_secs: u64,
    pub error: String,
}

struct Job {
    progress: Progress,
    cancel: bool,
}

fn jobs() -> &'static Mutex<HashMap<String, Job>> {
    static JOBS: std::sync::OnceLock<Mutex<HashMap<String, Job>>> = std::sync::OnceLock::new();
    JOBS.get_or_init(Default::default)
}

fn job_running(key: &str) -> bool {
    jobs()
        .lock()
        .map(|j| j.get(key).is_some_and(|j| !is_final(&j.progress.phase)))
        .unwrap_or(false)
}

fn is_final(phase: &str) -> bool {
    matches!(phase, "done" | "failed" | "cancelled" | "exported" | "exportFailed")
}

fn cancelled(key: &str) -> bool {
    jobs().lock().map(|j| j.get(key).is_some_and(|j| j.cancel)).unwrap_or(false)
}

/// 安裝中那段的百分比：磁碟從 0 長到預估大小，對應 5%～90%（再多也停在 90，等它自己關機）。
pub fn install_percent(disk_bytes: u64, expect_gb: u64) -> u8 {
    if expect_gb == 0 {
        return 50;
    }
    let ratio = disk_bytes as f64 / (expect_gb as f64 * 1024.0 * 1024.0 * 1024.0);
    (5.0 + ratio.min(1.0) * 85.0) as u8
}

/// 自己關機時，磁碟至少要長到預估大小的三分之一才算裝好（Windows 10 約 3.7 GB、Ubuntu 2 GB）。
pub fn installed_enough(disk_bytes: u64, expect_gb: u64) -> bool {
    disk_bytes >= expect_gb * 1024 * 1024 * 1024 / 3
}

/// 光碟的檔名看起來是**別的系統**（例如 Windows 10 那格選了 `Windows11_…iso`）。
/// 只看檔名、可能猜錯，所以前端只拿來多問一句，不擋。`None`＝看不出問題。
pub fn iso_mismatch(key: &str, iso: &str) -> Option<&'static str> {
    let name = Path::new(iso)
        .file_name()
        .map(|n| n.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    let compact: String = name.chars().filter(|c| c.is_ascii_alphanumeric()).collect();
    let says = |v: &str| compact.contains(&format!("win{v}")) || compact.contains(&format!("windows{v}"));
    let is_ubuntu = compact.contains("ubuntu");
    match key {
        "win10" if says("11") => Some("Windows 11"),
        "win10" if is_ubuntu => Some("Ubuntu"),
        "win11" if says("10") => Some("Windows 10"),
        "win11" if is_ubuntu => Some("Ubuntu"),
        "ubuntu" if says("10") => Some("Windows 10"),
        "ubuntu" if says("11") => Some("Windows 11"),
        _ => None,
    }
}

/// 選好的光碟像不像別的系統（前端安裝前問一次）。
#[tauri::command]
pub fn vpc_iso_check(key: String, iso: String) -> Option<String> {
    iso_mismatch(&key, &iso).map(str::to_string)
}

/// 離開 AwayTerminal 時使用者勾了「一併關掉」：每台交給**各自獨立的** AwayVirtualPC 行程關機，
/// 不等它們（AwayTerminal 結束後它們照樣跑完；臨時 VM 關機後自己刪除）。
#[tauri::command]
pub fn vpc_stop_detached(names: Vec<String>, settings: tauri::State<'_, Arc<SettingsStore>>) -> Result<(), String> {
    let exe = find(&settings).ok_or_else(|| t("vpc.notFound").to_string())?;
    for name in names {
        let mut cmd = Command::new(&exe);
        cmd.args(["stop", &name, "--timeout", "60", "--force"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        let r = cmd.spawn().map(|_| ());
        println!("[AwayTerminal] AwayVirtualPC：離開程式前關機 {name}：{r:?}");
    }
    Ok(())
}

/// VM 資料夾裡所有檔案的大小（磁碟檔就在裡面：建立時沒指定 `storage`）。
fn dir_bytes(dir: &Path) -> u64 {
    std::fs::read_dir(dir)
        .map(|rd| {
            rd.flatten()
                .filter_map(|e| e.metadata().ok())
                .filter(|m| m.is_file())
                .map(|m| m.len())
                .sum()
        })
        .unwrap_or(0)
}

fn vm_state(exe: &Path, name: &str) -> Result<String, String> {
    let v = run_json(exe, &["status", name], Duration::from_secs(30), &|| false)?;
    Ok(v.get("state").and_then(|s| s.as_str()).unwrap_or("unknown").to_lowercase())
}

/// 安裝一台範本的整個流程（背景執行緒）。每一步都更新 [`jobs`] 並送 `vpc-install` 事件。
/// AwayVirtualPC 放 VM 的資料夾（`config --json` 的 `config.vm_dir`）。
fn vm_dir(exe: &Path) -> Result<PathBuf, String> {
    let v = run_json(exe, &["config"], Duration::from_secs(30), &|| false)?;
    v.get("config")
        .and_then(|c| c.get("vm_dir"))
        .and_then(|d| d.as_str())
        .map(PathBuf::from)
        .ok_or_else(|| tf("vpc.badOutput", &[&v.to_string()]))
}

/// 安裝一台範本的整個流程（背景執行緒）。每一步都更新 [`jobs`] 並送 `vpc-install` 事件。
///
/// `resume`＝AwayTerminal 在安裝途中被關掉、這次開啟後接著監看（[`resume_installs`]）：
/// VM 已經建好、正在自己安裝，所以跳過建立與開機，直接等它裝完關機。
fn install_job(
    app: tauri::AppHandle,
    settings: Arc<SettingsStore>,
    exe: PathBuf,
    tpl: Template,
    iso: Option<String>,
    resume: bool,
) {
    let started = Instant::now();
    let key = tpl.key.to_string();
    let report = |phase: &str, percent: u8, error: &str| {
        let p = Progress {
            key: key.clone(),
            phase: phase.to_string(),
            percent,
            elapsed_secs: started.elapsed().as_secs(),
            error: error.to_string(),
        };
        if let Ok(mut j) = jobs().lock() {
            if let Some(job) = j.get_mut(&key) {
                job.progress = p.clone();
            }
        }
        let _ = app.emit("vpc-install", p);
    };
    let is_cancelled = || cancelled(&key);

    let result = (|| -> Result<(), String> {
        let dir = if resume {
            vm_dir(&exe)?.join(tpl.vm)
        } else {
            report("creating", 1, "");
            let mut args: Vec<&str> = vec!["create", tpl.vm, "--guest", tpl.guest];
            if let Some(iso) = &iso {
                args.extend(["--iso", iso.as_str(), "--auto-install"]);
            }
            let created = run_json(&exe, &args, Duration::from_secs(600), &is_cancelled)?;
            created
                .get("dir")
                .and_then(|d| d.as_str())
                .map(PathBuf::from)
                .unwrap_or_default()
        };
        if tpl.needs_iso {
            // 自動安裝：開機後裝完會自己關機。不開視窗（不打擾使用者）
            report("installing", 5, "");
            if !resume {
                run_json(&exe, &["start", tpl.vm, "--headless"], Duration::from_secs(600), &is_cancelled)?;
            }
            let deadline = Instant::now() + Duration::from_secs(4 * 3600);
            let mut last_check = Instant::now() - Duration::from_secs(60);
            loop {
                if is_cancelled() {
                    return Err(t("vpc.cancelled").to_string());
                }
                if Instant::now() > deadline {
                    return Err(tf("vpc.timeout", &["14400"]));
                }
                // 狀態每 10 秒問一次就好（每次都是一個行程）；進度條每 2 秒更新
                if last_check.elapsed() >= Duration::from_secs(10) {
                    last_check = Instant::now();
                    if vm_state(&exe, tpl.vm)? == "stopped" {
                        // 自己關機了。但**安裝程式一開始就停住**也會關機（例如 Windows 10 那格放了
                        // Windows 11 的光碟，QEMU 沒有 TPM，40 秒就停了）：磁碟幾乎沒長＝沒裝成功
                        let bytes = dir_bytes(&dir);
                        if !installed_enough(bytes, tpl.expect_gb) {
                            return Err(tf("vpc.stoppedEarly", &[&(bytes / 1024 / 1024).to_string()]));
                        }
                        break;
                    }
                }
                report("installing", install_percent(dir_bytes(&dir), tpl.expect_gb), "");
                std::thread::sleep(Duration::from_secs(2));
            }
            if tpl.guest == "linux" {
                // Ubuntu 的帳號在安裝後**第一次開機**才由 cloud-init 建立（要幾分鐘）。在範本裡
                // 先做掉，否則每一台複製出來的 VM 都要再等一次
                report("firstBoot", 92, "");
                run_json(&exe, &["start", tpl.vm, "--headless"], Duration::from_secs(600), &is_cancelled)?;
                run_json(
                    &exe,
                    &["exec", tpl.vm, "--timeout", "1500", "--", "cloud-init", "status", "--wait"],
                    Duration::from_secs(1600),
                    &is_cancelled,
                )?;
                report("firstBoot", 97, "");
                run_json(
                    &exe,
                    &["stop", tpl.vm, "--timeout", "180", "--force"],
                    Duration::from_secs(300),
                    &is_cancelled,
                )?;
            }
        }
        Ok(())
    })();

    // 不管結果如何，這台都不再是「安裝中」（下次開啟不必接著監看）
    settings.update(|s| s.vpc_installing.retain(|k| k != tpl.key));
    match result {
        Ok(()) => {
            settings.update(|s| {
                if !s.vpc_ready.iter().any(|k| k == tpl.key) {
                    s.vpc_ready.push(tpl.key.to_string());
                }
            });
            println!("[AwayTerminal] AwayVirtualPC：範本 {} 裝好了（{} 秒）", tpl.vm, started.elapsed().as_secs());
            report("done", 100, "");
        }
        Err(e) if is_cancelled() => {
            // 取消：關機並刪掉裝到一半的 VM
            let _ = run_json(&exe, &["stop", tpl.vm, "--timeout", "1", "--force"], Duration::from_secs(120), &|| false);
            let _ = run_json(&exe, &["delete", tpl.vm, "--yes"], Duration::from_secs(120), &|| false);
            println!("[AwayTerminal] AwayVirtualPC：取消安裝 {}（{e}）", tpl.vm);
            report("cancelled", 0, "");
        }
        Err(e) => {
            // 失敗：VM 留著（使用者可以在 AwayVirtualPC 裡看畫面查原因），設定頁會顯示「沒裝完，可移除」
            println!("[AwayTerminal] AwayVirtualPC：安裝 {} 失敗：{e}", tpl.vm);
            report("failed", 0, &e);
        }
    }
}

// ------------------------------------------------------------------ 匯出／匯入／下載（2026-12-29）
//
// 裝好的範本可以包成一個檔（`AwayVirtualPC export`），換電腦或重灌後匯入（`import`），不必再跑一次
// 安裝。Ubuntu 另外可以「下載現成的」：清單在 [`CATALOG_URL`]，下載完核對 SHA-256 再匯入。
// **Windows 不提供下載**（裝好的 Windows 映像不能散布）；匯出給自己用沒有問題。

/// 匯出檔的副檔名。
pub const PACK_EXT: &str = "avpc";

/// `export`／`import` 是 AwayVirtualPC 這一版才有的。
const MIN_PACK_VERSION: (u32, u32, u32) = (0, 1, 8);

/// 可下載的範本清單（放在 AwayTerminal 的 repo 裡，改清單不必發新版）。
const CATALOG_URL: &str = "https://raw.githubusercontent.com/awaysu/AwayTerminal/main/vm-templates.json";

fn version_text(v: (u32, u32, u32)) -> String {
    format!("{}.{}.{}", v.0, v.1, v.2)
}

/// `AwayVirtualPC 0.1.7` → `(0, 1, 7)`。
pub fn parse_version(text: &str) -> Option<(u32, u32, u32)> {
    let word = text.split_whitespace().find(|w| w.chars().next().is_some_and(|c| c.is_ascii_digit()))?;
    let mut it = word.split('.').map(|p| {
        p.chars().take_while(char::is_ascii_digit).collect::<String>().parse::<u32>().ok()
    });
    Some((it.next()??, it.next().flatten().unwrap_or(0), it.next().flatten().unwrap_or(0)))
}

/// 這個執行檔的版本。問一次就記住（路徑＋修改時間沒變就不再問）：設定頁和分頁右鍵都會用到。
fn exe_version(exe: &Path) -> Option<(u32, u32, u32)> {
    type Seen = (PathBuf, Option<std::time::SystemTime>, Option<(u32, u32, u32)>);
    static CACHE: Mutex<Option<Seen>> = Mutex::new(None);
    let mtime = std::fs::metadata(exe).and_then(|m| m.modified()).ok();
    if let Ok(c) = CACHE.lock() {
        if let Some((p, m, v)) = c.as_ref() {
            if p == exe && *m == mtime {
                return *v;
            }
        }
    }
    let mut cmd = Command::new(exe);
    cmd.arg("--version").stdin(Stdio::null()).stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let v = cmd.output().ok().and_then(|o| parse_version(&String::from_utf8_lossy(&o.stdout)));
    if let Ok(mut c) = CACHE.lock() {
        *c = Some((exe.to_path_buf(), mtime, v));
    }
    v
}

fn pack_supported(exe: &Path) -> Result<(), String> {
    match exe_version(exe) {
        Some(v) if v >= MIN_PACK_VERSION => Ok(()),
        _ => Err(tf("vpc.needNewer", &[&version_text(MIN_PACK_VERSION)])),
    }
}

/// 開一個背景工作（同一台範本同時只能有一個：安裝、匯出、匯入、下載都算）。
fn begin_job(key: &str, phase: &str) -> Result<(), String> {
    let mut j = jobs().lock().map_err(|e| e.to_string())?;
    if j.get(key).is_some_and(|j| !is_final(&j.progress.phase)) {
        return Err(t("vpc.busy").to_string());
    }
    j.insert(key.to_string(), new_job(key, phase));
    Ok(())
}

/// 背景工作回報進度用的（更新 [`jobs`] 並送 `vpc-install` 事件）。
struct Reporter {
    app: tauri::AppHandle,
    key: String,
    started: Instant,
}

impl Reporter {
    fn new(app: tauri::AppHandle, key: &str) -> Self {
        Reporter { app, key: key.to_string(), started: Instant::now() }
    }

    fn report(&self, phase: &str, percent: u8, error: &str) {
        let p = Progress {
            key: self.key.clone(),
            phase: phase.to_string(),
            percent,
            elapsed_secs: self.started.elapsed().as_secs(),
            error: error.to_string(),
        };
        if let Ok(mut j) = jobs().lock() {
            if let Some(job) = j.get_mut(&self.key) {
                job.progress = p.clone();
            }
        }
        let _ = self.app.emit("vpc-install", p);
    }
}

/// 做到 `done` 佔全部的幾成（`part` 可能超過 `whole`：估的）。對應 `from`～`to`。
pub fn scaled_percent(part: u64, whole: u64, from: u8, to: u8) -> u8 {
    if whole == 0 {
        return from;
    }
    let ratio = (part as f64 / whole as f64).min(1.0);
    from + (ratio * f64::from(to.saturating_sub(from))) as u8
}

/// 跑一個要很久的 AwayVirtualPC 指令，同時每 2 秒用 `tick` 回報一次進度；按了取消就砍掉它。
fn run_long(exe: &Path, args: &[&str], key: &str, tick: &dyn Fn()) -> Result<serde_json::Value, String> {
    let last = std::cell::Cell::new(Instant::now() - Duration::from_secs(60));
    run_json(exe, args, Duration::from_secs(6 * 3600), &|| {
        if last.get().elapsed() >= Duration::from_secs(2) {
            last.set(Instant::now());
            tick();
        }
        cancelled(key)
    })
}

/// 資料夾裡檔名以 `stem` 開頭的檔案（匯出中的暫存檔就在目的檔旁邊，名字以目的檔名開頭）。
fn files_starting_with(dir: &Path, stem: &str) -> Vec<(PathBuf, u64)> {
    std::fs::read_dir(dir)
        .map(|rd| {
            rd.flatten()
                .filter(|e| e.file_name().to_string_lossy().starts_with(stem))
                .filter_map(|e| e.metadata().ok().filter(|m| m.is_file()).map(|m| (e.path(), m.len())))
                .collect()
        })
        .unwrap_or_default()
}

async fn pick_save(app: &tauri::AppHandle, title: &str, name: &str) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    let (tx, rx) = std::sync::mpsc::channel();
    app.dialog()
        .file()
        .set_title(title)
        .set_file_name(name)
        .add_filter("AwayVirtualPC", &[PACK_EXT])
        .save_file(move |f| {
            let _ = tx.send(f);
        });
    let picked = tokio::task::spawn_blocking(move || rx.recv().ok().flatten())
        .await
        .map_err(|e| tf("err.filePickFailed", &[&e.to_string()]))?;
    Ok(picked.map(|p| p.to_string()))
}

fn portable_template(key: &str) -> Result<Template, String> {
    let tpl = *template(key).ok_or_else(|| tf("vpc.unknownTemplate", &[key]))?;
    if !tpl.portable {
        return Err(tf("vpc.notPortable", &[tpl.label]));
    }
    Ok(tpl)
}

/// 匯出一台裝好的範本（先選存檔位置；立刻回來，進度走 `vpc-install` 事件）。`None`＝使用者取消。
/// `file`＝不跳存檔視窗、直接用這個路徑（`--verify` 用）。
#[tauri::command]
pub async fn vpc_export(
    app: tauri::AppHandle,
    key: String,
    file: Option<String>,
    settings: tauri::State<'_, Arc<SettingsStore>>,
) -> Result<Option<String>, String> {
    let tpl = portable_template(&key)?;
    let exe = find(&settings).ok_or_else(|| t("vpc.notFound").to_string())?;
    pack_supported(&exe)?;
    if job_running(&key) {
        return Err(t("vpc.busy").to_string());
    }
    let file = match file.filter(|f| !f.trim().is_empty()) {
        Some(f) => f,
        None => match pick_save(&app, &t("vpc.pickExport"), &format!("{}.{PACK_EXT}", tpl.vm)).await? {
            Some(f) => f,
            None => return Ok(None),
        },
    };
    // 存檔視窗不一定會補副檔名
    let file = if Path::new(&file).extension().is_some() { file } else { format!("{file}.{PACK_EXT}") };
    begin_job(&key, "exporting")?;
    println!("[AwayTerminal] AwayVirtualPC：匯出 {} → {file}", tpl.vm);
    let out = file.clone();
    std::thread::spawn(move || export_job(app, exe, tpl, PathBuf::from(out)));
    Ok(Some(file))
}

fn export_job(app: tauri::AppHandle, exe: PathBuf, tpl: Template, file: PathBuf) {
    let r = Reporter::new(app, tpl.key);
    r.report("exporting", 1, "");
    let parent = file.parent().map(Path::to_path_buf).unwrap_or_default();
    let stem = file.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
    // 壓縮後大約是 VM 磁碟的一半（估的，只給進度條用）
    let expect = vm_dir(&exe).map(|d| dir_bytes(&d.join(tpl.vm)) / 2).unwrap_or(0);
    // 存檔視窗已經問過要不要覆蓋 → `--force`
    let file_s = file.to_string_lossy().to_string();
    let result = run_long(&exe, &["export", tpl.vm, &file_s, "--force"], tpl.key, &|| {
        let written: u64 = files_starting_with(&parent, &stem).iter().map(|(_, n)| n).sum();
        r.report("exporting", scaled_percent(written, expect, 2, 95), "");
    });
    match result {
        Ok(_) => {
            println!("[AwayTerminal] AwayVirtualPC：{} 匯出完成（{} 秒）", tpl.vm, r.started.elapsed().as_secs());
            r.report("exported", 100, &file_s);
        }
        Err(e) => {
            // 被取消時 AwayVirtualPC 來不及收：把它留在目的檔旁邊的暫存檔刪掉（目的檔本身不動——
            // 匯出成功才會換上去，還在的話是使用者原本的檔）
            if cancelled(tpl.key) {
                for (p, _) in files_starting_with(&parent, &stem) {
                    if p != file {
                        let _ = std::fs::remove_file(p);
                    }
                }
                // 目的路徑有非 ASCII 字時，qemu-img 的暫存檔改叫這個名字（AwayVirtualPC `pack.rs`）
                let _ = std::fs::remove_file(parent.join("awayvpc-export.disk.part"));
            }
            println!("[AwayTerminal] AwayVirtualPC：{} 匯出失敗：{e}", tpl.vm);
            r.report("exportFailed", 0, &e);
        }
    }
}

/// 匯入之後：確認匯進來的真的是這種系統（別把 Windows 10 的檔匯進 Ubuntu 那一格），再記成裝好。
fn finish_import(settings: &SettingsStore, exe: &Path, tpl: &Template) -> Result<(), String> {
    let v = run_json(exe, &["status", tpl.vm], Duration::from_secs(30), &|| false)?;
    let guest = v
        .get("config")
        .and_then(|c| c.get("guest"))
        .and_then(|g| g.as_str())
        .unwrap_or("");
    if guest != tpl.guest {
        let _ = run_json(exe, &["delete", tpl.vm, "--yes"], Duration::from_secs(120), &|| false);
        return Err(tf("vpc.wrongGuest", &[tpl.label]));
    }
    settings.update(|s| {
        if !s.vpc_ready.iter().any(|k| k == tpl.key) {
            s.vpc_ready.push(tpl.key.to_string());
        }
    });
    Ok(())
}

/// 把一個匯出檔匯入成這台範本（`from`～`to`＝這一段在進度條上的範圍）。
fn import_file(
    r: &Reporter,
    settings: &SettingsStore,
    exe: &Path,
    tpl: &Template,
    file: &Path,
    from: u8,
) -> Result<(), String> {
    r.report("importing", from, "");
    let dir = vm_dir(exe).map(|d| d.join(tpl.vm)).unwrap_or_default();
    // 解開後大約是檔案的兩倍（估的，只給進度條用）
    let expect = std::fs::metadata(file).map(|m| m.len() * 2).unwrap_or(0);
    let file_s = file.to_string_lossy().to_string();
    let result = run_long(exe, &["import", &file_s, "--name", tpl.vm], tpl.key, &|| {
        r.report("importing", scaled_percent(dir_bytes(&dir), expect, from, 97), "");
    });
    if let Err(e) = result {
        // 被取消＝行程被砍掉，來不及收：把匯到一半的 VM 刪掉
        if cancelled(tpl.key) {
            let _ = run_json(exe, &["delete", tpl.vm, "--yes"], Duration::from_secs(120), &|| false);
        }
        return Err(e);
    }
    finish_import(settings, exe, tpl)
}

/// 匯入／下載的收尾（同安裝：`done`／`cancelled`／`failed`）。
fn finish_job(r: &Reporter, tpl: &Template, what: &str, result: Result<(), String>) {
    match result {
        Ok(()) => {
            println!("[AwayTerminal] AwayVirtualPC：{} {what}完成（{} 秒）", tpl.vm, r.started.elapsed().as_secs());
            r.report("done", 100, "");
        }
        Err(e) if cancelled(tpl.key) => {
            println!("[AwayTerminal] AwayVirtualPC：取消{what} {}（{e}）", tpl.vm);
            r.report("cancelled", 0, "");
        }
        Err(e) => {
            println!("[AwayTerminal] AwayVirtualPC：{what} {} 失敗：{e}", tpl.vm);
            r.report("failed", 0, &e);
        }
    }
}

/// 這台範本現在可以匯入嗎：可攜、AwayVirtualPC 夠新、VM 還不存在。回執行檔路徑。
fn importable(settings: &SettingsStore, tpl: &Template) -> Result<PathBuf, String> {
    let exe = find(settings).ok_or_else(|| t("vpc.notFound").to_string())?;
    pack_supported(&exe)?;
    if list(&exe)?.iter().any(|v| v.name == tpl.vm) {
        return Err(tf("vpc.alreadyThere", &[tpl.label]));
    }
    Ok(exe)
}

/// 從匯出檔匯入一台範本（先選檔；立刻回來，進度走 `vpc-install` 事件）。`None`＝使用者取消。
/// `file`＝不跳選檔視窗、直接用這個檔（`--verify` 用）。
#[tauri::command]
pub async fn vpc_import(
    app: tauri::AppHandle,
    key: String,
    file: Option<String>,
    settings: tauri::State<'_, Arc<SettingsStore>>,
) -> Result<Option<String>, String> {
    let tpl = portable_template(&key)?;
    if job_running(&key) {
        return Err(t("vpc.busy").to_string());
    }
    let settings = Arc::clone(&settings);
    let exe = {
        let settings = Arc::clone(&settings);
        tokio::task::spawn_blocking(move || importable(&settings, &tpl))
            .await
            .map_err(|e| e.to_string())??
    };
    let file = match file.filter(|f| !f.trim().is_empty()) {
        Some(f) => f,
        None => match pick_file(&app, &t("vpc.pickImport"), ("AwayVirtualPC", &[PACK_EXT])).await? {
            Some(f) => f,
            None => return Ok(None),
        },
    };
    begin_job(&key, "importing")?;
    println!("[AwayTerminal] AwayVirtualPC：匯入 {} ← {file}", tpl.vm);
    let path = PathBuf::from(&file);
    std::thread::spawn(move || {
        let r = Reporter::new(app, tpl.key);
        let result = import_file(&r, &settings, &exe, &tpl, &path, 2);
        finish_job(&r, &tpl, "匯入", result);
    });
    Ok(Some(file))
}

/// [`CATALOG_URL`] 裡的一筆：某台範本現成的匯出檔。
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Download {
    pub key: String,
    pub url: String,
    pub sha256: String,
    pub bytes: u64,
    /// 裡面是什麼（例如 `Ubuntu 24.04 LTS`），顯示給使用者看。
    pub label: String,
}

/// 解析下載清單。**只收得下的**：認得的範本、[`Template::downloadable`]（Windows 永遠不是）、
/// `https://`、SHA-256 是 64 個十六進位字。其餘整筆丟掉——清單是網路上來的，不能照單全收。
pub fn parse_catalog(text: &str) -> Vec<Download> {
    let Ok(v) = serde_json::from_str::<serde_json::Value>(text) else {
        return Vec::new();
    };
    let Some(list) = v.get("templates").and_then(|t| t.as_array()) else {
        return Vec::new();
    };
    list.iter()
        .filter_map(|e| {
            let s = |k: &str| e.get(k).and_then(|x| x.as_str()).map(str::trim).unwrap_or("").to_string();
            let d = Download {
                key: s("key"),
                url: s("url"),
                sha256: s("sha256").to_ascii_lowercase(),
                bytes: e.get("bytes").and_then(|b| b.as_u64()).unwrap_or(0),
                label: s("label"),
            };
            let ok = template(&d.key).is_some_and(|t| t.downloadable && t.portable)
                && d.url.starts_with("https://")
                && d.sha256.len() == 64
                && d.sha256.chars().all(|c| c.is_ascii_hexdigit())
                && d.bytes > 0;
            ok.then_some(d)
        })
        .collect()
}

fn http_agent() -> ureq::Agent {
    // 檔案有好幾 GB：不設整體時限，只限連線與等回應的時間（卡住時使用者可以按取消）
    ureq::Agent::config_builder()
        .timeout_connect(Some(Duration::from_secs(30)))
        .timeout_recv_response(Some(Duration::from_secs(60)))
        .user_agent(concat!("AwayTerminal/", env!("CARGO_PKG_VERSION")))
        .build()
        .into()
}

/// 錯誤訊息裡不要有整串網址（同 `fontstore::describe`）。
fn describe_http(e: &ureq::Error) -> String {
    match e {
        ureq::Error::StatusCode(code) => format!("HTTP {code}"),
        other => other.to_string().split(':').next().unwrap_or("error").trim().to_string(),
    }
}

/// 抓下載清單（十分鐘內問過就用上次的；抓不到＝空的，設定頁就不顯示「下載」）。
fn catalog() -> Vec<Download> {
    static CACHE: Mutex<Option<(Instant, Vec<Download>)>> = Mutex::new(None);
    if let Ok(c) = CACHE.lock() {
        if let Some((at, list)) = c.as_ref() {
            if at.elapsed() < Duration::from_secs(600) {
                return list.clone();
            }
        }
    }
    let text = http_agent()
        .get(CATALOG_URL)
        .call()
        .map_err(|e| describe_http(&e))
        .and_then(|r| r.into_body().read_to_string().map_err(|e| e.to_string()));
    let list = match text {
        Ok(t) => parse_catalog(&t),
        Err(e) => {
            println!("[AwayTerminal] AwayVirtualPC：抓不到可下載的範本清單：{e}");
            return Vec::new(); // 不記住失敗：下次再試
        }
    };
    if let Ok(mut c) = CACHE.lock() {
        *c = Some((Instant::now(), list.clone()));
    }
    list
}

/// 設定頁：哪幾台範本有現成的可以下載。
#[tauri::command]
pub async fn vpc_catalog() -> Result<Vec<Download>, String> {
    if !platform_supported() {
        return Ok(Vec::new());
    }
    tokio::task::spawn_blocking(catalog).await.map_err(|e| e.to_string())
}

/// 下載的暫存檔放哪：AwayVirtualPC 放 VM 的那顆硬碟（檔案有好幾 GB，C 碟常常不夠），
/// 但**不放在 VM 資料夾裡面**（裡面的每個資料夾都會被當成一台 VM）。
fn download_dir(settings: &SettingsStore, exe: &Path) -> PathBuf {
    vm_dir(exe)
        .ok()
        .and_then(|d| d.parent().map(|p| p.join("awayterminal-download")))
        .unwrap_or_else(|| settings.dir().join("vpc").join("download"))
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// 下載到 `to`，邊下載邊算 SHA-256；對不上就刪掉。進度佔 2%～70%。
fn download_to(r: &Reporter, d: &Download, to: &Path, key: &str) -> Result<(), String> {
    use sha2::{Digest, Sha256};
    use std::io::{Read, Write};
    let resp = http_agent().get(&d.url).call().map_err(|e| describe_http(&e))?;
    let mut body = resp.into_body().into_reader();
    let mut out = std::fs::File::create(to).map_err(|e| e.to_string())?;
    let mut hash = Sha256::new();
    let mut buf = vec![0u8; 1024 * 1024];
    let mut got = 0u64;
    let mut last = Instant::now();
    loop {
        if cancelled(key) {
            return Err(t("vpc.cancelled").to_string());
        }
        let n = body.read(&mut buf).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        got += n as u64;
        // 清單說多大就多大：多出來的不收（不讓一個壞掉的網址把硬碟寫滿）
        if got > d.bytes {
            return Err(t("vpc.badDownload").to_string());
        }
        hash.update(&buf[..n]);
        out.write_all(&buf[..n]).map_err(|e| e.to_string())?;
        if last.elapsed() >= Duration::from_secs(1) {
            last = Instant::now();
            r.report("downloading", scaled_percent(got, d.bytes, 2, 70), "");
        }
    }
    out.flush().map_err(|e| e.to_string())?;
    if got != d.bytes || hex(&hash.finalize()) != d.sha256 {
        return Err(t("vpc.badDownload").to_string());
    }
    Ok(())
}

/// 下載現成的範本並匯入（立刻回來，進度走 `vpc-install` 事件）。
#[tauri::command]
pub async fn vpc_download(
    app: tauri::AppHandle,
    key: String,
    settings: tauri::State<'_, Arc<SettingsStore>>,
) -> Result<(), String> {
    let tpl = portable_template(&key)?;
    if !tpl.downloadable {
        return Err(tf("vpc.notPortable", &[tpl.label]));
    }
    if job_running(&key) {
        return Err(t("vpc.busy").to_string());
    }
    let settings = Arc::clone(&settings);
    let (exe, entry) = {
        let settings = Arc::clone(&settings);
        let key = key.clone();
        tokio::task::spawn_blocking(move || -> Result<_, String> {
            let exe = importable(&settings, &tpl)?;
            let entry = catalog()
                .into_iter()
                .find(|d| d.key == key)
                .ok_or_else(|| tf("vpc.noDownload", &[tpl.label]))?;
            Ok((exe, entry))
        })
        .await
        .map_err(|e| e.to_string())??
    };
    begin_job(&key, "downloading")?;
    println!("[AwayTerminal] AwayVirtualPC：下載 {}（{} MB）", tpl.vm, entry.bytes / 1024 / 1024);
    std::thread::spawn(move || {
        let r = Reporter::new(app, tpl.key);
        r.report("downloading", 1, "");
        let dir = download_dir(&settings, &exe);
        // 固定檔名（不是每次一個新檔名）：上次沒下載完的會被這次蓋掉，不會越積越多
        let file = dir.join(format!("{}.{PACK_EXT}", tpl.vm));
        let result = std::fs::create_dir_all(&dir)
            .map_err(|e| e.to_string())
            .and_then(|()| download_to(&r, &entry, &file, tpl.key))
            .and_then(|()| import_file(&r, &settings, &exe, &tpl, &file, 72));
        let _ = std::fs::remove_file(&file);
        let _ = std::fs::remove_dir(&dir); // 空了才刪得掉
        finish_job(&r, &tpl, "下載", result);
    });
    Ok(())
}

// ------------------------------------------------------------------ tauri 指令

/// 設定頁用：一台範本的狀態。
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TemplateView {
    pub key: &'static str,
    pub vm: &'static str,
    pub label: &'static str,
    pub needs_iso: bool,
    pub portable: bool,
    pub downloadable: bool,
    /// `none`（沒有）／`ready`（裝好了）／`incomplete`（VM 在，但沒裝完）／`installing`
    /// （安裝、匯出、匯入、下載中都算：看 `progress.phase`）
    pub state: &'static str,
    pub progress: Option<Progress>,
}

/// 設定頁「AwayVirtualPC」：找執行檔並列出四台範本的狀態。
#[tauri::command]
pub async fn vpc_status(settings: tauri::State<'_, Arc<SettingsStore>>) -> Result<serde_json::Value, String> {
    let settings = Arc::clone(&settings);
    let exe = find(&settings);
    let vms = match &exe {
        Some(exe) => {
            let exe = exe.clone();
            tokio::task::spawn_blocking(move || list(&exe))
                .await
                .map_err(|e| e.to_string())??
        }
        None => Vec::new(),
    };
    let exe_path = exe.clone();
    let ready = settings.get().vpc_ready;
    let attachable = attachable(&settings, &vms);
    let has_template = !ready_templates(&settings, &vms).is_empty();
    let own: Vec<serde_json::Value> = own_vms(&vms)
        .map(|v| serde_json::json!({ "name": v.name, "state": v.state }))
        .collect();
    let snapshot: HashMap<String, Progress> = jobs()
        .lock()
        .map(|j| j.iter().map(|(k, v)| (k.clone(), v.progress.clone())).collect())
        .unwrap_or_default();
    let templates: Vec<TemplateView> = TEMPLATES
        .iter()
        .map(|t| {
            let progress = snapshot.get(t.key).cloned();
            let exists = vms.iter().any(|v| v.name == t.vm);
            let state = if progress.as_ref().is_some_and(|p| !is_final(&p.phase)) {
                "installing"
            } else if exists && ready.iter().any(|k| k == t.key) {
                "ready"
            } else if exists {
                "incomplete"
            } else {
                "none"
            };
            TemplateView {
                key: t.key,
                vm: t.vm,
                label: t.label,
                needs_iso: t.needs_iso,
                portable: t.portable,
                downloadable: t.downloadable,
                state,
                progress,
            }
        })
        .collect();
    Ok(serde_json::json!({
        "supported": platform_supported(),
        "exe": exe.map(|p| p.to_string_lossy().to_string()),
        "downloadUrl": DOWNLOAD_URL,
        "templates": templates,
        // 分頁右鍵「虛擬電腦執行」能不能勾（有裝好的範本或現成的 VM）
        "attachable": attachable,
        // 勾的時候讓使用者選：從範本複製（`hasTemplate`），或指定一台現成的 VM（`ownVms`）
        "hasTemplate": has_template,
        "ownVms": own,
        // 匯出／匯入要 AwayVirtualPC 0.1.8 以上（`null`＝沒找到執行檔）
        "packSupported": exe_path.as_deref().map(|e| pack_supported(e).is_ok()),
        "packMinVersion": version_text(MIN_PACK_VERSION),
    }))
}

/// 開始安裝一台範本（立刻回來；進度走 `vpc-install` 事件）。
#[tauri::command]
pub fn vpc_install(
    app: tauri::AppHandle,
    key: String,
    iso: Option<String>,
    settings: tauri::State<'_, Arc<SettingsStore>>,
) -> Result<(), String> {
    let tpl = *template(&key).ok_or_else(|| tf("vpc.unknownTemplate", &[&key]))?;
    let exe = find(&settings).ok_or_else(|| t("vpc.notFound").to_string())?;
    let iso = iso.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    if tpl.needs_iso && iso.is_none() {
        return Err(t("vpc.needIso").to_string());
    }
    {
        let mut j = jobs().lock().map_err(|e| e.to_string())?;
        if j.get(&key).is_some_and(|j| !is_final(&j.progress.phase)) {
            return Err(t("vpc.busy").to_string());
        }
        j.insert(key.clone(), new_job(&key, "creating"));
    }
    // 重裝：先忘掉「裝好了」；記下「安裝中」，AwayTerminal 中途被關掉的話下次開啟接著監看
    settings.update(|s| {
        s.vpc_ready.retain(|k| k != &key);
        if !s.vpc_installing.contains(&key) {
            s.vpc_installing.push(key.clone());
        }
    });
    let settings = Arc::clone(&settings);
    println!("[AwayTerminal] AwayVirtualPC：開始安裝 {}（{:?}）", tpl.vm, iso);
    std::thread::spawn(move || install_job(app, settings, exe, tpl, iso, false));
    Ok(())
}

fn new_job(key: &str, phase: &str) -> Job {
    Job {
        progress: Progress {
            key: key.to_string(),
            phase: phase.to_string(),
            percent: 0,
            elapsed_secs: 0,
            error: String::new(),
        },
        cancel: false,
    }
}

/// 程式啟動時：上次安裝到一半就關掉 AwayTerminal 的範本，接著監看（VM 自己會繼續裝）。
///
/// VM 不見了（被刪掉）就忘掉它。已經裝完關機的，[`install_job`] 會立刻看到 `stopped`、記成裝好。
pub fn resume_installs(app: tauri::AppHandle, settings: Arc<SettingsStore>) {
    let pending = settings.get().vpc_installing;
    if pending.is_empty() || !platform_supported() {
        return;
    }
    std::thread::spawn(move || {
        let Some(exe) = find(&settings) else { return };
        let Ok(vms) = list(&exe) else { return };
        for key in pending {
            let Some(tpl) = template(&key).copied() else {
                settings.update(|s| s.vpc_installing.retain(|k| k != &key));
                continue;
            };
            if !vms.iter().any(|v| v.name == tpl.vm) {
                settings.update(|s| s.vpc_installing.retain(|k| k != &key));
                continue;
            }
            if let Ok(mut j) = jobs().lock() {
                if j.get(&key).is_some_and(|j| !is_final(&j.progress.phase)) {
                    continue;
                }
                j.insert(key.clone(), new_job(&key, "installing"));
            }
            println!("[AwayTerminal] AwayVirtualPC：接著監看上次沒裝完的 {}", tpl.vm);
            let (app, settings, exe) = (app.clone(), Arc::clone(&settings), exe.clone());
            std::thread::spawn(move || install_job(app, settings, exe, tpl, None, true));
        }
    });
}

/// 取消安裝（裝到一半的 VM 會被刪掉）。
#[tauri::command]
pub fn vpc_install_cancel(key: String) {
    if let Ok(mut j) = jobs().lock() {
        if let Some(job) = j.get_mut(&key) {
            job.cancel = true;
        }
    }
}

/// 移除一台範本（從它複製出來的 VM 還在時 AwayVirtualPC 會拒絕，錯誤原樣回給使用者）。
#[tauri::command]
pub async fn vpc_remove(key: String, settings: tauri::State<'_, Arc<SettingsStore>>) -> Result<(), String> {
    let tpl = *template(&key).ok_or_else(|| tf("vpc.unknownTemplate", &[&key]))?;
    if job_running(&key) {
        return Err(t("vpc.busy").to_string());
    }
    let exe = find(&settings).ok_or_else(|| t("vpc.notFound").to_string())?;
    tokio::task::spawn_blocking(move || {
        // 沒裝完的可能還開著
        if vm_state(&exe, tpl.vm).is_ok_and(|s| s != "stopped") {
            run_json(&exe, &["stop", tpl.vm, "--timeout", "1", "--force"], Duration::from_secs(120), &|| false)?;
        }
        run_json(&exe, &["delete", tpl.vm, "--yes"], Duration::from_secs(120), &|| false)
    })
    .await
    .map_err(|e| e.to_string())??;
    settings.update(|s| {
        s.vpc_ready.retain(|k| k != &key);
        s.vpc_installing.retain(|k| k != &key);
    });
    if let Ok(mut j) = jobs().lock() {
        j.remove(&key);
    }
    println!("[AwayTerminal] AwayVirtualPC：移除範本 {}", tpl.vm);
    Ok(())
}

async fn pick_file(app: &tauri::AppHandle, title: &str, filter: (&str, &[&str])) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    let (tx, rx) = std::sync::mpsc::channel();
    app.dialog()
        .file()
        .set_title(title)
        .add_filter(filter.0, filter.1)
        .pick_file(move |f| {
            let _ = tx.send(f);
        });
    let picked = tokio::task::spawn_blocking(move || rx.recv().ok().flatten())
        .await
        .map_err(|e| tf("err.filePickFailed", &[&e.to_string()]))?;
    Ok(picked.map(|p| p.to_string()))
}

/// 選安裝光碟。
#[tauri::command]
pub async fn vpc_pick_iso(app: tauri::AppHandle) -> Result<Option<String>, String> {
    pick_file(&app, &t("vpc.pickIso"), ("ISO", &["iso"])).await
}

/// 找不到時讓使用者自己指定 AwayVirtualPC 的執行檔；選了就記進設定。取消＝`None`。
#[tauri::command]
pub async fn vpc_pick_path(
    app: tauri::AppHandle,
    settings: tauri::State<'_, Arc<SettingsStore>>,
) -> Result<Option<String>, String> {
    let ext: &[&str] = if cfg!(windows) { &["exe"] } else { &["*"] };
    let Some(path) = pick_file(&app, &t("vpc.pickExe"), ("AwayVirtualPC", ext)).await? else {
        return Ok(None);
    };
    settings.update(|s| s.vpc_path = path.clone());
    println!("[AwayTerminal] AwayVirtualPC：使用者指定 {path}");
    Ok(Some(path))
}

/// Claude Code／Codex 停下來**問使用者**的畫面（允許工具、選項）。這時分頁也是「閒」，
/// 但 agent 還沒做完，不可以把 VM 關掉。
pub fn waiting_for_user(screen: &str) -> bool {
    let text = crate::logging::strip_for_log(screen);
    let tail: String = {
        let chars: Vec<char> = text.chars().collect();
        chars[chars.len().saturating_sub(1500)..].iter().collect()
    };
    let lower = tail.to_lowercase();
    [
        "do you want to",
        "would you like to",
        "allow command",
        "approve",
        "(y/n)",
        "[y/n]",
        "yes, and don",
        "press enter to continue",
    ]
    .iter()
    .any(|k| lower.contains(k))
}

/// 忙→閒之後要靜止多久才算「做完了」（agent 在兩個步驟之間偶爾會停一下）。
const IDLE_BEFORE_STOP: Duration = Duration::from_secs(20);

/// 分頁從忙轉閒（`status.rs`，而且這段忙碌是真的送出過工作）：勾了「執行完關機」的分頁，
/// 靜止 [`IDLE_BEFORE_STOP`] 後、畫面不是在問使用者，就把這個分頁開著的 VM 關掉。
pub fn on_tab_idle(app: &tauri::AppHandle, tabs: &crate::tabs::TabManager, id: u32) {
    use tauri::Manager;
    let Some((prefix, true)) = tabs.vm_of(id) else { return };
    let Some(tail) = tabs.output_tail(id) else { return };
    let Some(settings) = app.try_state::<Arc<SettingsStore>>() else { return };
    let settings = Arc::clone(&settings);
    let Some(tabs) = app.try_state::<Arc<crate::tabs::TabManager>>() else { return };
    let tabs = Arc::clone(&tabs);
    let app = app.clone();
    let mark = tail.position();
    std::thread::spawn(move || {
        std::thread::sleep(IDLE_BEFORE_STOP);
        // 這段時間又有輸出、又忙起來、使用者把勾取消、或是停在問使用者：不關
        if tail.position() != mark || tabs.is_busy(id) || tabs.vm_of(id) != Some((prefix.clone(), true)) {
            return;
        }
        if waiting_for_user(&tail.text()) {
            println!("[AwayTerminal] AwayVirtualPC：分頁 {id} 停在問使用者，先不關 VM");
            return;
        }
        // 代理團隊整組共用同一台 VM：隊友還在忙就不關（他可能正在用）
        if tabs.vm_prefix_peers(id, &prefix).iter().any(|peer| tabs.is_busy(*peer)) {
            println!("[AwayTerminal] AwayVirtualPC：分頁 {id} 做完了，但同組還有人在忙，先不關 VM");
            return;
        }
        let Some(exe) = find(&settings) else { return };
        let chosen = tabs.vm_name_of(id);
        let Ok(vms) = vms_of(&exe, &prefix, chosen.as_deref()) else { return };
        let names: Vec<String> = vms.into_iter().filter(|v| v.state != "stopped").map(|v| v.name).collect();
        if names.is_empty() {
            return;
        }
        let _ = app.emit("vpc-autostop", serde_json::json!({ "id": id, "names": names, "phase": "stopping" }));
        for n in &names {
            let r = run_json(&exe, &["stop", n, "--timeout", "60", "--force"], Duration::from_secs(180), &|| false);
            println!("[AwayTerminal] AwayVirtualPC：分頁 {id} 執行完關機 {n}：{:?}", r.map(|_| ()));
        }
        let _ = app.emit("vpc-autostop", serde_json::json!({ "id": id, "names": names, "phase": "stopped" }));
    });
}

/// 右鍵「執行完關機」：只影響這個分頁，立即生效（每個分頁各自決定，不記在連線設定）。
#[tauri::command]
pub fn vpc_set_stop_after(
    app: tauri::AppHandle,
    id: u32,
    on: bool,
    tabs_state: tauri::State<'_, Arc<crate::tabs::TabManager>>,
) -> Result<(), String> {
    tabs_state.set_vm_stop_after(id, on).ok_or_else(|| t("vpc.tabNoVm").to_string())?;
    println!("[AwayTerminal] AwayVirtualPC：分頁 {id} 執行完關機 → {on}");
    crate::tabs::emit_state(&app, &tabs_state);
    Ok(())
}

/// 右鍵「開機VM」的結果。
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StartResult {
    /// `running`（本來就開著）／`started`（開了這個分頁原有的 VM）／`cloned`（從範本複製一台新的）／
    /// `pick`（裝好的範本不只一台，請使用者選：看 `choices`）
    pub action: String,
    pub name: String,
    pub choices: Vec<(String, String)>,
}

/// 右鍵「開機VM」：這個分頁有 VM 就開它；沒有就從範本複製一台**臨時** VM（名稱用這個分頁的前綴，
/// agent 之後會沿用它）並開機。不開視窗，要看就按「顯示VM」。
#[tauri::command]
pub async fn vpc_start_tab(
    id: u32,
    template: Option<String>,
    settings: tauri::State<'_, Arc<SettingsStore>>,
    tabs_state: tauri::State<'_, Arc<crate::tabs::TabManager>>,
) -> Result<StartResult, String> {
    let prefix = tabs_state.vm_prefix_of(id).ok_or_else(|| t("vpc.tabNoVm").to_string())?;
    let chosen = tabs_state.vm_name_of(id);
    let exe = find(&settings).ok_or_else(|| t("vpc.notFound").to_string())?;
    let settings = Arc::clone(&settings);
    tokio::task::spawn_blocking(move || {
        let all = list(&exe)?;
        // 使用者指定了現成的 VM：就開那一台（不會走到下面的「從範本複製」）
        let mine: Vec<&VmEntry> = all.iter().filter(|v| used_by(&v.name, &prefix, chosen.as_deref())).collect();
        let result = |action: &str, name: &str| StartResult {
            action: action.to_string(),
            name: name.to_string(),
            choices: Vec::new(),
        };
        if let Some(v) = mine.iter().find(|v| v.state != "stopped") {
            return Ok(result("running", &v.name));
        }
        if let Some(v) = mine.first() {
            run_json(&exe, &["start", &v.name, "--headless"], Duration::from_secs(600), &|| false)?;
            println!("[AwayTerminal] AwayVirtualPC：分頁 {id} 開機 {}", v.name);
            return Ok(result("started", &v.name));
        }
        let ready = ready_templates(&settings, &all);
        let tpl = match (template.as_deref(), ready.as_slice()) {
            (Some(k), _) => ready.iter().find(|t| t.key == k).copied().ok_or_else(|| tf("vpc.unknownTemplate", &[k]))?,
            (None, [only]) => *only,
            (None, []) => return Err(t("vpc.noTemplate").to_string()),
            (None, many) => {
                return Ok(StartResult {
                    action: "pick".into(),
                    name: String::new(),
                    choices: many.iter().map(|t| (t.key.to_string(), t.label.to_string())).collect(),
                })
            }
        };
        let name = next_name(&prefix, &all);
        run_json(&exe, &["clone", tpl.vm, &name, "--temporary"], Duration::from_secs(600), &|| false)?;
        run_json(&exe, &["start", &name, "--headless"], Duration::from_secs(600), &|| false)?;
        println!("[AwayTerminal] AwayVirtualPC：分頁 {id} 從 {} 複製並開機 {name}", tpl.vm);
        Ok(result("cloned", &name))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 這個分頁下一台 VM 的名稱：`<前綴>1`、`<前綴>2`…第一個沒被用掉的。
fn next_name(prefix: &str, all: &[VmEntry]) -> String {
    (1..)
        .map(|n| format!("{prefix}{n}"))
        .find(|n| !all.iter().any(|v| &v.name == n))
        .unwrap_or_default()
}

/// 「設定 → 虛擬主機 → 執行中的虛擬主機」的一列。
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunningVm {
    pub name: String,
    pub state: String,
    pub temporary: bool,
    /// 哪個分頁的 agent 開的（分頁標題）；不是 AwayTerminal 分頁開的＝`None`。
    pub tab_title: Option<String>,
    /// 是 AwayTerminal 的範本（通常是正在安裝）。
    pub template: bool,
}

/// 列出 AwayVirtualPC 裡**沒有關機**的 VM（設定頁每 5 秒問一次）。
#[tauri::command]
pub async fn vpc_running(
    settings: tauri::State<'_, Arc<SettingsStore>>,
    tabs_state: tauri::State<'_, Arc<crate::tabs::TabManager>>,
) -> Result<Vec<RunningVm>, String> {
    let exe = find(&settings).ok_or_else(|| t("vpc.notFound").to_string())?;
    let owners = tabs_state.vm_prefixes();
    let vms = tokio::task::spawn_blocking(move || list(&exe))
        .await
        .map_err(|e| e.to_string())??;
    Ok(vms
        .into_iter()
        .filter(|v| v.state != "stopped")
        .map(|v| RunningVm {
            tab_title: owners
                .iter()
                .find(|(_, p, _, chosen)| used_by(&v.name, p, chosen.as_deref()))
                .map(|(_, _, title, _)| title.clone()),
            template: TEMPLATES.iter().any(|t| t.vm == v.name),
            name: v.name,
            state: v.state,
            temporary: v.temporary,
        })
        .collect())
}

/// 關掉一台 VM（先請客體關機，60 秒沒關就斷電）。臨時 VM 關機後 AwayVirtualPC 會自己刪掉。
#[tauri::command]
pub async fn vpc_stop(name: String, settings: tauri::State<'_, Arc<SettingsStore>>) -> Result<(), String> {
    let exe = find(&settings).ok_or_else(|| t("vpc.notFound").to_string())?;
    println!("[AwayTerminal] AwayVirtualPC：使用者要關機 {name}");
    tokio::task::spawn_blocking(move || {
        run_json(&exe, &["stop", &name, "--timeout", "60", "--force"], Duration::from_secs(180), &|| false).map(|_| ())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 打開 AwayVirtualPC 的視窗並選好這台 VM。關掉視窗不影響 VM。
#[tauri::command]
pub async fn vpc_show(name: String, settings: tauri::State<'_, Arc<SettingsStore>>) -> Result<(), String> {
    let exe = find(&settings).ok_or_else(|| t("vpc.notFound").to_string())?;
    tokio::task::spawn_blocking(move || {
        run_json(&exe, &["show", &name], Duration::from_secs(30), &|| false).map(|_| ())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 這個分頁 agent 開著的 VM 名稱（右鍵「關閉 VM」先問使用者要關哪幾台）。
#[tauri::command]
pub async fn vpc_tab_running(
    id: u32,
    settings: tauri::State<'_, Arc<SettingsStore>>,
    tabs_state: tauri::State<'_, Arc<crate::tabs::TabManager>>,
) -> Result<Vec<String>, String> {
    let prefix = tabs_state.vm_prefix_of(id).ok_or_else(|| t("vpc.tabNoVm").to_string())?;
    let chosen = tabs_state.vm_name_of(id);
    let exe = find(&settings).ok_or_else(|| t("vpc.notFound").to_string())?;
    tokio::task::spawn_blocking(move || {
        Ok(vms_of(&exe, &prefix, chosen.as_deref())?
            .into_iter()
            .filter(|v| v.state != "stopped")
            .map(|v| v.name)
            .collect())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 分頁右鍵「顯示 VM 畫面」：打開 AwayVirtualPC 的視窗並選好這個分頁正在用的 VM。
///
/// 視窗是 AwayVirtualPC 另外開的行程；使用者關掉它不影響 VM（VM 是自己的 QEMU 行程）。
#[tauri::command]
pub async fn vpc_show_tab(
    id: u32,
    settings: tauri::State<'_, Arc<SettingsStore>>,
    tabs_state: tauri::State<'_, Arc<crate::tabs::TabManager>>,
) -> Result<String, String> {
    let prefix = tabs_state.vm_prefix_of(id).ok_or_else(|| t("vpc.tabNoVm").to_string())?;
    let chosen = tabs_state.vm_name_of(id);
    let exe = find(&settings).ok_or_else(|| t("vpc.notFound").to_string())?;
    tokio::task::spawn_blocking(move || {
        let vms = vms_of(&exe, &prefix, chosen.as_deref())?;
        // 開著的優先；都沒開就說沒有
        let vm = vms
            .iter()
            .find(|v| v.state == "running")
            .or_else(|| vms.iter().find(|v| v.state != "stopped"))
            .ok_or_else(|| t("vpc.tabNoVm").to_string())?;
        run_json(&exe, &["show", &vm.name], Duration::from_secs(30), &|| false)?;
        Ok(vm.name.clone())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn list_parses_state_and_temporary() {
        let v = json!([
            { "name": "awayterm-win10", "state": "Stopped", "config": { "guest": "windows10" } },
            { "name": "at-abc123-1", "state": "Running", "config": { "temporary": true } },
            { "name": "bad", "error": "cannot read" }
        ]);
        let l = parse_list(&v);
        assert_eq!(l.len(), 3);
        assert_eq!(l[0].state, "stopped");
        assert!(!l[0].temporary);
        assert!(l[1].temporary);
        assert_eq!(l[2].state, "unknown");
    }

    #[test]
    fn reply_error_becomes_err() {
        assert!(parse_reply("{\"error\":\"no VM named x\"}").is_err());
        assert_eq!(parse_reply("noise\n{\"name\":\"x\"}\n").unwrap()["name"], "x");
        assert!(parse_reply("not json").is_err());
    }

    #[test]
    fn prefix_is_a_valid_vm_name_start() {
        for _ in 0..50 {
            let p = new_prefix();
            assert!(p.starts_with("at-") && p.ends_with('-') && p.len() == 10, "{p}");
            assert!(p.chars().all(|c| c.is_ascii_alphanumeric() || c == '-'));
        }
    }

    #[test]
    fn instructions_name_prefix_and_ready_templates_only() {
        let ready = [template("win10").unwrap()];
        let s = instructions("at-123456-", &ready, None);
        assert!(s.contains("`at-123456-1`"));
        assert!(s.contains("awayterm-win10"));
        assert!(!s.contains("awayterm-ubuntu"));
        assert!(s.contains("temporary"));
    }

    /// 沒有範本時（使用者 2026-12-28）：用現成的 VM，不提範本、不叫它複製。
    #[test]
    fn without_templates_the_agent_uses_existing_vms() {
        let s = instructions("at-123456-", &[], None);
        assert!(s.contains("already exists in AwayVirtualPC"), "{s}");
        assert!(s.contains("ask the user which one to use"));
        assert!(s.contains("Do not create, clone, delete"));
        assert!(s.contains("`at-123456-1`"));
        assert!(s.contains("leave the VM running"));
        assert!(!s.contains("awayterm-"));
        assert!(!s.contains("Templates prepared"));
    }

    /// 使用者指定了一台現成的 VM：就算有範本也只用那一台。
    #[test]
    fn a_chosen_vm_is_the_only_one_the_agent_works_in() {
        let s = instructions("at-123456-", &[template("win10").unwrap()], Some("at-5b9c71-dev"));
        assert!(s.contains("Work only in `at-5b9c71-dev`"), "{s}");
        assert!(s.contains("Do not create, clone, delete"));
        assert!(s.contains("leave the VM running"));
        assert!(!s.contains("awayterm-win10"));
        assert!(!s.contains("ask the user which one to use"));
    }

    /// 指定的現成 VM 算這個分頁的（顯示、開機、關機選得到它），別的分頁碰不到。
    #[test]
    fn a_chosen_vm_is_used_by_its_tab_only() {
        assert!(used_by("my-debian", "at-3f9a1c-", Some("my-debian")));
        assert!(used_by("at-3f9a1c-1", "at-3f9a1c-", Some("my-debian")));
        assert!(!used_by("my-debian", "at-81d20e-", None));
        assert!(!used_by("my-debian-2", "at-3f9a1c-", Some("my-debian")));
    }

    #[test]
    fn only_vms_that_are_not_templates_count_as_own() {
        let vm = |n: &str| VmEntry { name: n.into(), state: "stopped".into(), temporary: false };
        assert!(!has_own_vms(&[]));
        // 沒裝完的範本不算現成的 VM
        assert!(!has_own_vms(&[vm("awayterm-win10")]));
        assert!(has_own_vms(&[vm("awayterm-win10"), vm("at-5b9c71-dev")]));
        assert!(has_own_vms(&[vm("my-debian")]));
    }

    #[test]
    fn cleanup_stops_running_and_deletes_only_unstarted_temporary() {
        let vm = |state: &str, temporary| VmEntry { name: "at-1-1".into(), state: state.into(), temporary };
        assert_eq!(cleanup_args(&vm("running", true)).unwrap()[0], "stop");
        assert_eq!(cleanup_args(&vm("paused", false)).unwrap()[0], "stop");
        assert_eq!(cleanup_args(&vm("stopped", true)).unwrap()[0], "delete");
        assert!(cleanup_args(&vm("stopped", false)).is_none());
    }

    #[test]
    fn permission_prompts_are_not_done() {
        assert!(waiting_for_user("\x1b[1mDo you want to proceed?\x1b[0m\r\n❯ 1. Yes\r\n  2. No"));
        assert!(waiting_for_user("Allow command? (y/n)"));
        assert!(!waiting_for_user("● Done. The app runs in the VM; the screenshot shows the main window.\r\n> "));
    }

    #[test]
    fn next_name_skips_used_numbers() {
        let vm = |n: &str| VmEntry { name: n.into(), state: "running".into(), temporary: true };
        assert_eq!(next_name("at-1-", &[]), "at-1-1");
        assert_eq!(next_name("at-1-", &[vm("at-1-1"), vm("at-2-2")]), "at-1-2");
    }

    #[test]
    fn instructions_keep_the_vm_running() {
        let s = instructions("at-123456-", &[template("win10").unwrap()], None);
        assert!(s.contains("leave the VM running"));
        assert!(s.contains("Call `vm_list` first"));
    }

    #[test]
    fn a_tab_only_owns_its_own_vms() {
        let (a, b) = ("at-3f9a1c-", "at-81d20e-");
        assert!(belongs_to("at-3f9a1c-1", a));
        assert!(!belongs_to("at-3f9a1c-1", b));
        assert!(!belongs_to("at-81d20e-2", a));
        // 範本、使用者自己的 VM 都不屬於任何分頁
        assert!(!belongs_to("awayterm-win10", a));
        assert!(!belongs_to("win10", ""));
    }

    #[test]
    fn early_stop_is_not_an_installation() {
        assert!(!installed_enough(393_216, 11));
        assert!(!installed_enough(3 * 1024 * 1024 * 1024, 11));
        assert!(installed_enough(9 * 1024 * 1024 * 1024, 11));
        assert!(installed_enough(3 * 1024 * 1024 * 1024, 6));
    }

    #[test]
    fn iso_names_of_other_systems_are_flagged() {
        let w11 = r"D:\Tools\ISO\Windows11_Client_x64_zh-tw_26300_9457.iso";
        assert_eq!(iso_mismatch("win10", w11), Some("Windows 11"));
        assert_eq!(iso_mismatch("win11", w11), None);
        assert_eq!(iso_mismatch("win10", r"D:\x\WIN10_22H2_CHT.iso"), None);
        assert_eq!(iso_mismatch("win11", r"D:\x\WIN10_22H2_CHT.iso"), Some("Windows 10"));
        assert_eq!(iso_mismatch("ubuntu", "ubuntu-24.04-live-server-amd64.iso"), None);
        assert_eq!(iso_mismatch("win10", "ubuntu-24.04-desktop-amd64.iso"), Some("Ubuntu"));
        assert_eq!(iso_mismatch("android", "anything.iso"), None);
    }

    #[test]
    fn install_percent_is_bounded() {
        assert_eq!(install_percent(0, 10), 5);
        assert_eq!(install_percent(5 * 1024 * 1024 * 1024, 10), 47);
        assert_eq!(install_percent(50 * 1024 * 1024 * 1024, 10), 90);
        assert_eq!(install_percent(123, 0), 50);
    }

    /// 代理團隊：整組共用前綴，多一段「VM 是大家的」；單一分頁的指示沒有這一段。
    #[test]
    fn team_instructions_say_the_vm_is_shared() {
        let ready = [template("ubuntu").unwrap()];
        let team = team_instructions("at-123456-", &ready);
        assert!(team.contains("the whole team shares"), "{team}");
        assert!(team.contains("`at-123456-1`") && team.contains("awayterm-ubuntu"));
        assert!(!instructions("at-123456-", &ready, None).contains("the whole team shares"));
        // 沒有範本的團隊：用現成的 VM，同樣提醒是共用的
        let own = team_instructions("at-123456-", &[]);
        assert!(own.contains("already exists in AwayVirtualPC") && own.contains("the whole team shares"));
    }

    #[test]
    fn only_clis_that_take_mcp_can_use_a_vm() {
        use crate::agent::adapters::Backend;
        assert!(backend_supported(Backend::ClaudeCode) && backend_supported(Backend::Codex));
        for b in [Backend::OpenCode, Backend::Antigravity, Backend::Grok] {
            assert!(!backend_supported(b));
        }
    }

    #[test]
    fn versions_parse_and_compare() {
        assert_eq!(parse_version("AwayVirtualPC 0.1.7\n"), Some((0, 1, 7)));
        assert_eq!(parse_version("AwayVirtualPC 0.1.8"), Some((0, 1, 8)));
        assert_eq!(parse_version("1.2"), Some((1, 2, 0)));
        assert_eq!(parse_version("AwayVirtualPC 0.2.0-rc1"), Some((0, 2, 0)));
        assert_eq!(parse_version("no version here"), None);
        assert!(parse_version("x 0.1.7").unwrap() < MIN_PACK_VERSION);
        assert!(parse_version("x 0.1.10").unwrap() >= MIN_PACK_VERSION);
    }

    /// Windows 永遠不能「下載現成的」（裝好的 Windows 映像不能散布）；Hyper-V 與 Android 不能匯出。
    #[test]
    fn windows_is_never_downloadable() {
        for t in TEMPLATES {
            if t.guest.starts_with("windows") {
                assert!(!t.downloadable, "{}", t.key);
            }
            assert!(!t.downloadable || t.portable, "{}", t.key);
        }
        assert!(template("win10").unwrap().portable);
        assert!(!template("win11").unwrap().portable);
        assert!(!template("android").unwrap().portable);
        assert!(portable_template("win11").is_err() && portable_template("nope").is_err());
    }

    /// 下載清單是網路上來的：不認得的、Windows 的、不是 https 的、檢查碼不像樣的整筆丟掉。
    #[test]
    fn catalog_keeps_only_entries_it_can_trust() {
        let sha = "a".repeat(64);
        let text = serde_json::json!({ "version": 1, "templates": [
            { "key": "ubuntu", "url": "https://example.com/u.avpc", "sha256": sha.to_uppercase(), "bytes": 5, "label": "Ubuntu 24.04" },
            { "key": "win10", "url": "https://example.com/w.avpc", "sha256": sha, "bytes": 5 },
            { "key": "ubuntu", "url": "http://example.com/u.avpc", "sha256": sha, "bytes": 5 },
            { "key": "ubuntu", "url": "https://example.com/u.avpc", "sha256": "abc", "bytes": 5 },
            { "key": "ubuntu", "url": "https://example.com/u.avpc", "sha256": sha, "bytes": 0 },
            { "key": "debian", "url": "https://example.com/d.avpc", "sha256": sha, "bytes": 5 }
        ]})
        .to_string();
        let list = parse_catalog(&text);
        assert_eq!(list.len(), 1, "{list:?}");
        assert_eq!(list[0].key, "ubuntu");
        assert_eq!(list[0].sha256, sha);
        assert_eq!(list[0].label, "Ubuntu 24.04");
        assert!(parse_catalog("not json").is_empty());
        assert!(parse_catalog("{}").is_empty());
        // repo 裡那一份要讀得進來（空的也算）
        let shipped = include_str!("../../vm-templates.json");
        let v: serde_json::Value = serde_json::from_str(shipped).expect("vm-templates.json 不是 JSON");
        let n = v["templates"].as_array().expect("templates 要是陣列").len();
        assert_eq!(parse_catalog(shipped).len(), n, "清單裡有不會被接受的項目");
    }

    #[test]
    fn progress_scales_into_its_range() {
        assert_eq!(scaled_percent(0, 100, 2, 70), 2);
        assert_eq!(scaled_percent(50, 100, 2, 70), 36);
        assert_eq!(scaled_percent(500, 100, 2, 70), 70);
        assert_eq!(scaled_percent(5, 0, 72, 97), 72);
        assert_eq!(hex(&[0, 0xab, 0x0f]), "00ab0f");
    }

    #[test]
    fn export_jobs_end_without_losing_the_template() {
        for p in ["done", "failed", "cancelled", "exported", "exportFailed"] {
            assert!(is_final(p), "{p}");
        }
        for p in ["creating", "installing", "firstBoot", "exporting", "importing", "downloading"] {
            assert!(!is_final(p), "{p}");
        }
    }

    #[test]
    fn templates_have_unique_keys_and_valid_names() {
        for t in TEMPLATES {
            assert_eq!(TEMPLATES.iter().filter(|o| o.key == t.key).count(), 1);
            assert!(t.vm.chars().all(|c| c.is_ascii_alphanumeric() || c == '-'));
            assert_eq!(t.needs_iso, t.key != "android");
        }
    }
}
