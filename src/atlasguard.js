// 分頁「字變成別的字的碎片」的修正：WebGL 共用字形快取（2.1.17）。
//
// xterm 的 WebGL addon 把畫過的字存在一組貼圖（TextureAtlas，最多 16 頁）裡，**字型與配色相同的分頁
// 共用同一組**。同一個字換一個顏色就要另存一份，所以 Claude Code 的漸變色動畫會一直塞新字，
// 塞滿 16 頁就把 4 頁合併成一張大的——頁碼與座標全部搬動。`@xterm/addon-webgl` 0.19.0 在這裡有幾個洞：
//
//   1. 每個分頁自己的 GPU 貼圖靠「這一格的 version 數字變了沒」決定要不要重新上傳。合併後同一格換成
//      **另一頁**，兩頁的 version 剛好一樣就不會上傳 → 用新座標去切舊貼圖＝切到別的字。
//   2. 合併發生在畫到一半時，這一格畫面前半段用的是舊座標，照樣送出去；之後沒有新輸出就一直留著。
//   3. 清快取（「畫面 ▾ → 重置」）只重建自己這個分頁，其他共用的分頁繼續用舊座標。
//   4. 「要重建」的旗標設了就不會清掉：合併過一次之後，每個分頁的每一格畫面都整頁重建（慢）。
//   5. 湊不到 4 張同尺寸的頁可以合併時照樣加頁，超過 GPU 貼圖數就拋例外。
//
// 上游已修（xtermjs/xterm.js #6042、#6043、#6055 與 2026-11 的幾個 commit，MIT），但只在 0.20 beta，
// 而它要求 xterm 本體也升到 6.1 beta。這裡把同樣的做法套在 0.19.0 上：
//   - 快取每次搬動就把 `layout` 加一，**每個分頁各自**記得看過哪一版，不同就整頁重建（3、4）。
//   - 貼圖那一格記住「上傳的是哪一頁」，換了頁物件就重新上傳，不只比數字（1）。
//   - 一格畫面算到一半 layout 變了就重算（2）。
//   - 不能合併時整個清空重來（5）；清快取也走同一條路。
//
// 動到的是 addon 的私有欄位與 prototype。名字對不上（升版）就整個不掛、回報一行，行為退回原本的
// addon——升級 `@xterm/addon-webgl` 時要跑 `node scripts/test-atlasguard.mjs`；0.20 正式版出來、
// 升上去之後這個檔案就可以拿掉。

const MAX_RETRY = 3;
const MAX_REPORTS = 50;
const PATCHED = '__awayAtlasGuard';

let reports = 0;
let mismatch = false;
let reportFn = () => {};

function report(msg) {
  if (reports >= MAX_REPORTS) return;
  reports++;
  reportFn(`[atlas] ${msg}${reports === MAX_REPORTS ? '（之後不再記錄）' : ''}`);
}

const isFn = (o, ...names) => names.every((n) => typeof o[n] === 'function');

function atlasLooksRight(a) {
  return (
    !!a &&
    isFn(a, '_createNewPage', 'clearTexture') &&
    Array.isArray(a._pages) &&
    Array.isArray(a._activePages) &&
    typeof a._requestClearModel === 'boolean' &&
    isFn(a._cacheMap, 'clear') &&
    isFn(a._cacheMapCombined, 'clear') &&
    a._pages.every((p) => Array.isArray(p._glyphs) && p.canvas && typeof p.version === 'number')
  );
}

/** 每個 TextureAtlas 物件：把原本「設了就不清」的旗標換成遞增的 layout 版本。回傳有沒有接上。 */
function adopt(atlas) {
  if (!atlas) return false;
  if (atlas.__awayLayout) return true;
  if (!atlasLooksRight(atlas)) {
    if (!mismatch) report('TextureAtlas 內部結構對不上，沒有掛修正');
    mismatch = true;
    return false;
  }
  patchAtlas(atlas);
  const st = { version: 0, merges: 0, resets: 0 };
  Object.defineProperty(atlas, '__awayLayout', { value: st });
  if (atlas._requestClearModel) st.version++;
  Object.defineProperty(atlas, '_requestClearModel', {
    configurable: true,
    get: () => false,
    set(v) {
      if (v) st.version++;
    },
  });
  return true;
}

/** 丟掉所有頁。呼叫端一定要接著建一頁新的（addon 其他地方假設 `_pages[0]` 存在）。 */
function dropPages(atlas) {
  for (const p of atlas._pages) {
    if (atlas._onRemoveTextureAtlasCanvas) atlas._onRemoveTextureAtlasCanvas.fire(p.canvas);
    p.canvas.remove();
  }
  atlas._pages.length = 0;
  atlas._activePages.length = 0;
  atlas._overflowSizePage = undefined;
  atlas._cacheMap.clear();
  atlas._cacheMapCombined.clear();
  atlas._didWarmUp = false;
  atlas.__awayLayout.version++;
  atlas.__awayLayout.resets++;
}

