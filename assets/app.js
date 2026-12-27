/* Getting Over It — WebGOI loader shell
 *
 * The Windows build in this folder cannot run in a browser, so the page serves
 * the community Unity WebGL build in Build/ (split into <100 MB chunks for
 * GitHub). This script:
 *   1. downloads the chunks into the Origin Private File System (OPFS) and
 *      merges them into two disk-backed files, so later visits skip the network,
 *   2. boots the Unity player from blob URLs that point at those OPFS files,
 *   3. bridges saves: the port's own save writer is broken (UTF-8 BOM makes it
 *      reject every save), so the SaveState XML is captured from its warning
 *      logs, kept in localStorage and written into the game's PlayerPrefs file
 *      before Unity starts on the next visit.
 *
 * The Build/ payload is the upstream WebGL build with one small data patch
 * (tools/patch_build.py): the ImpactBlur sprites render as opaque white quads
 * in WebGL, so their sprite list is emptied and the effect is disabled.
 */
(() => {
  'use strict';

  // The community WebGL build has no CJK/Cyrillic glyphs for its localized
  // menus; when Unity detects Korean (etc.) from the browser locale the title
  // menu turns into black squares. Report English to Unity so the first run is
  // readable by default. The in-game flag selector can still override this.
  try {
    Object.defineProperty(navigator, 'language', { get: () => 'en-US', configurable: true });
    Object.defineProperty(navigator, 'languages', { get: () => ['en-US', 'en'], configurable: true });
  } catch (err) {
    /* navigator not configurable: ignore */
  }

  /* ------------------------------------------------------------------ */
  /* Configuration & manifest                                            */
  /* ------------------------------------------------------------------ */

  const BUILD_BASE = new URL('Build/', document.baseURI).href;
  // Bump when the Build/ payload changes so returning visitors fetch the new one.
  // goi-build-v2 = upstream bundle with the broken ImpactBlur sprites disabled
  // (see tools/patch_build.py); v1 caches are removed automatically.
  const STORE_DIR = 'goi-build-v2';
  const LEGACY_STORE_DIRS = ['goi-build-v1'];
  const PARTS_DIR = 'parts';
  const DATA_NAME = 'GettingOverIt.data';
  const WASM_NAME = 'GettingOverIt.wasm';
  const DATA_PARTS = 32;
  const WASM_PARTS = 2;
  const DATA_PART_SIZE = 20866662;
  // Patched data container is 653,109,276 bytes: 31 full parts + this tail.
  const DATA_LAST_SIZE = 6242754;
  const WASM_SIZES = [20866662, 18685878];
  const CONCURRENCY = 6;
  const RETRIES = 4;
  const STALL_TIMEOUT_MS = 45000;
  const SAVE_DB_NAME = '/idbfs';
  // Unity WebGL stores persistent data under /idbfs/<md5 of the page URL>.
  // The hash depends on origin + path (localhost != GitHub Pages, and the
  // page URL differs per deployment), so it is computed at runtime instead of
  // being hard-coded. Keeping the exact directory also lets "reset save" avoid
  // touching other Unity games hosted on the same github.io origin.
  const SAVE_STORE_KEY = 'goi-save-v1';
  const SAVE_WARNING_PREFIX = 'malformed save: ';
  const UPP_LONG_STRING = 0x80;
  const UPP_FLOAT = 0xfd;
  const UPP_INT = 0xfe;
  const FILE_MODE = 33206;
  const DIR_MODE = 16877;
  // "UnityPrf" + version fields of a Unity WebGL PlayerPrefs file.
  const DEFAULT_UPP_HEADER = Uint8Array.from([0x55, 0x6e, 0x69, 0x74, 0x79, 0x50, 0x72, 0x66, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x10, 0x00]);

  const files = [];
  for (let i = 1; i <= DATA_PARTS; i += 1) {
    const name = `GettingOverIt.data.part${i}`;
    files.push({
      kind: 'data',
      index: i,
      name,
      url: new URL(name, BUILD_BASE).href,
      size: i === DATA_PARTS ? DATA_LAST_SIZE : DATA_PART_SIZE,
    });
  }
  for (let i = 1; i <= WASM_PARTS; i += 1) {
    const name = `GettingOverIt.wasm.part${i}`;
    files.push({ kind: 'wasm', index: i, name, url: new URL(name, BUILD_BASE).href, size: WASM_SIZES[i - 1] });
  }
  const DATA_BYTES = DATA_PART_SIZE * (DATA_PARTS - 1) + DATA_LAST_SIZE;
  const WASM_BYTES = WASM_SIZES.reduce((sum, n) => sum + n, 0);
  const TOTAL_BYTES = DATA_BYTES + WASM_BYTES;

  /* ------------------------------------------------------------------ */
  /* State & DOM                                                         */
  /* ------------------------------------------------------------------ */

  const state = {
    phase: 'boot',
    opfsDir: null,
    perFile: new Map(),
    loadedBytes: 0,
    completedFiles: 0,
    reusedParts: 0,
    speed: 0,
    lastNetAt: 0,
    startedAt: 0,
    unity: null,
    blobUrls: [],
    lockSeen: false,
  };

  const byId = (id) => document.getElementById(id);
  const ui = {
    body: document.body,
    stage: byId('stage'),
    canvas: byId('unity-canvas'),
    loader: byId('loader'),
    panelLoading: byId('panel-loading'),
    panelError: byId('panel-error'),
    phaseLabel: byId('phase-label'),
    phaseHint: byId('phase-hint'),
    statPercent: byId('stat-percent'),
    statDetail: byId('stat-detail'),
    bar: byId('progressbar'),
    barFill: byId('bar-fill'),
    errorMessage: byId('error-message'),
    retryButton: byId('retry-button'),
    mobileNote: byId('mobile-note'),
    hud: byId('hud'),
    btnFullscreen: byId('btn-fullscreen'),
    btnFullscreenLabel: byId('btn-fullscreen-label'),
    btnData: byId('btn-data'),
    clickHint: byId('click-hint'),
    clickHintTitle: byId('click-hint-title'),
    clickHintSub: byId('click-hint-sub'),
    clickHintTip: byId('click-hint-tip'),
    toast: byId('toast'),
    modal: byId('modal'),
    btnResetSave: byId('btn-reset-save'),
    btnClearCache: byId('btn-clear-cache'),
    modalNote: byId('modal-note'),
    saveStatus: byId('save-status'),
    cacheStatus: byId('cache-status'),
    storageUsage: byId('storage-usage'),
  };

  /* ------------------------------------------------------------------ */
  /* Small utilities                                                     */
  /* ------------------------------------------------------------------ */

  const sleep = (ms) => new Promise((resolve) => window.setTimeout(resolve, ms));

  function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) return '0 MB';
    if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
    if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
    if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
    return `${Math.round(bytes)} B`;
  }

  function formatDuration(totalSeconds) {
    if (!Number.isFinite(totalSeconds) || totalSeconds <= 0) return '';
    if (totalSeconds < 60) return `${Math.max(1, Math.round(totalSeconds))}초`;
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = Math.round(totalSeconds % 60);
    return `${minutes}분 ${String(seconds).padStart(2, '0')}초`;
  }

  function describeError(err) {
    if (!err) return '알 수 없는 오류가 발생했습니다.';
    if (typeof err === 'string') return err;
    return err.message || String(err);
  }

  function detectWebGL2() {
    try {
      const canvas = document.createElement('canvas');
      const gl = canvas.getContext('webgl2');
      if (!gl) return false;
      const lose = gl.getExtension('WEBGL_lose_context');
      if (lose) lose.loseContext();
      return true;
    } catch (err) {
      return false;
    }
  }

  /* ------------------------------------------------------------------ */
  /* Loader UI                                                           */
  /* ------------------------------------------------------------------ */

  let renderQueued = false;

  function setBar(percent, { indeterminate = false } = {}) {
    ui.bar.classList.toggle('is-indeterminate', indeterminate);
    ui.bar.classList.toggle('is-done', !indeterminate && percent >= 99.999);
    if (indeterminate) {
      ui.bar.setAttribute('aria-valuenow', '0');
      return;
    }
    const clamped = Math.max(0, Math.min(100, percent));
    ui.barFill.style.width = `${clamped.toFixed(2)}%`;
    ui.bar.setAttribute('aria-valuenow', String(Math.round(clamped)));
  }

  function setPhase(phase, label, hint) {
    state.phase = phase;
    ui.phaseLabel.textContent = label;
    if (hint) ui.phaseHint.textContent = hint;
  }

  function renderTransfer() {
    if (state.phase !== 'downloading' && state.phase !== 'cache') return;
    const loaded = Math.min(TOTAL_BYTES, state.loadedBytes);
    const percent = TOTAL_BYTES ? (loaded / TOTAL_BYTES) * 100 : 0;
    setBar(percent, { indeterminate: state.phase === 'cache' && loaded === 0 });
    ui.statPercent.textContent = percent >= 99.995 ? '100%' : percent >= 10 ? `${Math.round(percent)}%` : `${percent.toFixed(1)}%`;

    const parts = [`${state.completedFiles}/${files.length} 파일`, `${formatBytes(loaded)} / ${formatBytes(TOTAL_BYTES)}`];
    const speedActive = state.phase === 'downloading' && state.speed > 0 && performance.now() - state.lastNetAt < 4000;
    if (speedActive) {
      parts.push(`${formatBytes(state.speed)}/s`);
      const remaining = Math.max(0, TOTAL_BYTES - loaded);
      if (remaining > 0) parts.push(`남은 시간 약 ${formatDuration(remaining / state.speed)}`);
    }
    if (state.phase === 'downloading' && state.reusedParts > 0) parts.push(`이어받기 ${state.reusedParts}개`);
    ui.statDetail.textContent = parts.join(' · ');
  }

  function scheduleRender() {
    if (renderQueued) return;
    renderQueued = true;
    window.requestAnimationFrame(() => {
      renderQueued = false;
      renderTransfer();
    });
  }

  function renderMergeProgress(mergedBytes) {
    const percent = TOTAL_BYTES ? Math.min(100, (mergedBytes / TOTAL_BYTES) * 100) : 0;
    setBar(percent);
    ui.statPercent.textContent = `${Math.floor(percent)}%`;
    ui.statDetail.textContent = `게임 데이터 결합 중 · ${formatBytes(mergedBytes)} / ${formatBytes(TOTAL_BYTES)}`;
  }

  function renderEngineProgress(progress) {
    const value = Math.max(0, Math.min(1, Number(progress) || 0));
    const percent = value * 100;
    setBar(percent);
    ui.statPercent.textContent = `${Math.round(percent)}%`;
    ui.statDetail.textContent = 'Unity WebGL · WASM 컴파일 및 에셋 로드';
  }

  function showToast(message, duration = 5000) {
    window.clearTimeout(showToast.timer);
    ui.toast.textContent = message;
    ui.toast.hidden = false;
    showToast.timer = window.setTimeout(() => {
      ui.toast.hidden = true;
    }, duration);
  }

  function showError(message) {
    state.phase = 'error';
    ui.panelLoading.hidden = true;
    ui.panelError.hidden = false;
    ui.errorMessage.textContent = message;
    window.clearTimeout(ui.loader.hideTimer);
    document.body.classList.remove('is-ready');
    ui.loader.hidden = false;
    ui.loader.removeAttribute('aria-hidden');
  }

  /* ------------------------------------------------------------------ */
  /* OPFS (disk-backed browser storage)                                  */
  /* ------------------------------------------------------------------ */

  async function openOpfsStore() {
    if (!navigator.storage || typeof navigator.storage.getDirectory !== 'function') return null;
    try {
      const root = await navigator.storage.getDirectory();
      const dir = await root.getDirectoryHandle(STORE_DIR, { create: true });
      // Drop caches from older builds so they do not keep ~660 MB around.
      await Promise.all(LEGACY_STORE_DIRS.map((name) => root.removeEntry(name, { recursive: true }).catch(() => {})));
      return dir;
    } catch (err) {
      console.warn('[GOI] OPFS를 열 수 없습니다.', err);
      return null;
    }
  }

  async function getExistingBuild() {
    const dir = state.opfsDir;
    if (!dir) return null;
    try {
      const dataFile = await (await dir.getFileHandle(DATA_NAME)).getFile();
      const wasmFile = await (await dir.getFileHandle(WASM_NAME)).getFile();
      if (dataFile.size === DATA_BYTES && wasmFile.size === WASM_BYTES) {
        return { dataFile, wasmFile };
      }
    } catch (err) {
      /* not cached yet */
    }
    // Remove stale/partial outputs so the sizes can be trusted next time.
    await dir.removeEntry(DATA_NAME).catch(() => {});
    await dir.removeEntry(WASM_NAME).catch(() => {});
    return null;
  }

  function setFileBytes(file, bytes) {
    const previous = state.perFile.get(file.url) || 0;
    const next = Math.max(0, Math.min(file.size, bytes));
    state.perFile.set(file.url, next);
    state.loadedBytes += next - previous;
    scheduleRender();
  }

  function recordNet(bytes) {
    const now = performance.now();
    if (state.lastNetAt) {
      const dt = Math.max((now - state.lastNetAt) / 1000, 0.05);
      const instant = bytes / dt;
      state.speed = state.speed > 0 ? state.speed * 0.8 + instant * 0.2 : instant;
    }
    state.lastNetAt = now;
  }

  function isQuotaError(err) {
    if (!err) return false;
    if (err.name === 'QuotaExceededError') return true;
    return /quota|storage.*full|disk.*full|no space/i.test(describeError(err));
  }

  function downloadPartToOpfs(file, partsDir, outerSignal) {
    return new Promise((resolve, reject) => {
      const controller = new AbortController();
      let stallTimer = 0;
      let writable = null;
      let handle = null;

      const onOuterAbort = () => controller.abort();
      const bumpStallTimer = () => {
        window.clearTimeout(stallTimer);
        stallTimer = window.setTimeout(() => controller.abort(), STALL_TIMEOUT_MS);
      };
      const cleanup = () => {
        window.clearTimeout(stallTimer);
        outerSignal.removeEventListener('abort', onOuterAbort);
      };

      outerSignal.addEventListener('abort', onOuterAbort, { once: true });
      if (outerSignal.aborted) controller.abort();

      (async () => {
        try {
          bumpStallTimer();
          handle = await partsDir.getFileHandle(file.name, { create: true });
          writable = await handle.createWritable();
          const response = await fetch(file.url, { signal: controller.signal });
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          if (!response.body) throw new Error('응답 스트림을 사용할 수 없습니다.');

          const reader = response.body.getReader();
          let received = 0;
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            bumpStallTimer();
            received += value.length;
            if (received > file.size) {
              controller.abort();
              throw new Error('예상보다 큰 데이터가 수신되었습니다.');
            }
            await writable.write(value);
            recordNet(value.length);
            setFileBytes(file, received);
          }
          if (received !== file.size) throw new Error(`파일 크기 불일치 (${received}/${file.size})`);
          await writable.close();
          writable = null;
          resolve();
        } catch (err) {
          if (writable) {
            try {
              await writable.abort();
            } catch (abortErr) {
              /* noop */
            }
            writable = null;
          }
          if (handle) {
            try {
              await partsDir.removeEntry(file.name);
            } catch (removeErr) {
              /* noop */
            }
          }
          reject(err);
        } finally {
          cleanup();
        }
      })();
    });
  }

  async function downloadMissingParts(missing, partsDir) {
    const runAbort = new AbortController();
    let cursor = 0;
    let rootError = null;

    const worker = async () => {
      while (!runAbort.signal.aborted) {
        const index = cursor;
        cursor += 1;
        if (index >= missing.length) return;
        const file = missing[index];
        let lastError = null;
        try {
          for (let attempt = 1; attempt <= RETRIES; attempt += 1) {
            try {
              await downloadPartToOpfs(file, partsDir, runAbort.signal);
              lastError = null;
              break;
            } catch (err) {
              lastError = err;
              setFileBytes(file, 0);
              if (isQuotaError(err) || runAbort.signal.aborted) break;
              if (attempt < RETRIES) await sleep(900 * attempt);
            }
          }
          if (lastError) {
            const wrapped = new Error(`${file.name} 다운로드 실패: ${describeError(lastError)}`);
            wrapped.quota = isQuotaError(lastError);
            wrapped.aborted = runAbort.signal.aborted && !wrapped.quota;
            throw wrapped;
          }
          state.completedFiles += 1;
          scheduleRender();
        } catch (err) {
          if (!rootError) rootError = err;
          runAbort.abort();
          return;
        }
      }
    };

    const workers = Array.from({ length: Math.min(CONCURRENCY, missing.length) }, () => worker());
    await Promise.all(workers);
    if (rootError) throw rootError;
  }

  async function mergeParts(partsDir) {
    setPhase('merging', '게임 데이터 합치는 중…', '내려받은 조각을 하나의 게임 데이터와 WASM 파일로 결합합니다. 잠시만 기다려 주세요.');
    setBar(0);
    renderMergeProgress(0);

    let mergedBytes = 0;
    const dir = state.opfsDir;

    const writeGroup = async (kind, destName, expectedSize) => {
      const destHandle = await dir.getFileHandle(destName, { create: true });
      const writable = await destHandle.createWritable();
      try {
        for (const file of files) {
          if (file.kind !== kind) continue;
          const partHandle = await partsDir.getFileHandle(file.name);
          const partFile = await partHandle.getFile();
          if (partFile.size !== file.size) throw new Error(`${file.name} 크기가 올바르지 않습니다.`);
          // Read a 20 MB part, then stream it straight to disk.
          // eslint-disable-next-line no-await-in-loop
          const buffer = await partFile.arrayBuffer();
          // eslint-disable-next-line no-await-in-loop
          await writable.write(new Uint8Array(buffer));
          mergedBytes += buffer.byteLength;
          renderMergeProgress(mergedBytes);
        }
        await writable.close();
      } catch (err) {
        try {
          await writable.abort();
        } catch (abortErr) {
          /* noop */
        }
        await dir.removeEntry(destName).catch(() => {});
        throw err;
      }
      const outFile = await (await dir.getFileHandle(destName)).getFile();
      if (outFile.size !== expectedSize) {
        await dir.removeEntry(destName).catch(() => {});
        throw new Error(`${destName} 크기가 예상과 다릅니다 (${outFile.size}/${expectedSize}).`);
      }
      return outFile;
    };

    let dataFile;
    let wasmFile;
    try {
      dataFile = await writeGroup('data', DATA_NAME, DATA_BYTES);
      wasmFile = await writeGroup('wasm', WASM_NAME, WASM_BYTES);
    } catch (err) {
      await dir.removeEntry(DATA_NAME).catch(() => {});
      await dir.removeEntry(WASM_NAME).catch(() => {});
      throw err;
    }
    return { dataFile, wasmFile };
  }

  async function downloadAndMergeToOpfs() {
    const dir = state.opfsDir;
    let partsDir;
    try {
      partsDir = await dir.getDirectoryHandle(PARTS_DIR, { create: true });
    } catch (err) {
      throw new Error(`브라우저 저장소에 게임 데이터를 저장할 수 없습니다: ${describeError(err)}`);
    }

    // Remove unrelated leftovers inside parts/.
    const knownNames = new Set(files.map((file) => file.name));
    try {
      for await (const [name, handle] of partsDir.entries()) {
        if (handle.kind === 'file' && !knownNames.has(name)) {
          await partsDir.removeEntry(name).catch(() => {});
        }
      }
    } catch (err) {
      /* entries() may be unavailable on old browsers; harmless */
    }

    // Reuse complete part files from an interrupted previous attempt.
    const present = [];
    for (const file of files) {
      let ok = false;
      try {
        const handle = await partsDir.getFileHandle(file.name);
        const partFile = await handle.getFile();
        if (partFile.size === file.size) {
          ok = true;
          state.reusedParts += 1;
          state.completedFiles += 1;
          setFileBytes(file, file.size);
        } else {
          await partsDir.removeEntry(file.name).catch(() => {});
        }
      } catch (err) {
        /* missing part */
      }
      present.push(ok);
    }
    const missing = files.filter((file, index) => !present[index]);

    state.startedAt = performance.now();
    if (missing.length === 0) {
      setPhase('merging', '받아 둔 조각을 합치는 중…', '이전에 내려받은 조각을 하나의 게임 데이터로 결합합니다.');
      renderMergeProgress(0);
    } else if (state.reusedParts > 0) {
      setPhase(
        'downloading',
        '게임 데이터 이어받기…',
        `이전에 받아 둔 ${state.reusedParts}개 조각은 재사용하고, 남은 ${missing.length}개만 내려받습니다. 탭을 닫지 마세요.`,
      );
      renderTransfer();
    } else {
      setPhase(
        'downloading',
        '게임 데이터 다운로드 중…',
        '첫 방문에는 약 660 MB의 게임 데이터를 내려받아 브라우저 저장소에 보관합니다. 탭을 닫지 마세요. 이후 방문부터는 바로 시작됩니다.',
      );
      renderTransfer();
    }

    if (missing.length > 0) await downloadMissingParts(missing, partsDir);

    const result = await mergeParts(partsDir);

    // Drop temporary part files; only the merged files are needed from now on.
    try {
      await dir.removeEntry(PARTS_DIR, { recursive: true });
    } catch (err) {
      console.warn('[GOI] 임시 조각 정리에 실패했습니다.', err);
    }
    return result;
  }

  /* ------------------------------------------------------------------ */
  /* Save bridge                                                         */
  /*                                                                     */
  /* The community WebGL build's Saviour.SaveGameNow() prepends a UTF-8  */
  /* BOM to the serialized SaveState, fails its own StartsWith("<?")     */
  /* check and bails out before PlayerPrefs.SetString() is reached. As a */
  /* result the port never persists progress by itself. Every failed     */
  /* save is still logged as a warning that carries the complete XML, so */
  /* this bridge captures the newest SaveState from those warnings,      */
  /* keeps it in localStorage and writes it into the game's PlayerPrefs  */
  /* file (IndexedDB, /idbfs/<hash>/PlayerPrefs) before Unity boots.     */
  /* ------------------------------------------------------------------ */

  const saveCapture = { sessionActive: false, sessionSaveNum: -1, muteUntil: 0, firstToastShown: false };

  function loadStoredSave() {
    try {
      const raw = window.localStorage.getItem(SAVE_STORE_KEY);
      if (!raw) return null;
      const data = JSON.parse(raw);
      if (!data || typeof data.xml !== 'string' || typeof data.saveNum !== 'number') return null;
      if (!data.xml.startsWith('<?xml') || !data.xml.endsWith('</SaveState>')) return null;
      return { xml: data.xml, saveNum: data.saveNum, updatedAt: Number(data.updatedAt) || 0 };
    } catch (err) {
      return null;
    }
  }

  function writeStoredSave(record) {
    try {
      window.localStorage.setItem(SAVE_STORE_KEY, JSON.stringify({ v: 1, ...record }));
      return true;
    } catch (err) {
      console.warn('[GOI] 세이브를 브라우저 저장소에 기록하지 못했습니다.', err);
      return false;
    }
  }

  function removeStoredSave() {
    try {
      window.localStorage.removeItem(SAVE_STORE_KEY);
    } catch (err) {
      /* noop */
    }
  }

  function captureGameSave(message) {
    if (Date.now() < saveCapture.muteUntil) return;
    let xml = message.slice(SAVE_WARNING_PREFIX.length);
    if (xml.charCodeAt(0) === 0xfeff) xml = xml.slice(1);
    xml = xml.trim();
    if (!xml.startsWith('<?xml') || !xml.endsWith('</SaveState>')) return;
    const match = xml.match(/<saveNum>(\d+)<\/saveNum>/);
    if (!match) return;
    const saveNum = Number.parseInt(match[1], 10);
    if (!Number.isFinite(saveNum) || saveNum <= 0) return;
    // Within one page session saveNum only grows. The first captured save of
    // a session is always accepted so choosing "New Game" (which restarts the
    // numbering) replaces an older stored save.
    if (saveCapture.sessionActive && saveNum < saveCapture.sessionSaveNum) return;
    saveCapture.sessionActive = true;
    saveCapture.sessionSaveNum = saveNum;
    if (writeStoredSave({ saveNum, updatedAt: Date.now(), xml }) && !saveCapture.firstToastShown) {
      saveCapture.firstToastShown = true;
      showToast('진행 상황이 이 브라우저에 자동 저장됩니다.', 3500);
    }
  }

  function handleGameFinished() {
    removeStoredSave();
    saveCapture.sessionActive = false;
    saveCapture.sessionSaveNum = -1;
    saveCapture.muteUntil = Date.now() + 3000;
    showToast('게임을 완료했습니다! 저장 데이터가 정리됩니다.', 4500);
  }

  function installSaveHooks() {
    const nativeWarn = console.warn.bind(console);
    const nativeLog = console.log.bind(console);
    console.warn = (...args) => {
      if (args.length === 1 && typeof args[0] === 'string' && args[0].startsWith(SAVE_WARNING_PREFIX)) {
        try {
          captureGameSave(args[0]);
        } catch (err) {
          nativeWarn('[GOI] 세이브 캡처 중 오류', err);
        }
        return; // swallow the port's noisy warning; the save was handled above
      }
      nativeWarn(...args);
    };
    console.log = (...args) => {
      if (args.length > 0 && typeof args[0] === 'string' && args[0].includes('Game Done, deleting saves')) {
        try {
          handleGameFinished();
        } catch (err) {
          /* noop */
        }
      }
      nativeLog(...args);
    };
  }

  /* PlayerPrefs binary (UPP / "UnityPrf") codec ------------------------ */

  function md5Hex(input) {
    const bytes = new TextEncoder().encode(input);
    const shifts = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];
    const constants = new Uint32Array(64);
    for (let i = 0; i < 64; i += 1) constants[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32) >>> 0;
    const paddedLength = (((bytes.length + 8) >> 6) + 1) << 6;
    const buffer = new Uint8Array(paddedLength);
    buffer.set(bytes);
    buffer[bytes.length] = 0x80;
    const view = new DataView(buffer.buffer);
    const bitLength = bytes.length * 8;
    view.setUint32(paddedLength - 8, bitLength >>> 0, true);
    view.setUint32(paddedLength - 4, Math.floor(bitLength / 0x100000000), true);
    let a0 = 0x67452301;
    let b0 = 0xefcdab89;
    let c0 = 0x98badcfe;
    let d0 = 0x10325476;
    for (let offset = 0; offset < paddedLength; offset += 64) {
      const words = new Uint32Array(16);
      for (let j = 0; j < 16; j += 1) words[j] = view.getUint32(offset + j * 4, true);
      let a = a0;
      let b = b0;
      let c = c0;
      let d = d0;
      for (let i = 0; i < 64; i += 1) {
        let f;
        let g;
        if (i < 16) {
          f = (b & c) | (~b & d);
          g = i;
        } else if (i < 32) {
          f = (d & b) | (~d & c);
          g = (5 * i + 1) % 16;
        } else if (i < 48) {
          f = b ^ c ^ d;
          g = (3 * i + 5) % 16;
        } else {
          f = c ^ (b | ~d);
          g = (7 * i) % 16;
        }
        f = (f + a + constants[i] + words[g]) >>> 0;
        a = d;
        d = c;
        c = b;
        const shift = shifts[(i >> 4) * 4 + (i % 4)];
        b = (b + (((f << shift) | (f >>> (32 - shift))) >>> 0)) >>> 0;
      }
      a0 = (a0 + a) >>> 0;
      b0 = (b0 + b) >>> 0;
      c0 = (c0 + c) >>> 0;
      d0 = (d0 + d) >>> 0;
    }
    const digest = new Uint8Array(16);
    const digestView = new DataView(digest.buffer);
    digestView.setUint32(0, a0, true);
    digestView.setUint32(4, b0, true);
    digestView.setUint32(8, c0, true);
    digestView.setUint32(12, d0, true);
    let hex = '';
    for (let i = 0; i < 16; i += 1) hex += digest[i].toString(16).padStart(2, '0');
    return hex;
  }

  // Unity hashes the page URL (no trailing slash) to isolate persistent data
  // per hosted game; e.g. https://user.github.io/WebGOI -> /idbfs/<md5>.
  function computedSavePrefix() {
    const pageKey = `${window.location.origin}${window.location.pathname}`.replace(/\/+$/, '');
    return `/idbfs/${md5Hex(pageKey)}`;
  }

  // Prefer the directory the game already created; fall back to the computed
  // hash when the database is empty (e.g. IndexedDB was cleared but the
  // localStorage save survived).
  function pickSavePrefix(keys) {
    const computed = computedSavePrefix();
    const found = [];
    for (const key of keys) {
      if (typeof key !== 'string') continue;
      const match = key.match(/^(\/idbfs\/[0-9a-f]{32})\/PlayerPrefs$/);
      if (match && !found.includes(match[1])) found.push(match[1]);
    }
    if (found.includes(computed)) return computed;
    return found.length > 0 ? found[0] : computed;
  }

  function decodePlayerPrefs(bytes) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const decoder = new TextDecoder('utf-8');
    if (bytes.length < 16 || decoder.decode(bytes.subarray(0, 8)) !== 'UnityPrf') {
      throw new Error('PlayerPrefs 형식을 인식할 수 없습니다.');
    }
    const header = bytes.slice(0, 16);
    const items = [];
    let offset = 16;
    while (offset < bytes.length) {
      const keyLength = bytes[offset];
      offset += 1;
      if (offset + keyLength > bytes.length) throw new Error('PlayerPrefs 키가 손상되었습니다.');
      const key = decoder.decode(bytes.subarray(offset, offset + keyLength));
      offset += keyLength;
      if (offset >= bytes.length) throw new Error('PlayerPrefs 값이 손상되었습니다.');
      const type = bytes[offset];
      offset += 1;
      if (type === UPP_INT) {
        if (offset + 4 > bytes.length) throw new Error('PlayerPrefs 정수 값이 손상되었습니다.');
        items.push({ key, type: 'int', value: view.getInt32(offset, true) });
        offset += 4;
      } else if (type === UPP_FLOAT) {
        if (offset + 4 > bytes.length) throw new Error('PlayerPrefs 실수 값이 손상되었습니다.');
        items.push({ key, type: 'float', value: view.getFloat32(offset, true) });
        offset += 4;
      } else if (type === UPP_LONG_STRING) {
        if (offset + 4 > bytes.length) throw new Error('PlayerPrefs 문자열 길이가 손상되었습니다.');
        const length = view.getUint32(offset, true);
        offset += 4;
        if (offset + length > bytes.length) throw new Error('PlayerPrefs 문자열이 손상되었습니다.');
        items.push({ key, type: 'str', value: decoder.decode(bytes.subarray(offset, offset + length)) });
        offset += length;
      } else if (type < UPP_LONG_STRING) {
        if (offset + type > bytes.length) throw new Error('PlayerPrefs 문자열이 손상되었습니다.');
        items.push({ key, type: 'str', value: decoder.decode(bytes.subarray(offset, offset + type)) });
        offset += type;
      } else {
        throw new Error(`지원하지 않는 PlayerPrefs 값 형식입니다 (0x${type.toString(16)}).`);
      }
    }
    return { header, items };
  }

  function encodePlayerPrefs(header, items) {
    const encoder = new TextEncoder();
    const chunks = [Uint8Array.from(header)];
    const pushNumber = (setter, value) => {
      const bytes = new Uint8Array(4);
      new DataView(bytes.buffer)[setter](0, value, true);
      chunks.push(bytes);
    };
    for (const item of items) {
      const keyBytes = encoder.encode(item.key);
      if (keyBytes.length > 255) throw new Error('PlayerPrefs 키가 너무 깁니다.');
      chunks.push(Uint8Array.of(keyBytes.length), keyBytes);
      if (item.type === 'int') {
        chunks.push(Uint8Array.of(UPP_INT));
        pushNumber('setInt32', item.value | 0);
      } else if (item.type === 'float') {
        chunks.push(Uint8Array.of(UPP_FLOAT));
        pushNumber('setFloat32', item.value);
      } else {
        const valueBytes = encoder.encode(item.value);
        if (valueBytes.length < UPP_LONG_STRING) {
          chunks.push(Uint8Array.of(valueBytes.length));
        } else {
          chunks.push(Uint8Array.of(UPP_LONG_STRING));
          pushNumber('setUint32', valueBytes.length);
        }
        chunks.push(valueBytes);
      }
    }
    let total = 0;
    for (const chunk of chunks) total += chunk.length;
    const output = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      output.set(chunk, offset);
      offset += chunk.length;
    }
    return output;
  }

  function upsertPref(items, key, type, value) {
    const existing = items.find((item) => item.key === key);
    if (existing) {
      existing.type = type;
      existing.value = value;
    } else {
      items.push({ key, type, value });
    }
  }

  function toUint8Array(value) {
    if (value instanceof Uint8Array) return value;
    if (value instanceof ArrayBuffer) return new Uint8Array(value);
    if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    if (Array.isArray(value)) return Uint8Array.from(value);
    throw new Error('PlayerPrefs 데이터 형식을 인식할 수 없습니다.');
  }

  function openIdbfsForWrite() {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(SAVE_DB_NAME);
      request.onerror = () => reject(request.error);
      request.onupgradeneeded = () => {
        // The game has not booted on this browser yet: create the schema
        // Emscripten's IDBFS expects (Unity bumps the DB version later).
        if (!request.result.objectStoreNames.contains('FILE_DATA')) request.result.createObjectStore('FILE_DATA');
      };
      request.onsuccess = () => resolve(request.result);
    });
  }

  async function applyStoredSaveToPrefs() {
    const stored = loadStoredSave();
    if (!stored) return;
    let db = null;
    try {
      db = await openIdbfsForWrite();
      const tx = db.transaction('FILE_DATA', 'readwrite');
      const store = tx.objectStore('FILE_DATA');
      const keys = await idbRequest(store.getAllKeys());
      const savePrefix = pickSavePrefix(keys);
      const prefsKey = `${savePrefix}/PlayerPrefs`;
      const record = await idbRequest(store.get(prefsKey));
      const prefs = record && record.contents ? decodePlayerPrefs(toUint8Array(record.contents)) : { header: DEFAULT_UPP_HEADER.slice(), items: [] };
      upsertPref(prefs.items, 'SaveGame0', 'str', stored.xml);
      upsertPref(prefs.items, 'SaveGame1', 'str', stored.xml);
      upsertPref(prefs.items, 'NumSaves', 'int', stored.saveNum);
      const bytes = encodePlayerPrefs(prefs.header, prefs.items);
      const now = new Date();
      if (!record) {
        // Emscripten's IDBFS reconcile() calls timestamp.getTime(): new records
        // must carry a Date (file records written by IDBFS already do).
        const dirRecord = await idbRequest(store.get(savePrefix));
        if (!dirRecord) store.put({ timestamp: now, mode: DIR_MODE }, savePrefix);
      }
      store.put({ timestamp: record && record.timestamp ? record.timestamp : now, mode: FILE_MODE, contents: bytes }, prefsKey);
      await new Promise((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error('세이브 복원 트랜잭션이 중단되었습니다.'));
      });
      console.info(`[GOI] 저장된 세이브를 게임에 복원했습니다 (save #${stored.saveNum}).`);
    } catch (err) {
      console.warn('[GOI] 저장된 세이브를 게임 데이터에 적용하지 못했습니다.', err);
    } finally {
      if (db) db.close();
    }
  }

  /* ------------------------------------------------------------------ */
  /* Unity startup                                                       */
  /* ------------------------------------------------------------------ */

  function loadScriptOnce(src) {
    return new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = src;
      script.async = true;
      script.dataset.goiLoader = '1';
      script.onload = () => resolve();
      script.onerror = () => reject(new Error('Unity 로더 스크립트를 불러오지 못했습니다. 새로고침 후 다시 시도해 주세요.'));
      document.head.appendChild(script);
    });
  }

  async function startUnity(dataUrl, wasmUrl) {
    await loadScriptOnce(new URL('Build/GettingOverIt.loader.js', document.baseURI).href);
    if (typeof window.createUnityInstance !== 'function') {
      throw new Error('Unity 로더를 초기화하지 못했습니다.');
    }
    const config = {
      dataUrl,
      frameworkUrl: new URL('Build/GettingOverIt.framework.js', document.baseURI).href,
      codeUrl: wasmUrl,
      streamingAssetsUrl: new URL('StreamingAssets/', document.baseURI).href,
      companyName: 'Bennett Foddy',
      productName: 'Getting Over It',
      productVersion: '1.7',
      // Caching is handled by our OPFS store; keep Unity's own IndexedDB cache
      // off so the payload is not duplicated (and blob URLs stay uncached).
      cacheControl: () => 'no-store',
      // Persist PlayerPrefs / save files automatically whenever they change.
      autoSyncPersistentDataPath: true,
      showBanner: (message, type) => {
        const text = String(message == null ? '' : message);
        if (type === 'error') {
          console.error(`[Unity] ${text}`);
          showToast(text, 8000);
        } else {
          console.warn(`[Unity] ${text}`);
        }
      },
    };
    return window.createUnityInstance(ui.canvas, config, renderEngineProgress);
  }

  function onGameReady(unity) {
    state.unity = unity;
    state.phase = 'running';
    // Local diagnostics hook (not exposed on the public site).
    if (location.hostname === '127.0.0.1' || location.hostname === 'localhost') {
      window.__goiState = state;
    }
    for (const url of state.blobUrls) {
      try {
        URL.revokeObjectURL(url);
      } catch (err) {
        /* noop */
      }
    }
    state.blobUrls = [];
    document.body.classList.add('is-ready');
    ui.loader.setAttribute('aria-hidden', 'true');
    ui.loader.hideTimer = window.setTimeout(() => {
      if (state.phase === 'running') ui.loader.hidden = true;
    }, 750);
    ui.hud.hidden = false;
    ui.clickHint.hidden = false;
    ui.clickHintTitle.textContent = '화면을 클릭하면 시작됩니다';
    ui.clickHintSub.innerHTML = '마우스로 망치를 움직입니다 · <kbd>Esc</kbd> 로 마우스 잠금 해제';
    ui.clickHintTip.hidden = false;
    try {
      ui.canvas.focus({ preventScroll: true });
    } catch (err) {
      /* noop */
    }
    console.info('[GOI] 게임 준비 완료');
  }

  /* ------------------------------------------------------------------ */
  /* Boot sequence                                                       */
  /* ------------------------------------------------------------------ */

  async function boot() {
    if (!detectWebGL2()) {
      showError('이 브라우저 또는 그래픽 드라이버에서 WebGL 2를 사용할 수 없습니다. 하드웨어 가속이 켜진 최신 Chrome · Edge · Firefox 데스크톱 브라우저에서 열어 주세요.');
      return;
    }

    try {
      setPhase('checking', '저장된 게임 데이터 확인 중…', '브라우저 저장소(OPFS)에 이전에 받아 둔 게임 데이터가 있는지 확인하고 있습니다.');
      setBar(0, { indeterminate: true });
      ui.statPercent.textContent = '';
      ui.statDetail.textContent = '브라우저 저장소 확인 중';

      state.opfsDir = await openOpfsStore();
      if (!state.opfsDir) {
        throw new Error('이 브라우저에서는 로컬 저장소(OPFS)를 사용할 수 없습니다. 시크릿/개인 정보 보호 창이 아닌 일반 창에서 최신 Chrome · Edge · Firefox로 열어 주세요.');
      }
      if (navigator.storage && navigator.storage.persist) {
        navigator.storage.persist().catch(() => {});
      }

      let dataFile;
      let wasmFile;
      const existing = await getExistingBuild();
      if (existing) {
        ({ dataFile, wasmFile } = existing);
        setPhase('cache', '저장된 게임 데이터 사용 중…', '이전에 내려받아 브라우저 저장소에 보관된 데이터를 사용합니다. 네트워크 다운로드가 필요 없습니다.');
        setBar(100);
        ui.statPercent.textContent = '100%';
        ui.statDetail.textContent = `${formatBytes(TOTAL_BYTES)} · 저장소에서 불러옴`;
      } else {
        ({ dataFile, wasmFile } = await downloadAndMergeToOpfs());
      }

      // Restore bridge-saved progress into the game's PlayerPrefs file before
      // Unity's IDBFS mount reads it during startup.
      await applyStoredSaveToPrefs();

      // File-backed blob URLs let Unity read the OPFS files without keeping a
      // second 660 MB copy of the payload in JavaScript memory.
      const dataUrl = URL.createObjectURL(dataFile);
      const wasmUrl = URL.createObjectURL(wasmFile);
      state.blobUrls.push(dataUrl, wasmUrl);
      dataFile = null;
      wasmFile = null;

      setPhase(
        'init',
        '게임 엔진 초기화 중…',
        '데이터를 메모리에 올리고 WASM을 컴파일합니다. 이 단계에서 수십 초 정도 걸릴 수 있습니다.',
      );
      renderEngineProgress(0);
      const unity = await startUnity(dataUrl, wasmUrl);
      onGameReady(unity);
    } catch (err) {
      console.error('[GOI] 게임을 불러오지 못했습니다.', err);
      const message = describeError(err) || '알 수 없는 오류가 발생했습니다.';
      const spaceHint =
        err && (err.quota || isQuotaError(err) || /quota|space|memory|allocat/i.test(message))
          ? ' 브라우저 저장 공간 또는 메모리가 부족할 수 있습니다. 다른 탭을 닫거나 브라우저 저장공간을 확인해 주세요.'
          : '';
      showError(`${message}${spaceHint}`);
    }
  }

  /* ------------------------------------------------------------------ */
  /* Data modal: save reset & cache clearing                             */
  /* ------------------------------------------------------------------ */

  const armedTimers = new WeakMap();

  function disarmButton(button) {
    const timer = armedTimers.get(button);
    if (timer) window.clearTimeout(timer);
    armedTimers.delete(button);
    button.classList.remove('is-armed');
    if (button.dataset.label) {
      button.textContent = button.dataset.label;
      delete button.dataset.label;
    }
  }

  function setModalNote(text, alert = false) {
    ui.modalNote.textContent = text;
    ui.modalNote.classList.toggle('is-alert', alert);
  }

  function resetArmed() {
    disarmButton(ui.btnResetSave);
    disarmButton(ui.btnClearCache);
    setModalNote('초기화/삭제 버튼은 한 번 더 눌러야 실행됩니다.');
  }

  function idbRequest(request) {
    return new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  function openIdb(name) {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(name);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
      request.onblocked = () => reject(new Error('IndexedDB가 다른 탭에서 사용 중입니다.'));
    });
  }

  async function clearGameSaves() {
    removeStoredSave();
    if (indexedDB.databases) {
      const dbs = await indexedDB.databases();
      if (!dbs.some((db) => db.name === SAVE_DB_NAME)) return; // nothing saved yet
    }
    const db = await openIdb(SAVE_DB_NAME);
    try {
      if (!db.objectStoreNames.contains('FILE_DATA')) return;
      const tx = db.transaction('FILE_DATA', 'readwrite');
      const store = tx.objectStore('FILE_DATA');
      const keys = await idbRequest(store.getAllKeys());
      const savePrefix = pickSavePrefix(keys);
      const ours = keys.filter((key) => typeof key === 'string' && (key === savePrefix || key.startsWith(`${savePrefix}/`)));
      for (const key of ours) store.delete(key);
      await new Promise((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error('저장 데이터 삭제가 중단되었습니다.'));
      });
    } finally {
      db.close();
    }
  }

  async function clearDownloadCache() {
    if (navigator.storage && typeof navigator.storage.getDirectory === 'function') {
      const root = await navigator.storage.getDirectory();
      for (const name of [STORE_DIR, ...LEGACY_STORE_DIRS]) {
        try {
          await root.removeEntry(name, { recursive: true });
        } catch (err) {
          if (!err || err.name !== 'NotFoundError') throw err;
        }
      }
    }
    state.opfsDir = null;
  }

  async function refreshStorageInfo() {
    const stored = loadStoredSave();
    if (stored) {
      const time = stored.updatedAt ? new Date(stored.updatedAt).toLocaleTimeString('ko-KR', { hour12: false }) : '';
      ui.saveStatus.textContent = time ? `자동 저장됨 · ${time}` : '자동 저장됨';
    } else {
      ui.saveStatus.textContent = '아직 저장된 진행 없음';
    }
    try {
      const existing = await getExistingBuild();
      ui.cacheStatus.textContent = existing ? `저장됨 · ${formatBytes(TOTAL_BYTES)}` : '비어 있음 (약 660 MB 재다운로드 필요)';
    } catch (err) {
      ui.cacheStatus.textContent = '확인할 수 없음';
    }
    try {
      if (navigator.storage && navigator.storage.estimate) {
        const estimate = await navigator.storage.estimate();
        ui.storageUsage.textContent = typeof estimate.usage === 'number' ? `약 ${formatBytes(estimate.usage)}` : '알 수 없음';
      } else {
        ui.storageUsage.textContent = '알 수 없음';
      }
    } catch (err) {
      ui.storageUsage.textContent = '알 수 없음';
    }
  }

  function openModal() {
    resetArmed();
    ui.modal.hidden = false;
    refreshStorageInfo();
    ui.btnResetSave.focus({ preventScroll: true });
  }

  function closeModal() {
    if (ui.modal.hidden) return;
    resetArmed();
    ui.modal.hidden = true;
  }

  function handleArmedClick(button, armedLabel, confirmNote, action) {
    if (armedTimers.has(button)) {
      disarmButton(button);
      action();
      return;
    }
    // Only one button can be armed at a time.
    for (const other of [ui.btnResetSave, ui.btnClearCache]) {
      if (other !== button) disarmButton(other);
    }
    button.dataset.label = button.textContent;
    button.textContent = armedLabel;
    button.classList.add('is-armed');
    setModalNote(confirmNote, true);
    armedTimers.set(
      button,
      window.setTimeout(() => {
        disarmButton(button);
        setModalNote('취소되었습니다. 초기화/삭제 버튼은 한 번 더 눌러야 실행됩니다.');
      }, 4000),
    );
  }

  function setModalBusy(busy) {
    ui.btnResetSave.disabled = busy;
    ui.btnClearCache.disabled = busy;
  }

  /* ------------------------------------------------------------------ */
  /* Event wiring                                                        */
  /* ------------------------------------------------------------------ */

  function bindUi() {
    installSaveHooks();
    ui.retryButton.addEventListener('click', () => window.location.reload());

    // Click hint: the click must reach the canvas (pointer-events: none), so
    // simply hide the hint when the player presses on the game surface.
    ui.canvas.addEventListener(
      'pointerdown',
      () => {
        if (state.phase === 'running') ui.clickHint.hidden = true;
      },
      true,
    );

    document.addEventListener('pointerlockchange', () => {
      if (state.phase !== 'running') return;
      const locked = document.pointerLockElement === ui.canvas;
      document.body.classList.toggle('is-locked', locked);
      if (locked) {
        state.lockSeen = true;
        ui.clickHint.hidden = true;
        closeModal();
      } else if (state.lockSeen) {
        ui.clickHintTitle.textContent = '화면을 클릭해 계속하세요';
        ui.clickHintSub.innerHTML = '마우스가 풀렸습니다 · <kbd>Esc</kbd> 로 언제든 잠금 해제';
        ui.clickHintTip.hidden = true;
        ui.clickHint.hidden = false;
      }
    });

    // HUD: fullscreen
    ui.btnFullscreen.addEventListener('click', async () => {
      try {
        if (document.fullscreenElement) await document.exitFullscreen();
        else await ui.stage.requestFullscreen();
      } catch (err) {
        showToast('전체 화면으로 전환하지 못했습니다.');
      }
    });
    document.addEventListener('fullscreenchange', () => {
      ui.btnFullscreenLabel.textContent = document.fullscreenElement ? '전체 화면 종료' : '전체 화면';
    });

    // HUD: data modal
    ui.btnData.addEventListener('click', openModal);
    ui.modal.addEventListener('click', (event) => {
      const target = event.target instanceof Element ? event.target.closest('[data-close]') : null;
      if (target) closeModal();
    });
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && !ui.modal.hidden) closeModal();
    });

    ui.btnResetSave.addEventListener('click', () => {
      handleArmedClick(
        ui.btnResetSave,
        '정말 초기화할까요?',
        '이 브라우저에 저장된 진행 상황과 언어·조작 설정이 모두 삭제됩니다. 계속하려면 버튼을 한 번 더 누르세요.',
        async () => {
          setModalBusy(true);
          setModalNote('저장 데이터를 삭제하는 중…', true);
          try {
            // Stop the player first so it cannot flush its in-memory prefs to
            // IndexedDB after we clear them.
            if (state.unity && typeof state.unity.Quit === 'function') {
              try {
                await state.unity.Quit();
              } catch (quitErr) {
                console.warn('[GOI] Unity 종료 중 오류', quitErr);
              }
            }
            state.phase = 'resetting';
            await clearGameSaves();
            setModalNote('저장 데이터를 삭제했습니다. 처음부터 다시 시작합니다…', true);
            window.setTimeout(() => window.location.reload(), 700);
          } catch (err) {
            console.error('[GOI] 저장 데이터 초기화 실패', err);
            setModalNote(`초기화하지 못했습니다: ${describeError(err)}`, true);
            setModalBusy(false);
          }
        },
      );
    });

    ui.btnClearCache.addEventListener('click', () => {
      handleArmedClick(
        ui.btnClearCache,
        '정말 삭제할까요?',
        '저장된 게임 데이터(약 660 MB)를 삭제합니다. 다음 접속 때 다시 내려받으며, 세이브는 유지됩니다.',
        async () => {
          setModalBusy(true);
          setModalNote('저장된 게임 데이터를 삭제하는 중…', true);
          try {
            await clearDownloadCache();
            setModalNote('삭제를 완료했습니다. 페이지를 새로고침합니다…', true);
            window.setTimeout(() => window.location.reload(), 700);
          } catch (err) {
            console.error('[GOI] 게임 데이터 삭제 실패', err);
            setModalNote(`삭제하지 못했습니다: ${describeError(err)}`, true);
            setModalBusy(false);
          }
        },
      );
    });

    // Touch-only devices get a gentle notice (the WebGL build expects a mouse).
    if (window.matchMedia && window.matchMedia('(hover: none) and (pointer: coarse)').matches) {
      ui.mobileNote.hidden = false;
    }
  }

  bindUi();
  boot();
})();
