// 代理團隊（Multi-Agent）：建團隊對話框與整組的啟動流程。
// 搬移舊版 `Dialogs/MultiAgentDialog.xaml(.cs)` 與 `MainWindow.MultiAgent.cs` 的開組那半段。
//
// ## 分工（為什麼不是 Rust 一個人做完）
// 每個 agent 的 PTY 輸出走各自的 tauri `Channel`，而 `Channel` 只能由前端建 → 所以：
//
//   1. `agent_team_create(setup)`：Rust 決定組號、開沙盒（**一個團隊一棵 worktree**）、
//      寫護欄、組每一格的角色檔（含執行期脈絡），回傳啟動計畫。
//   2. 這裡照計畫逐格 `createSession({ kind: 'agent', agent: { team, index } })`
//      ——連線、參數（`--append-system-prompt-file` 之類）、環境變數、Job Object 全都是
//      Rust 依計畫決定的，前端只負責「開一條 session」。
//   3. `agent_team_ready(key)`：Rust 綁組、送 `g` 協定排版、開始監看 `.ai/bus/`。
//
// 開起來之後就不需要前端了：投遞由 Rust 的 600ms tick 做（`agent/deliver.rs`）。

import { invoke } from '@tauri-apps/api/core';

import { T, fmt } from './strings.js';
import { onLangChange } from './i18n.js';
import { log } from './bridge.js';
import { fillCombo, syncCombo, wireCombo } from './combo.js';
import {
  askModel,
  askModelEnabled,
  isMissing,
  modelHint,
  modelItems,
  rememberModel,
  validModel,
} from './modeldlg.js';

const el = {};
/** `agent_setup_options()` 的結果。 */
let opts = null;
/** 各家 CLI 的模型清單（`cli_models()`；key＝backend）。開設定視窗前先問好。 */
let modelLists = {};
/**
 * 設定裡的「開啟時選模型」有沒有勾（每次開設定視窗時重讀）。沒勾＝每一格的模型欄位整個藏起來：
 * 新開的格用 CLI 自己的預設，既有的格沿用它原本的模型（不會因為欄位不見就被改掉、重開）。
 */
let askModels = false;
/** 既有團隊的目前狀態（`agent_team_state()`）；`null`＝正在建新團隊。 */
let existing = null;
/** 這次開的是 `team`（代理團隊）還是 `chat`（AI 聊天室）。 */
let kind = 'team';
let resolveOpen = null;

function $(id) {
  return document.getElementById(id);
}

function fillSelect(node, values, labelOf) {
  const keep = node.value;
  node.textContent = '';
  for (const v of values) {
    const o = document.createElement('option');
    o.value = String(v.value !== undefined ? v.value : v);
    o.textContent = labelOf ? labelOf(v) : String(v);
    node.appendChild(o);
  }
  if (keep && Array.from(node.options).some((o) => o.value === keep)) node.value = keep;
}

/** 投遞上限的顯示文字（0＝不限，同舊版 `ma.limitUnlimited`）。 */
function limitLabel(n) {
  return n === 0 ? T['ma.limitUnlimited'] : String(n);
}

/** 閒置檢查的顯示文字（0＝不檢查）。 */
function idleLabel(n) {
  return n === 0 ? T['ma.idleOff'] : fmt('ma.idleMinutes', n);
}

/** 四格的外框顏色（和 pane 外框、`g` 協定的顏色同一組）。 */
const SLOT_COLORS = ['#EF9A9A', '#90CAF9', '#A5D6A7', '#CE93D8'];

