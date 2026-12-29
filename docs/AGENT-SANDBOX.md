# 沙盒模式

規格來源：`CLAUDE.md`「新增功能（舊版沒有，使用者已定案）→ 沙盒模式」。
**舊版沒有這個功能**，所以這份文件是規格＋實作說明，不是搬移對照。

目的：**AI agent（Claude Code、Codex、Gemini CLI、OpenCode…）測試時不要影響使用者
正在用的這台電腦。**

---

## ⚠️ 先講清楚：前兩層是防呆，不是防壞

第 1、2 層擋的是「agent 照常做事但手滑」——它們**不是安全邊界**：

- agent 與使用者在**同一個 Windows 登入工作階段**，桌面、視窗、焦點、剪貼簿都碰得到。
- 指令護欄是比對 Bash 指令字串。agent 只要自己寫一支 `.ps1` 再執行、或用 Python、
  或換個寫法（`taskkill /F /IM` → `Get-CimInstance … | Invoke-CimMethod`），就繞過去了。
- worktree 只隔離**檔案**。agent 仍然可以寫到 repo 外的任何地方（那需要第 3 層）。

真正的隔離只有**第 3 層**（把 agent 放進 VM）。前兩層的價值是：讓「常見的意外」
（砍到使用者的程式、刪到別的資料夾、force push 蓋掉歷史）變成一個明確的拒絕訊息。

---

## 三層

| 層 | 擋什麼 | 擋不了什麼 | 狀態 |
|---|---|---|---|
| 1 工作區隔離 | agent 改到的檔案都在自己的 worktree 裡；編譯產物與暫存檔不污染主工作區 | 寫到 repo 以外的路徑 | ✅ 已實作 |
| 2 行程與指令護欄 | 分頁關掉就把 agent 開的整棵行程樹收乾淨；常見的危險 Bash 指令被拒絕 | 繞過 hook 的寫法、非 Bash 工具、GUI 操作 | ✅ 已實作 |
| 3 桌面隔離 | 桌面、視窗、焦點、其他行程：agent 執行與測試的程式跑在 VM 裡 | agent 本身仍在本機（改檔案、編譯在本機） | ✅ 2.1.16「在 AwayVirtualPC 執行」（僅 Windows、Claude Code／Codex） |

---

## 第 1 層：工作區隔離

### git worktree

工作目錄在 git repo 裡（子目錄也算，程式問 `git rev-parse --show-toplevel`）時：

```
git worktree add -b sandbox/<連線名>-<yyyymmdd-hhmm> <repo>/.ai/sandbox/<連線名>
```

- 從**目前 HEAD** 開分支，所以 agent 看到的是「最後一次 commit 的狀態」。
- 分頁的工作目錄就是那個 worktree。
- 同名沙盒已經存在（同一條連線重開）→ 直接用它，不會重複 `add`。
- `.ai/sandbox/` 會被加進 **`.git/info/exclude`**（不是 `.gitignore`）：那是本機、不進版本
  控制的忽略清單，所以**不會動到使用者會 commit 的檔案**。

工作目錄**不是** git repo 時：沒有 worktree，只做環境變數與第 2 層，分頁 tooltip 會寫
「沙盒（無 worktree，不是 git repo）」，分頁列的沙盒標記是灰色而不是綠色。

### 環境變數

| 變數 | 導到 | 條件 |
|---|---|---|
| `TEMP` / `TMP` | `<沙盒根>/.tmp` | 一律 |
| `CARGO_TARGET_DIR` | `<沙盒根>/.target` | 工作區有 `Cargo.toml` 才設 |
| `AWAYTERM_SANDBOX_ROOT` | 沙盒工作目錄 | 一律（護欄腳本要用） |

**絕對不動** `HOME`／`APPDATA`／`LOCALAPPDATA`／`USERPROFILE`（`CLAUDE.md` 明寫）：
Claude Code、Codex 的登入狀態存在那裡，改了 agent 會掉登入。

環境變數是**疊在現有環境之上**的覆寫，不是「只給這幾個」——否則子行程會失去 `PATH`、
`SystemRoot` 等一切東西（`conpty.rs` 的 `build_env_block`）。