/** addon 接下來會挑哪 4 頁合併（同它的挑法：先大後小，第一組湊滿 4 張同尺寸的）。湊不到回 false。 */
function canMerge(atlas, maxSize) {
  const count = new Map();
  for (const p of atlas._pages) {
    const w = p.canvas.width;
    if (w * 2 > maxSize) continue;
    if (!p._glyphs.length) return false; // 空的頁會讓合併拋例外（它讀 glyphs[0]）
    count.set(w, (count.get(w) || 0) + 1);
  }
  return [...count.values()].some((n) => n >= 4);
}

function patchAtlas(atlas) {
  const proto = Object.getPrototypeOf(atlas);
  if (proto[PATCHED]) return;
  const Atlas = atlas.constructor;
  const createNewPage = proto._createNewPage;

  proto._createNewPage = function () {
    // 建構子裡的第一次呼叫：頁還是空的，欄位也還沒齊
    if (!this._pages.length) return createNewPage.call(this);
    adopt(this);
    const max = Atlas.maxAtlasPages;
    if (max && this._pages.length >= max) {
      if (canMerge(this, Atlas.maxTextureSize || 4096)) {
        const n = ++this.__awayLayout.merges;
        if (n === 1 || n % 25 === 0) report(`字形快取滿 ${this._pages.length} 頁 → 合併（第 ${n} 次）`);
      } else {
        report(`字形快取 ${this._pages.length} 頁無法再合併 → 清空重建`);
        dropPages(this);
      }
    }
    return createNewPage.call(this);
  };

  // 原本只把頁擦掉、不通知其他共用的分頁，合併過的大頁也會變成佔著名額的空頁 → 整個重來
  proto.clearTexture = function () {
    adopt(this);
    if (this._pages.every((p) => !p._glyphs.length)) return;
    dropPages(this);
    createNewPage.call(this);
  };

  Object.defineProperty(proto, PATCHED, { value: true });
}

function patchGlyphRenderer(gr) {
  const proto = Object.getPrototypeOf(gr);
  if (proto[PATCHED]) return;
  const { setAtlas, render } = proto;

  proto.setAtlas = function (atlas) {
    adopt(atlas);
    this.__awaySeen = -1;
    return setAtlas.call(this, atlas);
  };

  proto.beginFrame = function () {
    if (!this._atlas || !adopt(this._atlas)) return true; // 不認得的快取：每次重建（最保守）
    const v = this._atlas.__awayLayout.version;
    if (this.__awaySeen === v) return false;
    this.__awaySeen = v;
    return true;
  };

  proto.render = function (model) {
    if (this._atlas) {
      const pages = this._atlas._pages;
      const n = Math.min(pages.length, this._atlasTextures.length);
      for (let i = 0; i < n; i++) {
        const tex = this._atlasTextures[i];
        if (tex.__awayPage !== pages[i]) {
          tex.__awayPage = pages[i];
          tex.version = -1; // 這一格換了頁 → 一定要重新上傳
        }
      }
    }
    return render.call(this, model);
  };

  Object.defineProperty(proto, PATCHED, { value: true });
}

function patchRenderer(r) {
  const proto = Object.getPrototypeOf(r);
  if (proto[PATCHED]) return;
  const updateModel = proto._updateModel;

  proto._updateModel = function (start, end) {
    updateModel.call(this, start, end);
    const gr = this._glyphRenderer.value;
    for (let i = 0; gr && this._charAtlas && this._charAtlas.__awayLayout && i < MAX_RETRY; i++) {
      // 特大字（連字）的頁不經過 _createNewPage 的名額檢查；超過 GPU 貼圖數會在 render 拋例外
      if (this._charAtlas._pages.length > gr._atlasTextures.length) this._charAtlas.clearTexture();
      if (!gr.beginFrame()) break;
      this._clearModel(true);
      updateModel.call(this, 0, this._terminal.rows - 1);
    }
  };

  Object.defineProperty(proto, PATCHED, { value: true });
}

/**
 * `term.loadAddon(new WebglAddon())` 之後呼叫；prototype 只會修補一次。
 * @param {any} addon
 * @param {(msg: string) => void} [log]  寫進診斷檔
 * @returns {boolean} 有沒有掛上
 */
export function guardAtlas(addon, log) {
  if (log) reportFn = log;
  const r = addon && addon._renderer;
  const gr = r && r._glyphRenderer && r._glyphRenderer.value;
  if (
    !gr ||
    !isFn(r, '_updateModel', '_clearModel') ||
    !isFn(gr, 'setAtlas', 'beginFrame', 'render') ||
    !Array.isArray(gr._atlasTextures)
  ) {
    report('addon 內部結構對不上，沒有掛修正');
    return false;
  }
  patchGlyphRenderer(gr);
  patchRenderer(r);
  // 還沒排版的 pane（隱藏中）這時還沒有快取 → 之後 setAtlas 時才接上
  return r._charAtlas ? adopt(r._charAtlas) : true;
}

/** 診斷用：這個 terminal 的字形快取狀態（不是 WebGL 就回 null）。 */
export function atlasStats(term) {
  try {
    const atlas = term._core._renderService._renderer.value._charAtlas;
    if (!atlas) return null;
    const st = atlas.__awayLayout;
    return {
      pages: atlas._pages.length,
      glyphs: atlas._pages.reduce((n, p) => n + p._glyphs.length, 0),
      merges: st ? st.merges : -1,
      resets: st ? st.resets : -1,
    };
  } catch {
    return null;
  }
}