/** 建四格（2×2）。格 1 的「啟用」永遠勾著且不能改——使用者就是要跟它說話。 */
function buildSlots() {
  el.slots.textContent = '';
  el.slotUi = [];
  for (let i = 0; i < 4; i++) {
    const box = document.createElement('div');
    box.className = 'ma-slot';
    box.style.borderColor = SLOT_COLORS[i];

    const head = document.createElement('div');
    head.className = 'ma-slot-head';
    const id = document.createElement('span');
    id.className = 'ma-slot-id';
    id.style.color = SLOT_COLORS[i];
    id.textContent = `Agent-x${i + 1}`;
    const enableLabel = document.createElement('label');
    enableLabel.className = 'sd-check';
    enableLabel.style.margin = '0';
    const enable = document.createElement('input');
    enable.type = 'checkbox';
    const enableText = document.createElement('span');
    enableLabel.append(enable, enableText);
    head.append(id, enableLabel);

    const cliLabel = document.createElement('label');
    const backend = document.createElement('select');
    const roleLabel = document.createElement('label');
    const role = document.createElement('select');
    // 模型（2.0.2）：可編輯下拉——清單是那一家 CLI 回報的，也可以自己打（見 combo.js）
    const modelLabel = document.createElement('label');
    const modelBox = document.createElement('span');
    modelBox.className = 'combo';
    const modelList = document.createElement('select');
    modelList.tabIndex = -1;
    modelList.setAttribute('aria-hidden', 'true');
    const model = document.createElement('input');
    model.type = 'text';
    model.autocomplete = 'off';
    model.spellcheck = false;
    modelBox.append(modelList, model);
    // 狀態列（執行中／已結束／未啟用 ＋ 套用後會怎樣 ＋ 重新啟動）：**只有既有的組才顯示**，
    // 新開的組不留空白（同舊版 `foot.Visibility = _group == null ? Collapsed : Visible`）
    const foot = document.createElement('div');
    foot.className = 'ma-slot-foot';
    const status = document.createElement('span');
    status.className = 'ma-slot-status';
    const restart = document.createElement('button');
    restart.type = 'button';
    restart.className = 'ma-slot-restart';
    foot.append(status, restart);
    box.append(head, cliLabel, backend, roleLabel, role, modelLabel, modelBox, foot);
    el.slots.appendChild(box);

    const ui = {
      box,
      id,
      enable,
      enableText,
      cliLabel,
      backend,
      roleLabel,
      role,
      modelLabel,
      modelBox,
      model,
      modelList,
      foot,
      status,
      restart,
      // 既有團隊：這一格目前的狀態與原本的選擇（判斷「改了沒有」用）
      state: 'notRunning',
      origBackend: '',
      origRole: '',
      origModel: '',
      wantRestart: false,
    };
    el.slotUi.push(ui);
    enable.addEventListener('change', () => refreshSlot(i));
    backend.addEventListener('change', () => {
      // 換了一家 CLI：模型清單整個不一樣 → 換成那一家的清單，預選它上次用的
      // （沒勾「開啟時選模型」＝欄位藏著，別家的模型名稱也不能留著 → 清成預設）
      fillSlotModels(i, defaultModelOf(backend.value));
      refreshSlot(i);
    });
    role.addEventListener('change', () => refreshSlot(i));
    wireCombo(model, modelList, () => {
      el.noBackend.hidden = true;
      refreshSlot(i);
    });
    restart.addEventListener('click', () => {
      ui.wantRestart = !ui.wantRestart;
      refreshSlot(i);
    });
  }
}

/**
 * 這一格按「套用」後會怎樣（舊版 `MultiAgentDialog.ActionOf`）。
 * 回 `''`（不動）／`start`／`restart`／`close`。新開的組只有 `start`／`''`。
 */
function actionOf(i) {
  const ui = el.slotUi[i];
  const on = ui.enable.checked || i === 0;
  if (!existing) return on ? 'start' : '';
  if (ui.state === 'notRunning') return on ? 'start' : '';
  if (!on) return 'close';
  // 模型和 CLI／角色一樣是啟動時才生效的 → 改了也要重開那一格
  const changed =
    ui.backend.value.toLowerCase() !== (ui.origBackend || '').toLowerCase() ||
    ui.role.value.toLowerCase() !== (ui.origRole || '').toLowerCase() ||
    ui.model.value.trim() !== (ui.origModel || '');
  return changed || ui.wantRestart ? 'restart' : '';
}

/** 這家 CLI 上次選的模型（新開的格預選它）。 */
function lastModelOf(backendKey) {
  const b = opts && opts.backends.find((x) => x.key === backendKey);
  return (b && b.lastModel) || '';
}

/** 新開的格預設用哪個模型：有勾「開啟時選模型」＝這家上次選的；沒勾＝CLI 自己的預設。 */
function defaultModelOf(backendKey) {
  return askModels ? lastModelOf(backendKey) : '';
}

/** 把第 i 格的模型下拉換成它目前那家 CLI 的清單，並填上 `value`。 */
function fillSlotModels(i, value) {
  const ui = el.slotUi[i];
  ui.modelLabel.hidden = !askModels;
  ui.modelBox.hidden = !askModels;
  const list = modelLists[ui.backend.value] || null;
  fillCombo(ui.modelList, modelItems(list));
  ui.model.value = value || '';
  syncCombo(ui.model, ui.modelList);
  ui.model.placeholder = T['model.default'];
  // 清單哪裡來的（CLI 回報／內建別名／讀不到）放在 tooltip，格子裡沒有地方多放一行
  ui.model.title = modelHint(list);
}