---

## 第 2 層：行程與指令護欄

### Job Object（Windows）

子行程用 `CREATE_SUSPENDED` 建立 → `AssignProcessToJobObject` → `ResumeThread`。
Job 設了 `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`，所以**session 被關掉（分頁關閉／程式結束）
的那一刻，job 裡剩下的行程全部被系統終止**。agent 開的 `node`、`git`、`cargo`、
以及它們開的孫行程都在同一個 job 裡。

先 suspend 再掛 job 的原因：不然子行程有機會在「還沒被放進 job」之前就開出孫行程，
那個孫行程會漏掉。

> **為什麼這條特別重要**：這個開發團隊自己就跑在舊版 AwayTerminal 底下
> （`.ai/bus/0014`）。按名稱砍行程（`taskkill /IM AwayTerminal.exe`）會把團隊連同自己
> 一起砍掉。Job Object 是「只收我自己開的那一棵」的正確做法——它按 handle 收，不按名稱。

mac／Linux：`#[cfg]` 已分開，之後用 process group（`setsid` + 關閉時 `killpg`）。
目前非 Windows 平台**沒有**這一層。

#### ⚠️ 已知漏洞：Microsoft Store 的 app execution alias（2026-09-27 實測）

用 `%LOCALAPPDATA%\Microsoft\WindowsApps\` 底下那種**別名**啟動的行程
（很多機器上的 `pwsh` 就是；`winget`、`python` 也常是）**不會進我們的 job**：
真正的行程是由 **AppX 啟動服務**建立的，不是我們的子行程建立的，所以
`AssignProcessToJobObject` 的繼承規則管不到它 → 關 job 收不掉。

- 證據：`cargo run --example job_probe`（用 System32 的 `powershell.exe`）→ `PROBE PASS`，
  孫行程被收掉；`cargo run --example job_probe -- --pwsh`（Store 別名）→ 孫行程活著。
- 影響：agent 或巨集若是用別名啟動的解譯器跑東西，分頁關掉後那一棵可能留著。
- 怎麼避開：自訂連線的「路徑」欄**填真實的 exe**（例如
  `C:\Program Files\PowerShell\7\pwsh.exe`）而不是別名。`sandbox_probe` 找 `pwsh` 時
  已經優先回真實路徑。
- 這又是一個「前兩層是防呆不是防壞」的實例——不要把 Job Object 當成保證。

### 指令護欄（Claude Code hook）

啟動時在沙盒工作區產生兩個檔案（**只寫沙盒目錄，不碰使用者原本的設定**）：

```
<沙盒>/.claude/awayterm-sandbox-guard.mjs   ← 護欄本體
<沙盒>/.claude/settings.local.json          ← PreToolUse hook（matcher: Bash）
```

`settings.local.json` 已經存在時**合併 hooks 而不是蓋掉**（worktree 從 HEAD 開所以通常
沒有，但使用者可能 commit 過一份）；同一支腳本只會掛一次，重開分頁不會愈加愈多。

#### 為什麼用 Node 寫

1. hook 的輸入是 **stdin 上的一包 JSON**。`sh` 沒有 `jq` 解不動；PowerShell 7 在
   mac/Linux 不保證裝了。
2. **Claude Code 自己就需要 Node** → 「有 Claude Code 的地方一定有 node」。
3. 一支檔案三個平台通用，不必維護兩份會漂掉的實作。

腳本**任何情況都以 exit 0 結束**：護欄自己壞掉不應該讓 agent 整個動不了。

#### 拒絕清單

| 規則 | 例子 | 為什麼 |
|---|---|---|
| `taskkill /IM` | `taskkill /F /IM pwsh.exe` | 按名稱砍會連使用者的同名程式一起砍 |
| `Stop-Process -Name` / `-ProcessName` | `Stop-Process -Name node` | 同上 |
| `Get-Process … \| Stop-Process` | | 一次砍一整批 |
| `pkill` / `killall` | | 同上（mac/Linux） |
| `shutdown` / `logoff` / `Restart-Computer` / `reboot` | | 使用者正在用這台電腦 |
| 遞迴刪除指到沙盒外 | `rm -rf C:/Users/…`、`rm -rf ../../x` | 刪到別人的東西 |
| `git push --force` / `--force-with-lease` | | 覆寫遠端歷史（**推 `sandbox/…` 分支放行**） |
| `git worktree remove` / `prune` | | worktree 就是沙盒本身 |
| `git branch -D` / `--delete` | | 可能刪掉還沒合併的沙盒成果 |

**放行**的例子（護欄太嚴會讓 agent 什麼都做不了，所以這些一定要通）：
`taskkill /PID 1234`、`Stop-Process -Id 1234`、`kill 1234`、
`git push origin sandbox/x`、`git push origin main`、`git branch -a`、
`rm -rf ./target`、`rm -rf <沙盒>/…`、`cargo build`、`npm test`。

測試：`node scripts/test-sandbox-guard.mjs`（deny 清單每條至少一例 + 15 個必須放行的例子）。

已知限制：我們**不解析 shell 引號**，所以 `echo "taskkill /IM 很危險"` 也會被擋。
誤擋比漏擋安全，而且 agent 換個寫法就能繼續。

### 工具自己的沙盒參數

| 工具 | 追加的參數 |
|---|---|
| Codex | `--sandbox workspace-write` |
| Gemini CLI | `--sandbox` |
| Claude Code | （走 hook，不加參數） |
| 其他 | （只有第 1 層 + Job Object） |

⚠️ 這兩個參數名是照 `CLAUDE.md` 寫的，**還沒有在本機實際跑過那兩個工具驗證**
（這台機器沒裝）。要請使用者確認。

---

## 第 3 層：桌面隔離：在 AwayVirtualPC 執行（2.1.16）

使用者 2026-12-17 定案：**agent 照樣在本機寫程式，執行、安裝、測試程式交給 VM**。VM 由另外下載的
[AwayVirtualPC](https://github.com/awaysu/AwayVirtualPC) 管理，兩邊不合併編譯，只靠它的命令列與 MCP 溝通
（`src-tauri/src/vpc.rs`）。目前只有 Windows，只支援 Claude Code 與 Codex。

### 先裝範本 VM：設定 → 虛擬主機

- 四種：Windows 11、Windows 10、Ubuntu（選 ISO 自動安裝），Android（用電腦上的 Android SDK，不用 ISO）。
  VM 名稱固定是 `awayterm-win11`、`awayterm-win10`、`awayterm-ubuntu`、`awayterm-android`。
- 開始前會提醒要花多久（Windows 約 30–60 分鐘、Ubuntu 約 15–30 分鐘）；安裝在背景跑、不開 VM 視窗，
  關掉設定視窗也會繼續，裝好或失敗會跳提示。
- 進度條：AwayVirtualPC 不回報安裝進度，所以是拿**VM 磁碟長了多大**對照預估大小（Win11 14 GB、
  Win10 11 GB、Ubuntu 6 GB）估的，旁邊另外顯示經過時間。
- Ubuntu 的帳號在安裝後第一次開機才由 cloud-init 建立：AwayTerminal 會在範本裡先開一次機
  （`cloud-init status --wait`）再關機，複製出來的 VM 就不必再等。
- Windows 11 走 Hyper-V：帳號要在「Hyper-V Administrators」群組。
- 「裝好了」記在 `settings.json` 的 `vpcReady`；用的時候再和 AwayVirtualPC 的清單核對
  （在 AwayVirtualPC 裡被刪掉的不算）。安裝中的記在 `vpcInstalling`：安裝途中關掉 AwayTerminal，
  VM 會自己繼續裝，下次開啟接著監看。
- VM 自己關機時，磁碟要長到預估大小的三分之一以上才算裝好；否則是「安裝程式提前停止」
  （例如 Windows 10 那格放了 Windows 11 的光碟，QEMU 沒有 TPM，開機 40 秒就停）。選光碟時檔名看起來是
  別的系統也會先問一次。

### 不必安裝：匯出／匯入／下載（2026-12-29，要 AwayVirtualPC 0.1.8）

- **匯出**：裝好的 Windows 10、Ubuntu 範本可以包成一個 `.avpc` 檔（`AwayVirtualPC export <vm> <file> --force`：
  每顆磁碟攤平並壓縮，加上設定與 UEFI 變數）。**匯入**：換電腦或重灌後選那個檔
  （`import <file> --name awayterm-…`），匯完用 `status` 確認裡面真的是這種系統才記成裝好
  （別把 Windows 10 的檔匯進 Ubuntu 那一格），不對就刪掉。
- Windows 11（Hyper-V，虛擬 TPM 綁在這台電腦）與 Android（系統映像是 Android SDK 的）不能匯出：
  `vpc::Template::portable`。AwayVirtualPC 比 0.1.8 舊時按鈕灰掉，提示要哪一版（`vpc_status` 的 `packSupported`）。
- **下載現成的**：只有 `Template::downloadable` 的範本（目前只有 Ubuntu）。清單是 repo 根目錄的
  `vm-templates.json`（程式抓 GitHub `main` 上的那一份，改清單不必發新版；抓不到或沒有那一台就不顯示「下載…」）：
  ```json
  { "version": 1, "templates": [
    { "key": "ubuntu", "url": "https://…/awayterm-ubuntu.avpc", "sha256": "<64 個十六進位字>", "bytes": 1234567890, "label": "Ubuntu 24.04 LTS" }
  ] }
  ```
  下載到 AwayVirtualPC 放 VM 的那顆硬碟（`<vm_dir 的上一層>/awayterminal-download/`，不放在 VM 資料夾裡），
  大小與 SHA-256 都對才匯入，用完刪掉。清單是網路上來的：不認得的範本、不是 `https://`、檢查碼不像樣的整筆丟掉
  （`vpc::parse_catalog`）。