function refreshSlot(i) {
  const ui = el.slotUi[i];
  // 格 1（下方全寬那一格）一定啟用（舊版 `ui.Enable.IsEnabled = index != 1`）
  if (i === 0) {
    ui.enable.checked = true;
    ui.enable.disabled = true;
  }
  const on = ui.enable.checked;
  ui.backend.disabled = !on;
  // 聊天室第 1 位的角色固定主持人 → 永遠停用
  ui.role.disabled = !on || (kind === 'chat' && i === 0);
  ui.model.disabled = !on;
  ui.modelList.disabled = !on;
  ui.box.classList.toggle('off', !on);

  ui.foot.hidden = !existing;
  if (!existing) return;
  // 「重新啟動」只對已經啟動過的格有意義
  ui.restart.hidden = !(on && ui.state !== 'notRunning');
  ui.restart.textContent = T[ui.wantRestart ? 'ma.dlgRestartOn' : 'ma.dlgRestart'];
  const status =
    ui.state === 'running'
      ? T['ma.dlgRunning']
      : ui.state === 'exited'
        ? T['ma.dlgExited']
        : T[on ? 'ma.dlgNotStarted' : 'ma.dlgNotRunning'];
  const will = { start: 'ma.dlgWillStart', restart: 'ma.dlgWillRestart', close: 'ma.dlgWillClose' }[
    actionOf(i)
  ];
  ui.status.textContent = will ? status + T[will] : status;
}

/** 把介面文字重設一次（切語言時會被叫；註冊在 `i18n.js`）。 */
function applyTexts() {
  const chat = kind === 'chat';
  $('madlg-title').textContent = T[chat ? 'chat.title' : 'ma.title'];
  // 聊天室：第一列放「討論回合」，第二列（閒置檢查）整列隱藏——照舊版
  $('ma-l-limit').textContent = T[chat ? 'chat.dlgRounds' : 'ma.dlgLimit'];
  $('ma-limit-hint').textContent = T[chat ? 'chat.dlgRoundsHint' : 'ma.dlgLimitHint'];
  $('ma-l-idle').textContent = T['ma.dlgIdleCheck'];
  $('ma-idle-hint').textContent = T['ma.dlgIdleHint'];
  $('ma-l-sandbox').textContent = T['ma.dlgSandbox'];
  $('ma-l-vm').textContent = T['ma.dlgVm'];
  el.hint.textContent = T[chat ? 'chat.dlgHint' : 'ma.dlgHint'];
  el.restoreRoles.textContent = T['ma.dlgRestoreRoles'];
  el.openRoles.textContent = T['ma.dlgOpenRoles'];
  // 既有團隊是「套用」：切語言時也要維持
  el.ok.textContent = T[existing ? 'ma.dlgApply' : 'ma.dlgOpen'];
  el.cancel.textContent = T['dlg.cancel'];
  if (!el.slotUi) return;
  for (let i = 0; i < el.slotUi.length; i++) {
    el.slotUi[i].enableText.textContent = T['ma.dlgEnable'];
    el.slotUi[i].cliLabel.textContent = T[chat ? 'chat.dlgAiType' : 'ma.dlgAgentType'];
    el.slotUi[i].roleLabel.textContent = T[chat ? 'chat.dlgRole' : 'ma.dlgAgentRole'];
    el.slotUi[i].modelLabel.textContent = T['model.label'];
    el.slotUi[i].model.placeholder = T['model.default'];
  }
  if (opts) {
    if (chat) {
      fillSelect(el.limit, opts.roundChoices, (n) => fmt('chat.rounds', n));
    } else {
      fillSelect(el.limit, opts.limitChoices, limitLabel);
    }
    fillSelect(el.idle, opts.idleChoices, idleLabel);
    fillRoles();
  }
}

function fillRoles() {
  for (const ui of el.slotUi) {
    fillSelect(
      ui.role,
      [{ value: '', title: T['ma.dlgRoleNone'] }].concat(
        opts.roles.map((r) => ({ value: r.key, title: r.title })),
      ),
      (r) => r.title,
    );
  }
}

export function initAgentDialog() {
  el.root = $('madlg');
  el.form = $('madlg-box');
  el.dir = $('ma-dir');
  el.limit = $('ma-limit');
  el.idle = $('ma-idle');
  // 閒置檢查那一列有兩個元素（label ＋ 欄位），聊天室要整列隱藏
  el.idleRow = Array.from(document.querySelectorAll('#ma-opts [data-row="idle"]'));
  el.sandbox = $('ma-sandbox');
  el.vm = $('ma-vm');
  el.vmRow = $('ma-vm-row');
  el.slots = $('ma-slots');
  el.noBackend = $('ma-nobackend');
  el.hint = $('ma-hint');
  el.restoreRoles = $('ma-restore-roles');
  el.openRoles = $('ma-open-roles');
  el.ok = $('ma-ok');
  el.cancel = $('ma-cancel');
  buildSlots();
  onLangChange(applyTexts);

  const close = (value) => {
    el.root.hidden = true;
    const r = resolveOpen;
    resolveOpen = null;
    if (r) r(value);
  };
  el.form.addEventListener('submit', (e) => {
    e.preventDefault();
    const setup = read();
    if (!setup) return;
    close(setup);
  });
  el.cancel.addEventListener('click', () => close(null));
  document.addEventListener('keydown', (e) => {
    // 頁內 #modal（確認框之類）開著時 Esc 是給它的，不能連底下這個對話框一起關（B3）
    if (!document.getElementById('modal').hidden) return;
    if (!el.root.hidden && e.key === 'Escape') close(null);
  });

  el.restoreRoles.addEventListener('click', async () => {
    const { askYesNo } = await import('./tabbar.js');
    if (!(await askYesNo(T[kind === 'chat' ? 'chat.title' : 'ma.title'], T['ma.dlgRestoreRolesAsk'])))
      return;
    try {
      // 要帶 kind：不帶的話 Rust 端預設是代理團隊，聊天室按了會去還原團隊的角色庫（B5）
      opts.roles = await invoke('agent_roles_restore', { kind });
      fillRoles();
    } catch (err) {
      log(`[agentdlg] 還原角色檔失敗：${err}`);
    }
  });
  el.openRoles.addEventListener('click', async () => {
    try {
      const dir = await invoke('agent_roles_dir', { kind });
      await invoke('open_dir', { path: dir });
    } catch (err) {
      log(`[agentdlg] 開啟角色檔資料夾失敗：${err}`);
    }
  });
}

/** 讀成 `TeamSetup`；沒選代理人類型就擋下來（同舊版 `ma.dlgNeedBackend`）。 */
function read() {
  const slots = el.slotUi.map((ui, i) => ({
    enabled: i === 0 ? true : ui.enable.checked,
    backend: ui.backend.value,
    role: ui.role.value,
    model: ui.model.value.trim(),
    restart: ui.wantRestart,
  }));
  for (let i = 0; i < slots.length; i++) {
    // 只有真的要啟動／重開的格才需要選代理人類型（舊版同一個判斷）
    const act = actionOf(i);
    if ((act === 'start' || act === 'restart') && !slots[i].backend) {
      el.noBackend.hidden = false;
      el.noBackend.textContent = fmt('ma.dlgNeedBackend', `Agent-x${i + 1}`);
      return null;
    }
    // 模型名稱會原樣接在命令列上 → 不合法的字元在這裡就擋下來（後端也會再擋一次）
    if ((act === 'start' || act === 'restart') && !validModel(slots[i].model)) {
      el.noBackend.hidden = false;
      el.noBackend.textContent = `Agent-x${i + 1}：${T['model.invalid']}`;
      return null;
    }
  }
  if (kind === 'chat' && slots.filter((s) => s.enabled).length < 2) {
    el.noBackend.hidden = false;
    el.noBackend.textContent = T['chat.dlgNeedTwo'];
    return null;
  }
  return {
    dir: el.dirPath,
    title: '',
    slots,
    // 聊天室的第一個下拉是「討論回合」，不是投遞上限
    maxMessages: kind === 'chat' ? 30 : Number(el.limit.value) || 0,
    idleCheckMinutes: kind === 'chat' ? 0 : Number(el.idle.value) || 0,
    sandbox: el.sandbox.checked,
    // 虛擬電腦：只有代理團隊、只有 Windows（那一列隱藏時一律不接）
    vm: !el.vmRow.hidden && el.vm.checked,
    kind,
    rounds: kind === 'chat' ? Number(el.limit.value) || 3 : 3,
  };
}

/** 問這幾家 CLI 目前有哪些模型，存進 `modelLists`。問不到的那一家就沒有清單（只能自己打）。 */
async function loadModelLists(backends) {
  const keys = Array.from(new Set(backends.filter(Boolean)));
  if (keys.length === 0) return;
  try {
    const { toast } = await import('./tabbar.js');
    toast(T['model.loading']);
  } catch {
    /* 提示出不來不影響功能 */
  }
  try {
    const lists = await invoke('cli_models', { backends: keys });
    for (const l of lists) modelLists[l.backend] = l;
  } catch (e) {
    log(`[agentdlg] 讀取模型清單失敗：${e}`);
  }
}