- ⚠️ **Windows 永遠不提供下載**（使用者 2026-12-29 選「自己匯出匯入＋Ubuntu／Android 可下載」）：裝好的 Windows
  映像不能散布，`downloadable` 對 Windows 一律是 `false`，有單元測試守著；清單裡就算寫了 `win10` 也會被丟掉。
  自己匯出自己匯入沒有問題。Android 不需要下載：它本來就不用安裝，系統映像由使用者的 Android SDK 提供。
- 製作要上架的 Ubuntu 檔：在「設定 → 虛擬主機」裝好 Ubuntu → 匯出 → 上傳到放得下的地方 → 把網址、
  `sha256sum`、位元組數填進 `vm-templates.json` 推上 `main`。注意：匯出檔裡有安裝時建立的帳號與密碼，
  下載的人拿到的都一樣（VM 只在本機 NAT 後面、給 agent 測試用，可以接受；不要拿來當對外的機器）。
- 進度與安裝共用 `vpc-install` 事件：`exporting → exported／exportFailed`（範本不受影響）、
  `downloading → importing → done／failed／cancelled`。匯出、匯入的百分比是拿檔案大小估的
  （匯出檔約磁碟的一半、解開約檔案的兩倍）。取消＝砍掉自己開的那個 AwayVirtualPC 行程，再把它留下的暫存檔
  （`<file>.part`、`<file>.disk.part`）或匯到一半的 VM 刪掉。

### 預設接上（2026-12-29）

- 使用者 2026-12-29：**虛擬電腦預設是開的**。新開的 Claude Code／Codex 分頁（`session_create` 的 `vm` 省略）
  照 `settings.vpcDefault`（預設 `true`）：接得上就接——有裝好的範本就叫 agent 複製臨時 VM；沒有範本但有現成的
  VM 就叫它用現成的（哪一台不確定時問使用者）。
- **接不上不提示**（只記在 log）：沒裝 AwayVirtualPC 的人不該每開一個分頁就看到一次提示。使用者自己在右鍵
  勾的才把原因印在分頁裡。
- 使用者對某個分頁取消了（`vm: false`）：記在分頁的 `vm_off`，重新啟動、切換沙盒、恢復分頁都照樣不接
  （`SavedTab.vmOff`）。
- 不想要預設：「設定 → 虛擬主機」取消「新開的 AI agent 分頁與代理團隊預設接上虛擬電腦」。

### 代理團隊（2026-12-29）

- 建立團隊的視窗多一個「虛擬電腦」（`TeamSetup.vm`；預設照 `vpcDefault`），同沙盒：建團隊時決定，之後不能改。
  聊天室沒有（只討論、不執行程式）。恢復分頁（`agentVm`）與我的最愛都記著。