/** 團隊開起來之後，記住每一家 CLI 這次選的模型（下次預選它）。 */
async function rememberSetupModels(setup) {
  // 沒勾「開啟時選模型」＝使用者這次沒有選過模型，不要把「上次選的」蓋成空的
  if (!(await askModelEnabled())) return;
  for (const s of setup.slots) {
    if (s.enabled && s.backend) rememberModel(s.backend, s.model || '');
  }
}

/**
 * 記下來的設定（恢復分頁／我的最愛）裡，有沒有哪一格的模型已經不在那家 CLI 的清單裡。
 * 有就逐格請使用者重選。回傳 `{ 格號: 新模型 }`；使用者取消＝`null`。
 *
 * @param {{ index: number, backend: string, model: string, label: string }[]} slots
 */
async function resolveSlotModels(slots) {
  const withModel = slots.filter((s) => s.model);
  if (withModel.length === 0) return {};
  // 沒勾「開啟時選模型」＝不檢查、也不跳視窗，記下來的模型照用
  if (!(await askModelEnabled())) return {};
  await loadModelLists(withModel.map((s) => s.backend));
  const out = {};
  for (const s of withModel) {
    const list = modelLists[s.backend] || null;
    if (!isMissing(list, s.model)) continue;
    const picked = await askModel({
      prompt: fmt('model.missing', s.label, s.model),
      list,
      current: '',
    });
    if (picked === null) return null;
    out[s.index] = picked;
  }
  return out;
}

/**
 * 開對話框，回傳 `TeamSetup`（取消＝null）。
 * `state` 給了＝既有團隊的「代理團隊設定…」（舊版 `MultiAgentDialog(dir, group)`）。
 */
async function openDialog(dir, state, wantKind) {
  kind = wantKind || (state && state.kind) || 'team';
  try {
    opts = await invoke('agent_setup_options', { kind });
  } catch (e) {
    log(`[agentdlg] 讀取設定選項失敗：${e}`);
    return null;
  }
  // 視窗打開之前先問每一家 CLI 目前有哪些模型（Codex／OpenCode 各要一兩秒，有快取）。
  // 設定裡沒勾「開啟時選模型」＝不問，模型欄位也不顯示
  askModels = await askModelEnabled();
  if (askModels) await loadModelLists(opts.backends.map((b) => b.key));
  existing = state || null;
  // 聊天室沒有「閒置檢查」那一列（它不投遞信）
  for (const n of el.idleRow) n.hidden = kind === 'chat';
  el.dirPath = dir;
  el.dir.textContent = dir;
  // **先**依這次的 kind 建好下拉選項、**再**設值（B2）：以前順序相反，第一次開時選項還沒建，
  // 設的值無效 → 顯示第一個選項（10），按套用就把既有團隊的 30 改掉；團隊↔聊天室切換時
  // 選項是上一種的，回合數 3 也設不進去。
  applyTexts();
  el.limit.value =
    kind === 'chat'
      ? String(existing ? existing.rounds : opts.defaultRounds)
      : String(existing ? existing.maxMessages : opts.defaultMaxMessages);
  el.idle.value = String(existing ? existing.idleCheckMinutes : opts.defaultIdleCheck);
  // 沙盒是建團隊時決定的（worktree 已經開好），既有團隊不能改 → 顯示目前狀態並停用
  // 新開的團隊預設不開沙盒（2026-10-02 使用者改的，原本預設開）
  el.sandbox.checked = existing ? existing.sandbox : false;
  el.sandbox.disabled = !!existing;
  // 虛擬電腦（2026-12-29）：整組的 Claude Code／Codex 共用一台 VM。同沙盒，建團隊時決定、之後不能改。
  // 新開的團隊照設定的預設（「設定 → 虛擬主機」，預設開）；聊天室只討論不執行程式，不顯示
  el.vmRow.hidden = kind === 'chat' || !opts.vmSupported;
  el.vm.checked = existing ? !!existing.vm : !!opts.vmDefault;
  el.vm.disabled = !!existing;
  el.ok.textContent = existing ? T['ma.dlgApply'] : T['ma.dlgOpen'];

  // 沒有裝任何一家 CLI＝不能開新團隊（舊版 `ma.dlgNoBackend` ＋ 停用「開啟」）。
  // 既有團隊照樣能按套用——可能只是要關掉一格或改上限。
  const none = opts.backends.length === 0;
  el.noBackend.hidden = !none;
  if (none) el.noBackend.textContent = T['ma.dlgNoBackend'];
  el.ok.disabled = none && !existing;

  for (let i = 0; i < el.slotUi.length; i++) {
    const ui = el.slotUi[i];
    const slot = existing ? existing.slots.find((x) => x.index === i + 1) : null;
    const list = opts.backends.map((b) => ({ value: b.key, title: b.name }));
    // 用過的 CLI 這台已經找不到了也照樣列出來（舊版同款：否則那一格會顯示成別家的）
    if (slot && slot.backend && !list.some((b) => b.value === slot.backend)) {
      list.push({ value: slot.backend, title: slot.backend });
    }
    // 不放空白選項：預設就選第一家找得到的，空的那一筆只會讓人選到「沒選」
    fillSelect(ui.backend, list, (b) => b.title);
    ui.wantRestart = false;
    if (slot && (slot.enabled || slot.state !== 'notRunning')) {
      // 執行中／已結束的格：沿用目前的 CLI 與角色
      ui.state = slot.state;
      ui.origBackend = slot.backend;
      ui.origRole = slot.role;
      ui.origModel = slot.model || '';
      ui.backend.value = slot.backend;
      ui.role.value = slot.role;
      fillSlotModels(i, slot.model || '');
      ui.enable.checked = true;
    } else if (slot) {
      // 從沒啟動過＝預設；之前開過又被關掉的格＝沿用它上次的 CLI／角色（舊版同款）
      ui.state = 'notRunning';
      ui.origBackend = '';
      ui.origRole = '';
      ui.origModel = '';
      ui.backend.value = slot.backend || (opts.backends.length ? opts.backends[0].key : '');
      ui.role.value = slot.backend ? slot.role : opts.defaultRoles[i] || '';
      fillSlotModels(i, slot.backend ? slot.model || '' : defaultModelOf(ui.backend.value));
      ui.enable.checked = false;
    } else {
      ui.state = 'notRunning';
      ui.origBackend = '';
      ui.origRole = '';
      ui.origModel = '';
      // 預設：每一格都用第一家找得到的 CLI（舊版也是拿第一個可用的）
      ui.backend.value = opts.backends.length ? opts.backends[0].key : '';
      ui.role.value = opts.defaultRoles[i] || '';
      // 模型預選這家 CLI 上次用的（沒選過、或沒勾「開啟時選模型」＝預設）
      fillSlotModels(i, defaultModelOf(ui.backend.value));
      // 新開的組：格 1、2 預設啟用（PM ＋ SE 是最小可用團隊），3、4 使用者自己勾
      ui.enable.checked = i < 2;
    }
    // 聊天室的第 1 位固定主持人（角色下拉停用，同舊版 `chat.hostFixed`）
    if (kind === 'chat' && i === 0) {
      ui.role.value = opts.hostRole;
      ui.role.disabled = true;
      ui.role.title = T['chat.hostFixed'];
    } else {
      ui.role.title = '';
    }
    refreshSlot(i);
  }

  el.root.hidden = false;
  return new Promise((resolve) => {
    resolveOpen = resolve;
  });
}