- **整組共用一個前綴＝同一台 VM**（`vpc::TeamVm`）：一人一台太吃記憶體，AwayVirtualPC 的 MCP 也限制同時執行的台數。
  指示多一段「VM 是整組的，不要關掉或刪掉隊友可能在用的」。
- 指示**接在每一格的角色檔後面**（`roles::compose`），不另外給檔案：Claude Code 的
  `--append-system-prompt-file`、Codex 的 `developer_instructions` 在團隊裡已經給角色用了，各只能給一次。
  啟動參數只多掛 MCP 的那一段（`plan_slot`）。
- 只有 Claude Code、Codex 的格接得上（要能掛 MCP）；OpenCode、Antigravity、Grok 的格照常、角色檔裡也不會有這一段。
- 接上的格右鍵有「虛擬電腦 ▸」子選單，「虛擬電腦執行」只顯示勾勾、不能逐格切換。
- 關分頁：**同組還有別的格接著同一個前綴就不收**，最後一格關掉才收；「執行完關機」也要等同組沒有人在忙才關。

### 分頁右鍵「在 AwayVirtualPC 執行」

- 只在 Claude Code、Codex 的分頁出現；沒有裝好的範本、AwayVirtualPC 裡也沒有現成的 VM 時是灰的。
- 同沙盒：勾的是**連線設定**（`CustomConn.vm`），下次啟動分頁才生效，改完會問要不要現在重開。
- 勾了之後開 agent 時：
  - Claude Code：`--mcp-config <設定資料夾>/vpc/mcp.json --append-system-prompt-file <設定資料夾>/vpc/agent-<前綴>.md`
    （不動專案裡的 `.mcp.json`）
  - Codex：`-c mcp_servers.awayvpc.command=… -c mcp_servers.awayvpc.args=['mcp'] -c developer_instructions=…`
    （Codex 沒有檔案版的附加指示，帶一句短指引叫它先讀那個檔）
- 給 agent 的指示：程式要在 VM 裡跑；用 `vm_clone` 從範本複製**臨時** VM（關機後自己刪除），名稱一律用
  這個分頁的前綴（例如 `at-3f9a1c-1`）；沒有使用者要求不開 VM 視窗；測完 `vm_stop`。
- **用現成的 VM**（使用者 2026-12-28；不必為了接上先裝範本）：AwayVirtualPC 裡有不是範本的 VM 時，勾的時候多問一步
  要用哪一台——「從範本複製一台臨時的」（有裝好的範本才有這一項）或指定一台現成的。指定了就叫 agent 只在那一台裡做事；
  沒範本也沒指定，就叫它用現成的、不確定哪一台時問使用者。這兩種情況的指示都是：沒有使用者要求不可以建立、複製、刪除、
  改設定或還原快照，做完不關機。
  - 指定的那一台算這個分頁的 VM：狀態、顯示、開機、關機、執行完關機都認得它。
  - **關分頁不會關它也不會刪它**（那是使用者的 VM；關分頁只收前綴對得上、agent 自己開的）。
- 做不到（找不到 AwayVirtualPC、沒有範本也沒有現成的 VM…）就照常開 agent、不接 VM；使用者自己勾的才用提示講原因，
  只是套用預設的不提示。

### 執行中的虛擬主機、離開程式

- 「設定 → 虛擬主機」下半部列出 AwayVirtualPC 裡沒關機的 VM：哪個分頁的 agent 開的、是不是安裝中的範本、
  是不是臨時的；每台可以「顯示 VM 畫面」或「關機」（先正常關機，60 秒沒關就斷電）。設定開著時每 5 秒更新。
- **離開 AwayTerminal 不會關掉虛擬主機**（使用者 2026-12-17 指定）。還有在跑的，離開對話框會列出來提醒，
  可勾「離開時一併關掉這些虛擬主機」（預設不勾；交給獨立的 AwayVirtualPC 行程去關，不拖慢離開）。

### 看畫面、收尾

分頁右鍵「沙盒模式」下面是「虛擬電腦 ▸」子選單（使用者 2026-12-17 指定的排法與名稱）：

| 項目 | 做什麼 |
|---|---|
| 狀態：… | 只顯示：未接上／關機／開機（VM 名稱），開選單時問 AwayVirtualPC |
| 虛擬電腦執行 | **每個分頁各自勾**（使用者 2026-12-17）：新開的分頁照設定的預設（2026-12-29 起預設接上，見上面「預設接上」）；切換時問過就重新啟動這個分頁（放回原位）。不記在連線設定（`CustomConn.vm` 已不用）。沒有裝好的範本、也沒有現成的 VM 時灰掉；有現成的 VM 時先選要用哪一台 |
| 執行完關機 | 開關，預設關；只影響這個分頁，立即生效 |
| 顯示虛擬電腦 | 打開 AwayVirtualPC 的視窗並選好這個分頁的 VM。**關掉那個視窗不影響 VM** |
| 開機虛擬電腦 | 這個分頁有 VM（含指定的現成 VM）就開它；沒有就從範本複製一台臨時的（範本不只一台時先問），agent 之後沿用 |
| 關機虛擬電腦 | 先確認，再關這個分頁的 VM（60 秒沒關就斷電） |

「虛擬電腦執行」以外的項目要這次啟動時有接上 VM 才能按，沒接上時灰掉。

- 每個分頁只管自己的 VM：名稱前綴 `at-xxxxxx-`（`vpc::belongs_to`），A 分頁碰不到 B 分頁的。
- **agent 做完預設不關機**：指示檔叫 agent 做完把 VM 留著（結果留在畫面上），使用者按「顯示VM」看。
  指示也叫 agent 先 `vm_list`，沿用這個分頁已有的 VM。
- 勾了「執行完關機」：`status.rs` 的忙→閒（而且這段忙碌真的送出過工作，同 Telegram 完成推播的判斷）
  交給 `vpc::on_tab_idle`；再靜止 20 秒、畫面不是在問使用者（允許工具、y/n）才關這個分頁的 VM。
- 關分頁：背景把這個分頁前綴的 VM 關機（臨時 VM 關機後自己刪除）、沒開過機的臨時 VM 直接刪；
  指示檔一起刪。不是臨時的（agent 沒照指示）只關機不刪。
- AwayVirtualPC 的限制照舊：agent 只能刪自己複製出來的 VM、`guest_push` 只能用專案資料夾裡的檔案、
  同時最多 2 台 VM。

### 驗證

`AWAYVPC_HOME=<暫存資料夾> VITE_VERIFY_ONLY=vpc VITE_VERIFY_CLAUDE=<claude.exe> node scripts/dev-verify.mjs 1 600`
（AwayVirtualPC.exe 要在 PATH）：裝 Android 範本、開勾了 VM 的 Claude Code 分頁、打 `/mcp` 確認
`awayvpc` 連上、收尾時移除範本。不會動到使用者的 VM（`AWAYVPC_HOME`）。

匯出／匯入與預設接上（2026-12-29）是同一支的第 6 段，多給兩樣才會跑：`AWAYVPC_HOME` 裡事先建一台空的
`awayterm-ubuntu`（`AwayVirtualPC create awayterm-ubuntu --guest linux --disk size=1`，不必開機），再設
`VITE_VERIFY_PACK=<匯出檔要寫到哪裡>`。它會：匯出 → 移除 → 匯入（狀態變成裝好）→ 重複匯入被拒絕 →
同一個檔匯進 Windows 10 那格被擋下且不留 VM → 不帶 `vm` 開的分頁自動接上、帶 `vm: false` 的不接 →
下載清單拿得到。AwayVirtualPC 要 0.1.8 以上（PATH 上的那一份）。

### 其他做法（2.1.16 之前的評估，留作參考）

三個選項：