/**
 * 分頁右鍵「代理團隊設定…」：對**已經開著的**團隊套用設定（舊版 `AgentSetup_Click`）。
 *
 * 順序很重要：`agent_team_apply`（後端算出要關哪些、開哪些，並把 `suspend_relink` 打開）
 * → 前端由後往前關 → 逐格 `session_create` → `agent_team_apply_done`（重綁／拆組、通知 PM）。
 */
export async function openAgentSetup(key, createSession) {
  const { showInfo, askYesNo } = await import('./tabbar.js');
  let state;
  try {
    state = await invoke('agent_team_state', { key });
  } catch (e) {
    log(`[agentdlg] 讀團隊狀態失敗：${e}`);
    return;
  }
  if (!state) return;
  const setup = await openDialog(state.dir, state, state.kind);
  if (!setup) return;

  // 會結束執行中 agent 的變更要先確認（舊版 `ma.applyAsk`）
  const ends = [];
  for (let i = 0; i < 4; i++) {
    const act = actionOf(i);
    const slot = state.slots.find((x) => x.index === i + 1);
    if (!slot || slot.state !== 'running') continue;
    if (act === 'close') ends.push(fmt('ma.applyClose', agentLabel(state, i)));
    else if (act === 'restart') ends.push(fmt('ma.applyRestart', agentLabel(state, i)));
  }
  if (ends.length && !(await askYesNo(T['ma.title'], fmt('ma.applyAsk', ends.join('\n'))))) return;

  let plan;
  try {
    plan = await invoke('agent_team_apply', { key, setup });
  } catch (e) {
    log(`[agentdlg] 套用設定失敗：${e}`);
    await showInfo(T['ma.title'], String(e));
    return;
  }
  if (!plan.changed) {
    log('[agentdlg] 套用設定：沒有要變動的');
    return;
  }
  rememberSetupModels(setup);
  log(
    `[agentdlg] 套用設定：關 ${plan.closeTabs.join(',') || '-'}　開 ${
      plan.launch.map((x) => x.agentId).join(',') || '-'
    }`
  );
  // 由後往前關（前面的格還在時不會每關一個就重排——後端也擋著 suspend_relink）
  for (const id of plan.closeTabs.slice().reverse()) {
    await invoke('tab_close', { id }).catch((e) => log(`[agentdlg] 關閉分頁 ${id} 失敗：${e}`));
  }
  const failed = [];
  for (const slot of plan.launch) {
    try {
      await createSession({ kind: 'agent', agent: { team: key, index: slot.index } });
    } catch (e) {
      log(`[agentdlg] ${slot.agentId} 啟動失敗：${e}`);
      failed.push(String(e));
      await invoke('agent_slot_failed', { key, index: slot.index }).catch(() => {});
    }
  }
  await invoke('agent_team_apply_done', { key, rosterChanged: plan.rosterChanged }).catch((e) =>
    log(`[agentdlg] 套用收尾失敗：${e}`)
  );
  if (failed.length) await showInfo(T['ma.title'], failed.join('\n'));
}