| 做法 | 怎麼做 | 代價 |
|---|---|---|
| **Windows Sandbox** | 開 Windows 功能「Windows 沙箱」，用 `.wsb` 設定檔把專案目錄唯讀／可寫掛進去，在裡面裝 Node + agent CLI | **每次開都是全新環境**：agent 的登入狀態不會保留（每次要重新登入），裝東西也要重來。適合一次性的危險測試，不適合日常 |
| **Hyper-V VM** | 建一台長期存在的 Windows VM，agent 只在裡面跑 | 保留登入與安裝；代價是記憶體（4~8GB）、要維護一台 VM、檔案要走共用資料夾或 git |
| **WSL2** | agent 跑在 Linux 子系統裡 | 最輕（共用檔案系統、啟動快）。但**不隔離 Windows 桌面**——WSL 裡的程式可以呼叫 `powershell.exe` 回到 Windows；而且 Windows 版的 agent CLI 與 Linux 版設定不通 |

結論（`CLAUDE.md`）：先寫成選項，**階段 4 再評估做成「在 VM 中開團隊」**。
真正要「agent 完全碰不到我的桌面」的時候，Hyper-V VM 是唯一夠格的答案。

---

## 工作流程：agent 只看得到已 commit 的內容

**這是使用者一定要知道的一件事。**

沙盒的 worktree 是從 **目前 HEAD** 開的，所以：

- agent **看不到**你還沒 commit 的修改（工作區的改動、staged 但沒 commit 的東西）。
- agent 的成果留在它自己的分支 `sandbox/<連線名>-<時間>` 上，**不會**自動出現在你的
  主工作目錄。

### 要讓 agent 看得到你的修改

先 commit（可以是 WIP commit，之後 `git commit --amend` 或 rebase 整理），再開沙盒分頁。
已經開著的分頁要吃到新的 HEAD 就得重開（右鍵「沙盒模式」關再開，或關掉分頁重開）。

### 把 agent 的成果拿回來

```bash
# 看 agent 做了什麼
git log --oneline main..sandbox/ClaudeCode-20260926-2200
git diff main...sandbox/ClaudeCode-20260926-2200

# 併回來（三種常見選擇）
git merge sandbox/ClaudeCode-20260926-2200              # 保留分支歷史
git cherry-pick <某幾個 commit>                          # 只要其中幾個
git checkout sandbox/... -- path/to/file                # 只要某幾個檔案
```

⚠️ agent **沒有 commit** 的改動只存在那個 worktree 目錄裡。清除沙盒（`git worktree remove
--force`）會**連那些未 commit 的改動一起刪掉**——所以「清除沙盒…」有確認對話框，
而且**分支一律保留**。

### 清沙盒

- 分頁右鍵 →「清除沙盒…」→ 確認後 `git worktree remove --force`，**分支保留**。
- 分頁關閉時**不會**自動清（裡面可能有未 commit 的成果）。
- 手動全清：`git worktree prune` 之後刪掉 `.ai/sandbox/`；分支用
  `git branch --list 'sandbox/*'` 列出來自己決定要不要刪。

---

## 關掉沙盒

- 分頁右鍵 →「沙盒模式」取消勾選。勾勾（在文字後面）顯示的是**連線設定**的值。
- `CLAUDE.md`：**改變在下次啟動該分頁時生效**。所以切換後程式會問「要現在重新啟動這個
  分頁嗎？」——按「重新啟動分頁」就關掉目前連線（走優雅結束鍵）再用新設定開一個。
- 也可以在「新分頁 ▾ → 自訂連線設定…」裡對每條連線改。
- WSL 與 ADB 這兩條自動偵測加入的連線**預設是關的**：它們是「使用者拿來操作機器」的
  工具，開沙盒只會讓人莫名其妙進到一個 worktree 裡。

## 沒有沙盒的連線類型

PowerShell 分頁、SSH 分頁都**沒有**沙盒選項（「自訂指令…」的臨時分頁 2.0.8 已拿掉）——
沙盒掛在「自訂連線」的設定上（`CLAUDE.md` 的定義）。SSH 更是沒有本機子行程可以隔離。