/** pane 標題上的全名（`Agent-12 · Software Engineer · Codex`），確認對話框用。 */
function agentLabel(state, i) {
  const slot = state.slots.find((x) => x.index === i + 1);
  if (!slot) return `Agent-x${i + 1}`;
  const b = opts && opts.backends.find((x) => x.key === slot.backend);
  const role = opts && opts.roles.find((x) => x.key === slot.role);
  // 組號用後端給的 `number`：`key` 的前綴是建組當時的組號，恢復後可能已經換了（G8）
  return `Agent-${state.number}${slot.index} · ${role ? role.title : 'None'} · ${
    b ? b.name : slot.backend
  }`;
}

/**
 * 恢復代理團隊分頁（舊版 `RestoreAgentGroup`）。`indices` ＝`restore_list()` 裡同一個
 * `agentKey` 的那幾筆的索引，`entries` ＝那幾筆的內容（順序相同）。
 *
 * 每格的模型照存檔裡的；只有它已經不在那家 CLI 的清單裡才請使用者重選
 * （取消＝那幾格退回預設模型，團隊照樣恢復）。
 */
export async function restoreAgentTeam(indices, createSession, entries) {
  const saved = (entries || []).filter((e) => e && e.agentIndex >= 1 && e.agentIndex <= 4);
  const slots = saved.map((e) => ({
    index: e.agentIndex,
    backend: e.agentBackend,
    model: e.model || '',
    label: `${e.title || T['ma.title']} Agent-x${e.agentIndex}`,
  }));
  let models = await resolveSlotModels(slots);
  if (models === null) {
    // 取消：模型不見的那幾格用預設，不要讓整組恢復不了
    models = {};
    for (const s of slots) {
      if (isMissing(modelLists[s.backend] || null, s.model)) models[s.index] = '';
    }
  }
  let plan;
  try {
    plan = await invoke('agent_team_restore', { indices, models });
  } catch (e) {
    // 資料夾不見了之類 → 這一組不恢復，其餘分頁照開（同舊版的 log-and-skip）
    log(`[agentdlg] 代理團隊不恢復：${e}`);
    return 0;
  }
  let ok = 0;
  for (const slot of plan.slots) {
    try {
      await createSession({
        kind: 'agent',
        agent: { team: plan.key, index: slot.index },
        restore: slot.restore === null ? undefined : slot.restore,
      });
      ok++;
    } catch (e) {
      log(`[agentdlg] 恢復 ${slot.agentId} 失敗：${e}`);
      await invoke('agent_slot_failed', { key: plan.key, index: slot.index }).catch(() => {});
    }
  }
  try {
    const n = await invoke('agent_team_ready', { key: plan.key });
    log(`[agentdlg] 代理團隊 ${plan.number} 已恢復：${n} 個 agent（工作區 ${plan.workDir}）`);
  } catch (e) {
    log(`[agentdlg] 代理團隊恢復收尾失敗：${e}`);
  }
  return ok;
}

/**
 * 「新分頁 ▾ → AI聊天室…」：選資料夾 → 設定視窗 → 開好之後**問主題**（舊版
 * `OpenChatRoom` → `AskChatTopic`）。取消主題也沒關係，之後右鍵「開始討論…」再給。
 */
export async function openChatRoom(createSession) {
  let dir;
  try {
    dir = await invoke('pick_work_dir', { title: T['chat.pickDir'], agent: true });
  } catch (e) {
    log(`[agentdlg] 選資料夾失敗：${e}`);
    return;
  }
  if (!dir) return;
  const setup = await openDialog(dir, null, 'chat');
  if (!setup) return;
  await launchTeam(setup, createSession);
}

/**
 * 照一份 `TeamSetup` 把團隊（或聊天室）開起來：建團隊 → 逐格啟動 → 綁組；
 * 聊天室開好之後接著問主題（舊版 `OpenChatRoom` → `AskChatTopic`）。
 *
 * 設定視窗（新開）與我的最愛（照記下來的設定重開）共用這一段。回傳有沒有開成。
 */
async function launchTeam(setup, createSession) {
  const { showInfo, askMultiline } = await import('./tabbar.js');
  const chat = setup.kind === 'chat';
  const title = T[chat ? 'chat.title' : 'ma.title'];
  const what = chat ? '聊天室' : '代理團隊';

  let plan;
  try {
    plan = await invoke('agent_team_create', { setup });
  } catch (e) {
    log(`[agentdlg] 建${what}失敗：${e}`);
    await showInfo(title, String(e));
    return false;
  }
  rememberSetupModels(setup);
  log(
    `[agentdlg] ${what} ${plan.number} 計畫：${plan.slots
      .map((s) => `${s.agentId}/${s.backendName}/${s.roleTitle}`)
      .join(' ')}（工作區 ${plan.workDir}）`
  );

  const failed = [];
  for (const slot of plan.slots) {
    try {
      await createSession({ kind: 'agent', agent: { team: plan.key, index: slot.index } });
    } catch (e) {
      // CLI 找不到／被移除：那一格從名單裡拿掉，其餘照開（舊版 `anyFailed` 那條路）
      log(`[agentdlg] ${slot.agentId} 啟動失敗：${e}`);
      failed.push(String(e));
      await invoke('agent_slot_failed', { key: plan.key, index: slot.index }).catch(() => {});
    }
  }
  try {
    const n = await invoke('agent_team_ready', { key: plan.key });
    log(`[agentdlg] ${what} ${plan.number} 就緒：${n} 個 agent`);
  } catch (e) {
    await showInfo(title, String(e));
    return false;
  }
  if (failed.length) await showInfo(title, failed.join('\n'));
  if (!chat) return true;

  // 開好就問主題（舊版 `AskChatTopic`）。按取消也行，之後右鍵「開始討論…」再給。
  const topic = await askMultiline(T['chat.title'], T['chat.topicPrompt'], '');
  if (topic === null || !topic.trim()) return true;
  try {
    const folder = await invoke('chat_start', { key: plan.key, topic });
    log(`[agentdlg] 聊天室 ${plan.number}：開始討論，紀錄資料夾 ${folder}`);
  } catch (e) {
    await showInfo(T['chat.title'], String(e));
  }
  return true;
}

/**
 * 從「我的最愛」重開一組代理團隊／AI 聊天室（舊版 `OpenFavorite` 的團隊分支）：
 * 照記下來的整組設定直接開，**不跳設定視窗**；組名用最愛的名稱。
 *
 * 只有一種情況會問：某一格記下來的模型已經不在那家 CLI 的清單裡 → 請使用者重選。
 */
export async function openTeamFavorite(f, createSession) {
  if (!f.team) return;
  const setup = { ...f.team, slots: f.team.slots.map((s) => ({ ...s })), dir: f.dir || f.team.dir, title: f.name };
  const picked = await resolveSlotModels(
    setup.slots
      .map((s, i) => ({ index: i + 1, backend: s.backend, model: s.model || '', enabled: s.enabled }))
      .filter((s) => s.enabled)
      .map((s) => ({ ...s, label: `${f.name} Agent-x${s.index}` })),
  );
  if (picked === null) return; // 在選模型的視窗按了取消＝不開
  for (const [index, model] of Object.entries(picked)) setup.slots[Number(index) - 1].model = model;
  await launchTeam(setup, createSession);
}

/**
 * 「新分頁 ▾ → 代理團隊…」：先選專案資料夾（同其他「啟動前選擇資料夾」的連線）→ 設定視窗
 * → 建團隊 → 逐格啟動 → 綁組。
 */
export async function openAgentTeam(createSession) {
  let dir;
  try {
    dir = await invoke('pick_work_dir', { title: T['ma.pickDir'], agent: true });
  } catch (e) {
    log(`[agentdlg] 選資料夾失敗：${e}`);
    return;
  }
  if (!dir) return; // 取消（同舊版：PickWorkDir 回 null 就不開）
  const setup = await openDialog(dir, null, 'team');
  if (!setup) return;
  await launchTeam(setup, createSession);
}
