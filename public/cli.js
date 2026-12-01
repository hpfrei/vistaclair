(function () {
  const { sendWs, state, escHtml, askFormBuildHTML, askFormBind, showAlert, showConfirm } = window.dashboard;
  const tabStrip = document.getElementById('cliTabStrip');
  const tabNewBtn = document.getElementById('cliTabNew');
  const container = document.getElementById('cliContainer');
  const sessionsView = document.getElementById('cliSessions');
  const settingsModal = document.getElementById('cliSettingsModal');

  const tabs = new Map();
  // null while the Sessions tab shows (cards of every saved session).
  let activeTabId = null;
  const SC = window.sessionCards;
  let _turnBtn = null, _lockBtn = null, _turnView = null, _turnWatch = null;   // see "Your turn" below
  let _turn = { total: 0, byRun: {}, locks: 0 };
  let _savedData = null;          // { sessions, runs } from cli:savedSessions
  let _sessionsPinned = false;    // picked by the user: a tab-list sync leaves it
  let _sessionsReqTimer = null;
  let _sessionsHtml = '';
  const _selectedSaved = new Set();   // Sessions tab multiselect: saved session ids
  const _selectedRuns = new Set();    // ... and run ids (a run card is one selectable unit)
  // The batch delete in flight (module state: it outlives every re-render):
  // { ids: Set, runIds: Set, timer } until cli:deleteSavedSessionsDone or the timeout.
  let _removing = null;
  const REMOVING_TIMEOUT_MS = 60000;
  // askId -> { overlayEl, tabId, expired, expire(info), setLateBusy(busy) }:
  // an expired one (its tool call ended) stays until sent as a message or discarded.
  const pendingAskOverlays = new Map();
  // Answers sent and not yet confirmed: toolUseId -> { askId, forms, meta, answer,
  // files }, so a refused one (ask:answerError) shows its form again.
  const _sentAnswers = new Map();
  let _askCascade = 0;
  const _scrollbackLoaded = new Set();
  const _pendingRemoval = new Map();

  // Intent for a new tab, keyed by the correlation id sent with cli:newTab. The
  // server echoes reqId back, so two rapid requests can never claim each other's
  // cwd/settings the way a single shared slot or a positional queue could.
  const _pendingNewTabs = new Map();
  let _reqSeq = 0;

  // A tab is an xterm terminal ('cli') or an Agent SDK panel ('sdk'). A
  // remote session (external: true, settings.externalHost) is an SDK tab.
  const kindOf = (t) => (t?.kind === 'sdk' || t?.settings?.engine === 'sdk' || t?.external === true) ? 'sdk' : 'cli';
  const isSdk = (tab) => tab?.kind === 'sdk';

  // The strip, the shown tab and moving a tab to a desk window are TabHost's
  // (public/tab-host.js); this module keeps the CLI parts. A tab's key is
  // what survives a reboot: its session name, else its sessId; until the
  // server has said either, a temporary `tab:<tabId>` (not movable to a desk).
  const keyOf = (tabId, tab) => tab?.settings?.name || tab?.sessId || `tab:${tabId}`;
  const tabIdOfKey = (key) => { for (const [id, t] of tabs) if (t.key === key) return id; return null; };
  const tabHost = window.createTabHost({
    kind: 'cli', label: 'CLI', icon: '\u2328', homeView: 'claude',
    stripEl: tabStrip, beforeEl: tabNewBtn, contentEl: container,
    reopen: (key) => reopenByKey(key),
    canMove: (key) => !key.startsWith('tab:'),
    extraMenuItems: (key) => { const id = tabIdOfKey(key); return id ? cliMenuItems(id) : []; },
    decorate: (key, btn, label) => { const id = tabIdOfKey(key); if (id) decorateTab(id, btn, label); },
    // The shown tab left for a desk (or was clicked): the CLI way to show one.
    onSelect: (key) => { const id = key == null ? null : tabIdOfKey(key); if (id) switchTab(id); else showSessions(false); },
    afterRender: () => updateStreamingState(),
  });
  // Called when a tab's wrap is shown or hidden, at home or on a desk.
  function onTabShown(tabId, v) {
    const tab = tabs.get(tabId);
    if (!tab) return;
    tab._shown = v;
    if (isSdk(tab)) { window.sdkPanel?.setShown?.(tabId, v); return; }
    if (!v) return;
    if (!_scrollbackLoaded.has(tabId)) {
      _scrollbackLoaded.add(tabId);
      sendWs({ type: 'cli:requestScrollback', tabId });
    }
    setTimeout(() => { if (tab._shown) try { tab.fitAddon.fit(); } catch {} }, 50);
  }
  function focusTab(tabId) {
    const tab = tabs.get(tabId);
    // Focusing xterm's hidden textarea would raise the soft keyboard on
    // every tab switch; phones type through the composer instead.
    if (!tab || window.dashboard.isPhone?.()) return;
    if (isSdk(tab)) window.sdkPanel?.focus?.(tabId);
    else try { tab.terminal.focus(); } catch {}
  }
  // The tab's content for TabHost (the content contract in tab-host.js).
  function addToHost(tabId, tab) {
    let key = keyOf(tabId, tab);
    if (tabHost.has(key)) key = `tab:${tabId}`;
    tab.key = key;
    tabHost.add({
      key, title: computeTabLabel(tabId), root: tab.wrap,
      setShown: (v) => onTabShown(tabId, v),
      destroy: () => _disposeTabView(tabId, tab),
      focus: () => focusTab(tabId),
      // The session settings, for code that pairs tabs of other kinds.
      meta: () => ({ settings: tab.settings || {} }),
    });
  }
  // Drop a tab's view (through the host: a desk window turns into a placeholder).
  function _dropTabView(tabId, tab) {
    if (tab.key && tabHost.has(tab.key) && tabHost.get(tab.key).root === tab.wrap) tabHost.remove(tab.key);
    else _disposeTabView(tabId, tab);
  }
  // Keys and titles follow the tab's metadata (a name or sessId that arrived).
  function syncHostKeys() {
    for (const [tabId, tab] of tabs) {
      if (!tab.key || !tabHost.has(tab.key)) continue;
      const want = keyOf(tabId, tab);
      if (want !== tab.key && !tabHost.has(want) && tabHost.rekey(tab.key, want)) tab.key = want;
      tabHost.update(tab.key, { title: computeTabLabel(tabId) });
    }
  }
  // The first tab shown in the strip itself (not on a desk).
  const firstHomeTabId = (list = Array.from(tabs.keys())) => list.find(id => !tabHost.isOnDesk(tabs.get(id)?.key)) || null;
  function _requestNewTab(intent) {
    const reqId = `req-${++_reqSeq}`;
    if (intent) _pendingNewTabs.set(reqId, intent);
    sendWs({ type: 'cli:newTab', reqId });
  }

  function _loadBootId() {
    try { return sessionStorage.getItem('cli-server-boot-id') || null; } catch { return null; }
  }
  function _saveBootId(id) {
    try { if (id) sessionStorage.setItem('cli-server-boot-id', id); } catch {}
  }

  function getTheme() {
    return { background: '#1a1a2e', foreground: '#e0e0e0', cursor: '#a0a0ff', selectionBackground: 'rgba(160,160,255,0.3)' };
  }

  function _blobToDataURL(blob) {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(r.result);
      r.onerror = reject;
      r.readAsDataURL(blob);
    });
  }

  function _fileToDataURL(file) {
    return _blobToDataURL(file);
  }

  async function handleClipboardPaste(tabId) {
    try {
      const text = await navigator.clipboard.readText();
      if (text) sendWs({ type: 'cli:input', tabId, data: text });
    } catch {}
  }

  function _setupDropOverlay(wrap, tabId) {
    let dragCounter = 0;
    let overlay = null;

    function showOverlay() {
      if (overlay) return;
      overlay = document.createElement('div');
      overlay.className = 'cli-drop-overlay';
      overlay.textContent = 'Drop files here to add their path to the message';
      wrap.appendChild(overlay);
    }

    function hideOverlay() {
      if (overlay) { overlay.remove(); overlay = null; }
    }

    wrap.addEventListener('dragenter', (e) => {
      e.preventDefault();
      dragCounter++;
      if (dragCounter === 1) showOverlay();
    }, true);

    wrap.addEventListener('dragover', (e) => {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
    }, true);

    wrap.addEventListener('dragleave', (e) => {
      e.preventDefault();
      dragCounter--;
      if (dragCounter <= 0) { dragCounter = 0; hideOverlay(); }
    }, true);

    wrap.addEventListener('drop', async (e) => {
      e.preventDefault();
      e.stopPropagation();
      dragCounter = 0;
      hideOverlay();
      const files = [...(e.dataTransfer.files || [])];
      if (files.length === 0 && e.dataTransfer.items) {
        for (const item of e.dataTransfer.items) {
          if (item.kind === 'file') {
            const f = item.getAsFile();
            if (f) files.push(f);
          }
        }
      }
      if (_mobileBar && window.VcInput) { _mobileBar.dropFiles(tabId, files); return; }
      for (const file of files) {
        const dataUrl = await _fileToDataURL(file);
        sendWs({ type: 'cli:uploadFile', tabId, data: dataUrl, filename: file.name });
      }
    }, true);
  }

  // ---- Phone bar: key row + composer + "new output" pill -----------------
  // Soft keyboards autocorrect and swallow control keys, so on a phone the
  // terminal is read-only-by-default and input goes through a composer that
  // sends whole lines. The key row covers what a TUI needs beyond text:
  // Esc, Tab, Shift-Tab, arrows, Ctrl-C, Enter, y/n. Built only at phone
  // width (mobile.css hides it elsewhere); all through the same cli:input.
  const _mobileBar = (() => {
    const view = document.getElementById('view-claude');
    if (!view) return null;
    const FONT_KEY = 'cliMobileFontSize';
    let fontSize = Math.min(20, Math.max(9, parseInt(localStorage.getItem(FONT_KEY), 10) || 12));

    const bar = document.createElement('div');
    bar.className = 'mobile-cli-bar';
    bar.innerHTML = `
      <button class="mobile-cli-pill hidden" type="button">↓ new output</button>
      <div class="mobile-cli-keys">
        <button type="button" data-seq="">Esc</button>
        <button type="button" data-seq="\t">Tab</button>
        <button type="button" data-seq="[Z">⇧Tab</button>
        <button type="button" data-seq="[A">↑</button>
        <button type="button" data-seq="[B">↓</button>
        <button type="button" data-seq="\r">↵</button>
        <button type="button" data-seq="" class="is-danger">^C</button>
        <button type="button" data-seq="y">y</button>
        <button type="button" data-seq="n">n</button>
        <span class="mobile-cli-keys-sep"></span>
        <button type="button" data-font="-1">A−</button>
        <button type="button" data-font="1">A+</button>
      </div>
      <div class="mobile-cli-note hidden"></div>
      <div class="mobile-cli-compose">
        <textarea rows="1" placeholder="Type a message… (drop files here for their path)" autocapitalize="off" autocorrect="off" spellcheck="false"></textarea>
        <button type="button" class="mobile-cli-attach" aria-label="Attach files" title="Attach files (or drop them): their paths are added to the message">📎</button>
        <button type="button" class="mobile-cli-mic" aria-label="Voice input">🎤</button>
        <button type="button" class="mobile-cli-send" aria-label="Send">➤</button>
        <input type="file" class="mobile-cli-file" multiple hidden>
      </div>`;
    view.appendChild(bar);

    const pill = bar.querySelector('.mobile-cli-pill');
    const input = bar.querySelector('textarea');
    const sendBtn = bar.querySelector('.mobile-cli-send');
    const note = bar.querySelector('.mobile-cli-note');
    const say = (text, bad) => {
      note.textContent = text || '';
      note.classList.toggle('hidden', !text);
      note.classList.toggle('bad', !!bad);
    };
    const active = () => tabs.get(activeTabId);
    const atBottom = t => t.buffer.active.viewportY >= t.buffer.active.baseY;

    // SDK tabs have their own composer (the bar is hidden for them); every
    // terminal call here is for xterm tabs only.
    function sendSeq(seq) {
      const tab = active();
      if (!tab?.terminal) return;
      sendWs({ type: 'cli:claim', tabId: activeTabId, cols: tab.terminal.cols, rows: tab.terminal.rows });
      sendWs({ type: 'cli:input', tabId: activeTabId, data: seq });
      tab.terminal.scrollToBottom();
    }
    function submit() {
      const text = input.value.replace(/\r?\n$/, '');
      if (!text.trim() || !active()?.terminal) return;
      // Text first, Enter a beat later — the way a paste-then-Enter lands,
      // so a multi-line message is not submitted at its first newline.
      sendSeq(text.replace(/\n/g, '\r'));
      setTimeout(() => sendSeq('\r'), 60);
      input.value = '';
      input.style.height = '';
      input.focus();
    }

    bar.querySelector('.mobile-cli-keys').addEventListener('click', e => {
      const b = e.target.closest('button');
      if (!b) return;
      if (b.dataset.seq != null) { sendSeq(b.dataset.seq); return; }
      if (b.dataset.font) {
        fontSize = Math.min(20, Math.max(9, fontSize + Number(b.dataset.font)));
        localStorage.setItem(FONT_KEY, String(fontSize));
        for (const tab of tabs.values()) if (tab.terminal) tab.terminal.options.fontSize = fontSize;
        const tab = active();
        if (tab?.fitAddon) try { tab.fitAddon.fit(); } catch {}
      }
    });
    sendBtn.addEventListener('click', submit);
    // Voice: the transcript lands in the textarea for editing, never sent.
    window.VcInput?.mountMic(bar.querySelector('.mobile-cli-mic'), { input, say, idle: '🎤' });
    // Files dropped on the terminal or on this bar: uploaded to the tab's
    // uploads folder, their paths (quoted as a terminal drop writes them)
    // inserted into the textarea at the cursor for the owner to send.
    // The one path for a drop and for the 📎 picker.
    async function dropFiles(tabId, files) {
      say('');
      const { paths, errors } = await window.VcAttach.uploadFiles(files, {
        upload: (file) => window.VcInput.upload(file, { tab: tabId }),
        onStart: (file) => say(`Uploading ${file.name}…`),
      });
      say(errors.join(' · '), errors.length > 0);
      if (!paths.length) return;
      const at = input.selectionStart ?? input.value.length;
      const out = window.VcAttach.insertAtCursor(input.value, at, input.selectionEnd ?? at, paths.map(window.VcAttach.quotePath).join(' '));
      input.value = out.value;
      input.setSelectionRange(out.caret, out.caret);
      input.dispatchEvent(new Event('input'));
      input.focus();
    }
    const picker = bar.querySelector('.mobile-cli-file');
    bar.querySelector('.mobile-cli-attach').addEventListener('click', () => picker.click());
    picker.addEventListener('change', () => {
      const files = [...picker.files];
      picker.value = '';
      if (files.length && activeTabId) dropFiles(activeTabId, files);
    });
    const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
    bar.addEventListener('dragover', e => { if (hasFiles(e)) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; } });
    bar.addEventListener('drop', e => {
      if (!hasFiles(e) || !activeTabId) return;
      e.preventDefault();
      dropFiles(activeTabId, [...(e.dataTransfer.files || [])]);
    });
    input.addEventListener('keydown', e => {
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submit(); }
    });
    // Grow with the text, up to a few lines.
    input.addEventListener('input', () => {
      input.style.height = '';
      input.style.height = Math.min(input.scrollHeight, 120) + 'px';
    });
    pill.addEventListener('click', () => {
      const tab = active();
      if (tab?.terminal) tab.terminal.scrollToBottom();
      pill.classList.add('hidden');
    });

    // The pill shows when output lands while the viewer is scrolled up
    // (reading history); scrolling back to the bottom clears it.
    function onOutput(tab) {
      if (!tab?.terminal || !window.dashboard.isPhone?.()) return;
      // write() is async; look once the buffer has the new lines.
      requestAnimationFrame(() => {
        if (tab !== active()) return;
        pill.classList.toggle('hidden', atBottom(tab.terminal));
      });
    }
    function onTabChange(tab) {
      pill.classList.add('hidden');
      view.classList.toggle('sdk-tab-active', isSdk(tab));
      view.classList.toggle('cli-sessions-active', !tab);
      if (tab?.terminal && !tab._mobileScrollHooked) {
        tab._mobileScrollHooked = true;
        tab.terminal.onScroll(() => { if (atBottom(tab.terminal)) pill.classList.add('hidden'); });
      }
    }
    return { onOutput, onTabChange, dropFiles, fontSize: () => (window.dashboard.isPhone?.() ? fontSize : 14) };
  })();

  function createTab(tabId, kind = 'cli', init) {
    if (kind === 'sdk') return createSdkTab(tabId, init);
    const wrap = document.createElement('div');
    wrap.className = 'cli-terminal-wrap';
    wrap.style.display = 'none';

    const terminal = new Terminal({
      cursorBlink: true,
      fontSize: _mobileBar?.fontSize() ?? 14,
      fontFamily: '"Cascadia Code", Menlo, Monaco, "Courier New", monospace',
      theme: getTheme(),
      convertEol: true,
      scrollback: 10000,
      allowProposedApi: true,
    });

    const fitAddon = new FitAddon.FitAddon();
    terminal.loadAddon(fitAddon);
    try { terminal.loadAddon(new WebLinksAddon.WebLinksAddon()); } catch {}

    terminal.open(wrap);

    terminal.attachCustomKeyEventHandler(ev => {
      if (ev.type === 'keydown' && ev.key === 'v' && (ev.ctrlKey || ev.metaKey) && !ev.shiftKey) {
        handleClipboardPaste(tabId);
        return false;
      }
      return true;
    });

    wrap.addEventListener('paste', async (e) => {
      const items = e.clipboardData?.items;
      if (items) {
        for (const item of items) {
          if (item.type.startsWith('image/')) {
            e.preventDefault();
            e.stopPropagation();
            const blob = item.getAsFile();
            if (blob) {
              const dataUrl = await _blobToDataURL(blob);
              const ext = item.type === 'image/jpeg' ? '.jpg' : '.png';
              const filename = `paste-${Date.now()}${ext}`;
              sendWs({ type: 'cli:uploadFile', tabId, data: dataUrl, filename });
            }
            return;
          }
        }
      }
    }, true);

    terminal.onData(data => {
      sendWs({ type: 'cli:input', tabId, data });
    });

    terminal.onResize(({ cols, rows }) => {
      sendWs({ type: 'cli:resize', tabId, cols, rows });
    });
    // The server only honours resizes from the viewer that owns the session
    // (the last one to type). Tapping into the terminal claims it, so a phone
    // that has not typed yet still gets the PTY reflowed to its width.
    wrap.addEventListener('pointerdown', () => {
      sendWs({ type: 'cli:claim', tabId, cols: terminal.cols, rows: terminal.rows });
    });

    _setupDropOverlay(wrap, tabId);

    const tab = { kind: 'cli', terminal, fitAddon, wrap, cwd: null, title: null, settings: {}, status: 'idle', ...init };
    tabs.set(tabId, tab);

    addToHost(tabId, tab);

    // Refit whenever it is shown and changes size: the active tab here, or
    // a window on a desk.
    const ro = new ResizeObserver(() => {
      if (tab._shown && wrap.offsetWidth > 0) {
        try { fitAddon.fit(); } catch {}
      }
    });
    ro.observe(wrap);
    tab._resizeObserver = ro;

    return tab;
  }

  // An Agent SDK tab: no terminal, no PTY size, no scrollback. sdk-panel.js
  // renders its areas into the wrap; the tab keeps the same registry fields so
  // the strip, the menus and the Inspector treat it like any other tab.
  function createSdkTab(tabId, init) {
    const wrap = document.createElement('div');
    wrap.className = 'cli-terminal-wrap cli-sdk-wrap';
    wrap.style.display = 'none';
    const tab = { kind: 'sdk', terminal: null, fitAddon: null, wrap, cwd: null, title: null, settings: {}, status: 'idle', ...init };
    tabs.set(tabId, tab);
    window.sdkPanel?.mount(tabId, wrap);
    addToHost(tabId, tab);
    return tab;
  }

  function sdkInfo(tab) {
    return { sessId: tab.sessId, title: tab.title, cwd: tab.cwd, settings: tab.settings, status: tab.status, pausing: tab.pausing === true, state: tab.sdkState, costUsd: tab.costUsd };
  }

  // Drop a tab's view without telling the server or the Inspector.
  function _disposeTabView(tabId, tab) {
    if (isSdk(tab)) window.sdkPanel?.unmount(tabId);
    else try { tab.terminal?.dispose(); } catch {}
    tab._resizeObserver?.disconnect();
    tab.wrap?.remove();
  }

  // The tab with this id, of this kind. A tab first created as a terminal
  // (before the server said what it is) is rebuilt as the right view.
  // `init`: what is already known of a new tab (its key comes from it).
  function ensureTab(tabId, kind, init) {
    const tab = tabs.get(tabId);
    if (tab && (!kind || tab.kind === kind)) return tab;
    if (tab) {
      _dropTabView(tabId, tab);
      tabs.delete(tabId);
      _scrollbackLoaded.delete(tabId);
      const keep = {};
      for (const k of ['cwd', 'title', 'settings', 'status', 'pausing', 'instanceId', 'sessId', 'autoMemory']) {
        if (tab[k] !== undefined) keep[k] = tab[k];
      }
      const fresh = createTab(tabId, kind, keep);
      if (isSdk(fresh)) window.sdkPanel?.update(tabId, sdkInfo(fresh));
      if (activeTabId === tabId) switchTab(tabId);
      return fresh;
    }
    return createTab(tabId, kind || 'cli', init);
  }

  // Show a tab. One on a desk is shown in its window (TabHost.select); the
  // host shows this one and hides every other home tab, never a desk's.
  function switchTab(tabId) {
    const tab = tabs.get(tabId);
    if (tab?.key && tabHost.isOnDesk(tab.key)) { tabHost.select(tab.key); return; }
    activeTabId = tabId;
    _sessionsPinned = false;
    if (sessionsView) sessionsView.style.display = 'none';
    tabHost.activate(tab?.key ?? null);
    renderTabStrip();
    if (tab) {
      if (!isSdk(tab)) setTimeout(() => { try { tab.fitAddon.fit(); } catch {} }, 50);
      setTimeout(() => { if (activeTabId === tabId) focusTab(tabId); }, 50);
      _mobileBar?.onTabChange(tab);
    }
  }

  // Display label for a tab. The server assigns every session a title at spawn
  // time (cwd basename, `-2`/`-3` suffixed against live siblings) and persists
  // it against the sessId, so the label is stable for the life of the session
  // and is reclaimed verbatim when the session is resumed after a restart. The
  // fallbacks only apply before the first spawn has reported back.
  function computeTabLabel(tabId) {
    const tab = tabs.get(tabId);
    if (tab?.title) return tab.title;
    if (!tab?.cwd) return tabId;
    const parts = tab.cwd.replace(/\/+$/, '').split('/');
    return parts[parts.length - 1] || tab.cwd;
  }

  function renderTabStrip() {
    if (!tabStrip) return;
    tabStrip.querySelectorAll('.cli-sessions-tab').forEach(el => el.remove());

    // The Sessions tab: always first, no close button.
    const home = document.createElement('button');
    home.className = 'view-tab cli-sessions-tab' + (activeTabId === null ? ' active' : '');
    home.textContent = 'Sessions';
    home.title = 'Every saved session: resume, switch to or delete it';
    home.addEventListener('click', () => showSessions(true));
    tabStrip.insertBefore(home, tabStrip.firstChild);

    syncHostKeys();
    tabHost.render();
  }

  // One tab's button in the strip, as TabHost draws it: the CLI's label,
  // badges and buttons. The host adds the click, the right-click menu and,
  // for a tab on a desk, the dimmed look and the desk chip.
  function decorateTab(tabId, btn, label) {
    const tab = tabs.get(tabId);
    if (!tab) return;
    const hasPendingAsk = Array.from(pendingAskOverlays.values()).some(p => p.tabId === tabId && !p.expired);
    if (hasPendingAsk) btn.classList.add('has-pending-ask');
    btn.dataset.tabId = tabId;

    label.className = 'tab-host-label cli-tab-label';
    const isAppCli = tabId.startsWith('app-');
    // Orchestration role from the tab's stamp: a gear marks a worker.
    const orchRole = tab.settings?.orchestration?.role;
    const roleBadge = orchRole === 'worker' ? '⚙️ ' : '';
    label.textContent = roleBadge + (isAppCli ? '\u{1F528} ' : '') + computeTabLabel(tabId);
    // A session running on another machine (settings.externalHost).
    const hostLabel = window.remoteAsk?.hostBadgeLabel(tab.settings);
    if (hostLabel) label.appendChild(window.remoteAsk.remoteLabelEl(document, hostLabel, 'tab-ext-badge tab-remote-badge'));
    // An add-on's badge for this session (dashboard.setTabBadge).
    const extBadge = window.dashboard._tabBadgeEl(tab.settings?.name, 'cli-tab-ext-badge');
    if (extBadge) label.appendChild(extBadge);
    let clickTimer = null;
    label.addEventListener('click', (e) => {
      e.stopPropagation();
      if (tabHost.isOnDesk(tab.key)) { tabHost.select(tab.key); return; }
      if (activeTabId !== tabId) {
        switchTab(tabId);
        return;
      }
      if (clickTimer) return;
      clickTimer = setTimeout(() => {
        clickTimer = null;
        switchView('dashboard');
        const clickedTab = tabs.get(tabId);
        if (clickedTab?.instanceId) window.inspectorModule?.openSession?.(clickedTab.instanceId);
      }, 250);
    });

    // Model settings and pause sit on the tab only for a terminal tab; an
    // SDK tab has them in its own toolbar (sdk-panel.js).
    const sdkTab = isSdk(tab);

    // Model override / settings button
    const hasOverride = tab.settings &&
      tab.settings.modelMap && Object.values(tab.settings.modelMap).some(v => v);
    const settingsBtn = document.createElement('span');
    settingsBtn.className = 'cli-model-override-btn' + (hasOverride ? ' active' : '');
    settingsBtn.innerHTML = hasOverride
      ? '<svg width="16" height="16" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"><path d="M1 2l12 10M1 7h12M1 12l12-10"/></svg>'
      : '<svg width="16" height="16" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"><path d="M1 3h10m-2-2l2 2-2 2"/><path d="M1 7h10m-2-2l2 2-2 2"/><path d="M1 11h10m-2-2l2 2-2 2"/></svg>';
    settingsBtn.title = hasOverride ? 'Model override active — click to edit' : 'Model settings';
    settingsBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      openSettings(tabId);
    });
    if (!sdkTab) btn.appendChild(settingsBtn);

    // Pause: a plain tab pauses itself, an orchestrator its whole run; a
    // worker only through its orchestrator. While pausing, it offers
    // "Interrupt now" — a pause has no timeout.
    if (!sdkTab && tab.status === 'running' && orchRole !== 'worker') {
      const pauseBtn = document.createElement('span');
      pauseBtn.className = 'cli-model-override-btn cli-pause-btn' + (tab.pausing ? ' pausing' : '');
      pauseBtn.textContent = tab.pausing ? '⏹' : '⏸';
      pauseBtn.title = tab.pausing
        ? 'Pausing… (the session is writing its resume note). Click to interrupt now.'
        : orchRole === 'orchestrator'
          ? 'Pause the run: workers write their notes and close, then the orchestrator. Resume from the Sessions tab.'
          : 'Pause: the session finishes its step, writes its resume note and closes. Resume from the Sessions tab.';
      pauseBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (tab.pausing) {
          showConfirm('Interrupt now? The session stops mid-step and is saved as interrupted; its resume note may be missing.',
            { confirmLabel: 'Interrupt', danger: true })
            .then((ok) => { if (ok) sendWs({ type: 'cli:interrupt', tabId }); });
          return;
        }
        sendWs({ type: 'cli:pause', tabId });
      });
      btn.appendChild(pauseBtn);
    }
    if (tab.pausing) btn.classList.add('cli-tab-pausing');

    // Land: an isolated plain session's branch into its base, by the server.
    const wt = tab.settings?.worktree;
    if (wt && !wt.removed && !orchRole) {
      const landBtn = document.createElement('span');
      landBtn.className = 'cli-model-override-btn cli-land-btn';
      landBtn.textContent = '⤵';
      landBtn.title = `Land ${wt.branch} into ${wt.base} (rebase, check, merge --no-ff)` + (wt.lastLanding ? `\nLast: ${wt.lastLanding.text}` : '');
      landBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        sendWs({ type: 'cli:land', tabId });
      });
      btn.appendChild(landBtn);
    }

    const close = document.createElement('span');
    close.className = 'tab-close';
    close.textContent = '×';
    // Hover opens the close menu; click opens it too, for touch screens.
    close.addEventListener('mouseenter', () => showCloseMenu(tabId, close));
    close.addEventListener('mouseleave', scheduleCloseMenuClose);
    close.addEventListener('click', (e) => {
      e.stopPropagation();
      showCloseMenu(tabId, close);
    });
    btn.appendChild(close);
  }

  function removeTab(tabId) {
    // An expired ask stays: the owner may still send it as a message.
    dismissAskModalsForTab(tabId, { keepExpired: true });
    _scrollbackLoaded.delete(tabId);
    const tab = tabs.get(tabId);
    if (tab) {
      // Clear corresponding inspector instance (interactions + tab)
      if (tab.instanceId) {
        sendWs({ type: 'inspector:clearInstances', instanceIds: [tab.instanceId] });
      }
      _dropTabView(tabId, tab);
      tabs.delete(tabId);
      updateStreamingState();
    }
    if (activeTabId === tabId) {
      // The last tab still in the strip itself (one on a desk stays there).
      const next = firstHomeTabId(Array.from(tabs.keys()).reverse());
      if (next) switchTab(next);
      else showSessions(false);
    } else if (sessionsShown()) {
      renderTabStrip();
      requestSavedSessions();
    }
  }

  // Tab actions and badges registered or dropped: draw the strip again.
  window.dashboard._tabHooks.onChange(() => renderTabStrip());

  function closeTab(tabId, forget) {
    // Close and remove interaction on an orchestrator tab deletes its whole run
    // (the run card's Delete run), after one confirm naming the run and its
    // workers; cancel leaves the tab open. A refusal (a member mid-turn, a
    // dirty worktree) comes back as cli:actionResult and is asked again.
    const st = tabs.get(tabId)?.settings?.orchestration;
    if (forget && st?.role === 'orchestrator' && st.runId) { confirmDeleteRunTab(tabId, st.runId); return; }
    sendWs({ type: 'cli:closeTab', tabId, forget });
    // A run member may be refused (cli:closeRefused); the server's tab
    // list removes it once it is really closed.
    if (!tabs.get(tabId)?.settings?.orchestration) removeTab(tabId);
  }

  async function confirmDeleteRunTab(tabId, runId) {
    const run = (_savedData?.runs || []).find(r => r.runId === runId);
    const n = run?.workers?.total ?? run?.workerCount;
    const name = run?.title || run?.orchestrator || tabs.get(tabId)?.title || '';
    const ok = await showConfirm(`Delete run ${runId}${name && name !== runId ? ` ("${name}")` : ''} permanently?\n\n`
      + (n == null ? '' : `It has ${n} worker${n === 1 ? '' : 's'}. `)
      + 'This closes the orchestrator and every worker and removes the whole run.\n\n'
      + 'This is not a rollback: your code, commits and merged work are not touched.\n\n'
      + 'Removed: the conversation history of the orchestrator and every worker, their TODO/NOTES, '
      + "the run's session folder and its git worktrees. Unmerged branches are kept.\n\n"
      + 'This cannot be undone.', { confirmLabel: 'Delete run', danger: true });
    if (ok) sendWs({ type: 'cli:closeTab', tabId, forget: true, deleteRun: true });
  }

  // The CLI part of the tab's right-click menu (TabHost puts the desk items
  // first): what the × menu offers, add-on actions included.
  function cliMenuItems(tabId) {
    const items = [
      { label: 'Close', onClick: () => closeTab(tabId, false) },
      { label: 'Close and remove interaction', danger: true, onClick: () => closeTab(tabId, true) },
    ];
    const info = window.tabHookInfo(tabId, tabs.get(tabId));
    const ext = window.dashboard._tabHooks.actionsFor(info);
    if (ext.length) items.push({ divider: true });
    for (const action of ext) {
      items.push({ label: action.label, title: action.title || undefined, onClick: () => window.dashboard._tabHooks.runAction(action, info) });
    }
    return items;
  }

  // Reopen a closed tab by its key (a desk's placeholder): resume the newest
  // saved session with that name or sessId.
  let _savedWaiters = [];
  function reopenByKey(key) {
    const find = () => (_savedData?.sessions || [])
      .filter(x => x.settings?.name === key || x.id === key)
      .sort((a, b) => (Date.parse(b.savedAt) || b.savedAt || 0) - (Date.parse(a.savedAt) || a.savedAt || 0))[0] || null;
    const go = (sess) => { if (!sess) return false; resumeSaved(sess.id); return true; };
    const hit = find();
    if (hit) return Promise.resolve(go(hit));
    return new Promise((resolve) => {
      const t = setTimeout(() => { _savedWaiters = _savedWaiters.filter(w => w !== done); resolve(false); }, 5000);
      const done = () => { clearTimeout(t); resolve(go(find())); };
      _savedWaiters.push(done);
      sendWs({ type: 'cli:getSavedSessions' });
    });
  }

  // --- Tab × menu: close, or close and drop the session from the resume list ---
  let _closeMenuTimer = null;

  function showCloseMenu(tabId, anchor) {
    clearTimeout(_closeMenuTimer);
    const existing = document.getElementById('cliCloseMenu');
    if (existing?.dataset.tabId === tabId) return;
    closeCloseMenu();
    const menu = document.createElement('div');
    menu.className = 'cli-new-menu cli-close-menu';
    menu.id = 'cliCloseMenu';
    menu.dataset.tabId = tabId;

    const addItem = (text, forget) => {
      const item = document.createElement('div');
      item.className = 'cli-new-menu-item' + (forget ? ' cli-close-menu-forget' : '');
      item.textContent = text;
      item.addEventListener('click', (e) => {
        e.stopPropagation();
        closeCloseMenu();
        closeTab(tabId, forget);
      });
      menu.appendChild(item);
    };
    addItem('Close', false);
    addItem('Close and remove interaction', true);
    // An add-on's actions for this tab (dashboard.registerTabAction).
    const info = window.tabHookInfo(tabId, tabs.get(tabId));
    const extActions = window.dashboard._tabHooks.actionsFor(info);
    if (extActions.length) {
      const divider = document.createElement('div');
      divider.className = 'cli-new-menu-divider';
      menu.appendChild(divider);
    }
    for (const action of extActions) {
      const item = document.createElement('div');
      item.className = 'cli-new-menu-item';
      item.textContent = action.label;
      if (action.title) item.title = action.title;
      item.addEventListener('click', (e) => {
        e.stopPropagation();
        closeCloseMenu();
        window.dashboard._tabHooks.runAction(action, info);
      });
      menu.appendChild(item);
    }

    menu.addEventListener('mouseenter', () => clearTimeout(_closeMenuTimer));
    menu.addEventListener('mouseleave', scheduleCloseMenuClose);
    document.body.appendChild(menu);

    const rect = anchor.getBoundingClientRect();
    menu.style.position = 'fixed';
    menu.style.top = rect.bottom + 4 + 'px';
    const menuWidth = menu.offsetWidth;
    let left = rect.left + rect.width / 2 - menuWidth / 2;
    if (left + menuWidth > window.innerWidth - 8) left = window.innerWidth - menuWidth - 8;
    if (left < 8) left = 8;
    menu.style.left = left + 'px';

    const onClickOutside = (e) => {
      if (!menu.contains(e.target) && e.target !== anchor) closeCloseMenu();
    };
    menu._onClickOutside = onClickOutside;
    setTimeout(() => document.addEventListener('click', onClickOutside, true), 0);
  }

  function scheduleCloseMenuClose() {
    clearTimeout(_closeMenuTimer);
    _closeMenuTimer = setTimeout(closeCloseMenu, 250);
  }

  function closeCloseMenu() {
    clearTimeout(_closeMenuTimer);
    const menu = document.getElementById('cliCloseMenu');
    if (!menu) return;
    document.removeEventListener('click', menu._onClickOutside, true);
    menu.remove();
  }

  // --- "+" button: a new CLI in a directory ---
  tabNewBtn?.addEventListener('click', () => openNewCli());

  async function openNewCli() {
    const picked = await openFsDirPicker();
    if (!picked) return;
    // The server decides the engine and the session type (an Agent SDK panel
    // opens an orchestrator; a terminal asks Simple / Orchestrator), asks an
    // SDK session's billing (openCli), mints the tab and launches it;
    // cli:opened switches to it. Size the PTY like the active tab.
    const { cols, rows } = terminalSize(80, 24);
    sendWs({
      type: 'cli:open',
      reqId: `open-${++_reqSeq}`,
      cwd: picked.dir,
      autoMemory: picked.autoMemory === true,
      // A simple CLI in its own git worktree (an orchestrator's run isolates its workers).
      ...(picked.worktree ? { isolation: 'worktree', landOnClose: picked.landOnClose === true } : {}),
      cols,
      rows,
    });
  }

  // The size of the active terminal, else of any open one.
  function terminalSize(cols, rows) {
    const t = tabs.get(activeTabId)?.terminal || [...tabs.values()].find(x => x.terminal)?.terminal;
    return t ? { cols: t.cols, rows: t.rows } : { cols, rows };
  }

  // --- Saved-session actions (the Sessions tab's cards) ---

  // An orchestrator resumes its whole run: its own transcript (it warms its
  // workers up), or a fresh orchestrator from the notes.
  function resumeRun(runId, fresh) {
    sendWs({ type: 'cli:resumeRun', runId, fresh: fresh === true });
  }

  async function deleteRun(runId) {
    if (!(await showConfirm(`Delete run ${runId} permanently?\n\n`
      + 'This is not a rollback: your code, commits and merged work are not touched.\n\n'
      + 'Removed: the conversation history of the orchestrator and every worker, their TODO/NOTES, '
      + "the run's session folder and its git worktrees. Unmerged branches are kept.\n\n"
      + 'This cannot be undone.', { confirmLabel: 'Delete run', danger: true }))) return;
    sendWs({ type: 'cli:deleteRun', runId });
  }

  // The server resumes it: a paused or interrupted one is told to pick up
  // from its folder, a run worker goes through its orchestration, and one
  // whose conversation is gone starts fresh from its folder instead of dying
  // on open.
  function resumeSaved(sessionId) {
    const { cols, rows } = terminalSize(120, 32);
    sendWs({ type: 'cli:resumeSaved', sessionId, cols, rows });
  }

  // An orchestrator is deleted with its run (the server refuses it alone); a
  // refused delete is confirmed again through cli:deleteRefused.
  async function deleteSaved(sess) {
    if (!sess) return;
    if (sess.group?.role === 'orchestrator') { deleteRun(sess.group.runId); return; }
    if (!(await showConfirm(`Delete "${savedTitle(sess)}" permanently?\n\n`
      + 'This is not a rollback: your code, commits and merged work are not touched.\n\n'
      + 'Removed: its conversation history, its interaction data and its TODO/NOTES folder.\n\n'
      + 'This cannot be undone.', { confirmLabel: 'Delete', danger: true }))) return;
    sendWs({ type: 'cli:deleteSavedSession', sessionId: sess.id });
  }

  // The cards with a "Delete permanently": a plain session not running, a run
  // whose orchestrator is not running (its worker sessions go with the run).
  function selectableCards() {
    const d = _savedData || { sessions: [], runs: [] };
    return {
      sess: d.sessions.filter(x => !x.group?.runId && !x.isRunning).map(x => x.id),
      runs: d.runs.filter(r => !r.orchestratorRunning).map(r => r.runId),
    };
  }
  const selectedCount = () => {
    const all = selectableCards();
    return all.sess.filter(x => _selectedSaved.has(x)).length + all.runs.filter(x => _selectedRuns.has(x)).length;
  };

  // The multiselect's remove: one confirm, one batch message, one answer.
  async function deleteSelectedSaved() {
    const all = selectableCards();
    const ids = all.sess.filter(x => _selectedSaved.has(x));
    const runIds = all.runs.filter(x => _selectedRuns.has(x));
    const n = ids.length + runIds.length;
    if (!n || _removing) return;
    const what = [ids.length && `${ids.length} session${ids.length !== 1 ? 's' : ''}`, runIds.length && `${runIds.length} run${runIds.length !== 1 ? 's' : ''}`].filter(Boolean).join(' and ');
    if (!(await showConfirm(`Delete ${what} permanently?\n\n`
      + 'This is not a rollback: your code, commits and merged work are not touched.\n\n'
      + 'Removed: conversation history, interaction data and TODO/NOTES folders'
      + (runIds.length ? "; of a run, its orchestrator, every worker, its session folder and its git worktrees (unmerged branches are kept)" : '') + '.\n\n'
      + 'This cannot be undone.', { confirmLabel: `Delete ${n}`, danger: true }))) return;
    if (_removing) return;
    _removing = { ids: new Set(ids), runIds: new Set(runIds), timer: setTimeout(() => endRemoving(null, true), REMOVING_TIMEOUT_MS) };
    renderSessions();
    sendWs({ type: 'cli:deleteSavedSessions', ids, runIds });
  }

  // The batch delete is over: the server's Done (or, with `timedOut`, the safety
  // timeout, which asks for the list again so it is right either way).
  function endRemoving(msg, timedOut) {
    if (!_removing) return;
    clearTimeout(_removing.timer);
    _removing = null;
    if (timedOut) {
      window.dashboard.showToast?.({ sender: 'CLI', title: 'Remove selected', message: 'No answer from the server yet; the list is refreshed.', level: 'warning' });
      requestSavedSessions(0);
    } else if (msg && msg.ok === false) {
      window.dashboard.showToast?.({ sender: 'CLI', title: 'Remove selected failed', message: String(msg.error || 'The delete failed.'), level: 'error' });
    }
    renderSessions();
  }

  function savedTitle(sess) {
    const parts = String(sess.cwd || '').replace(/\/+$/, '').split('/');
    return sess.title || parts[parts.length - 1] || sess.cwd || sess.id;
  }

  // --- Sessions tab ---
  // The fixed first tab of the strip, never closed, shown whenever no CLI tab
  // is: every saved session as a card. A run (orchestrator and workers) is
  // one card from the server's run summary (cli:savedSessions `runs`); a
  // plain session is a card of its own. Refreshed on cli:savedSessions, on
  // tab open/close and on orchestration:run.
  const sessionsShown = () => activeTabId === null;

  function requestSavedSessions(delay = 300) {
    if (!sessionsShown()) return;
    clearTimeout(_sessionsReqTimer);
    _sessionsReqTimer = setTimeout(() => {
      if (sessionsShown()) sendWs({ type: 'cli:getSavedSessions' });
    }, delay);
  }

  function showSessions(pinned) {
    if (pinned) _sessionsPinned = true;
    activeTabId = null;
    // Every home tab hidden; a tab on a desk stays in its window.
    tabHost.activate(null);
    if (sessionsView) sessionsView.style.display = '';
    _mobileBar?.onTabChange(null);
    renderTabStrip();
    renderSessions();
    requestSavedSessions(0);
  }

  // The open tab of a session, by its sessId.
  function openTabsBySess() {
    const m = new Map();
    for (const [tabId, tab] of tabs) if (tab.sessId) m.set(tab.sessId, tabId);
    return m;
  }

  function runTabId(run, bySess) {
    for (const [tabId, tab] of tabs) {
      const st = tab.settings?.orchestration;
      if (st?.runId === run.runId && st.role === 'orchestrator') return tabId;
    }
    return run.orchestratorSessId ? bySess.get(run.orchestratorSessId) || null : null;
  }

  const btn = (label, attrs, cls = '') =>
    `<button type="button" class="vc-btn vc-btn-sm ${cls}" ${attrs}>${label}</button>`;

  // A card action: its button with a line saying what it does.
  const action = (label, attrs, cls, hint) =>
    `<div class="sc-action">${btn(label, attrs, cls)}<span class="sc-action-hint">${escHtml(hint)}</span></div>`;

  // The "Delete permanently" action with its Select box (the multiselect),
  // on the same row: always visible, never over the status pill.
  const deleteAction = (attrs, kind, id, checked) => {
    const pending = !!(_removing && (kind === 'sel-run' ? _removing.runIds : _removing.ids).has(id));
    return deleteActionHtml(attrs, kind, id, checked, pending);
  };
  const deleteActionHtml = (attrs, kind, id, checked, pending) =>
    `<div class="sc-action">${btn('Delete permanently', attrs, 'vc-btn-danger')}<span class="sc-action-hint">${escHtml(DELETE_HINT)}</span>`
    + `<label class="sc-sel" title="Select to remove several at once"><input type="checkbox" data-act="${kind}" data-id="${escHtml(id)}"${checked ? ' checked' : ''}${pending ? ' disabled' : ''}> Select</label></div>`;

  const DELETE_HINT = 'Removes the conversation history and TODO/NOTES. Your code, commits and merged work are not touched.';

  // A done worktree worker's landing after its report's status (the run's
  // record, src/landing-state.js): " · landed 1a2b3c4", " · landing…",
  // " · not landed (reason)"; '' otherwise.
  function landingWord(x) {
    const l = x.landing;
    if (x.lastReport?.status !== 'done' || !l?.current) return '';
    if (l.state === 'landed') return ` · landed${l.sha ? ` ${String(l.sha).slice(0, 7)}` : ''}${l.undone ? ' (undone)' : ''}`;
    if (l.state === 'landing') return ' · landing…';
    if (l.state === 'not-landed') return ` · not landed${l.reason ? ` (${l.reason})` : ''}`;
    if (l.state === 'nothing') return ' · nothing to land';
    return '';
  }

  // "Your turn · N" on the card of a run with open items; opens that run's list.
  function turnBadge(runId) {
    const n = _turn.byRun[runId];
    return n ? `<button type="button" class="vc-btn vc-btn-sm sc-turn-btn on" data-turn data-act="turn" data-run="${escHtml(runId)}" aria-haspopup="dialog" title="${n} thing${n === 1 ? '' : 's'} in this run only you can do or decide">Your turn · ${n}</button>` : '';
  }

  function runCardHtml(r, bySess, cardName) {
    const tabId = runTabId(r, bySess);
    const oldName = r.title || r.orchestrator || `Run ${r.runId}`;
    const name = cardName || oldName;
    const w = r.workers;
    const meta = [
      SC.timeHtml(r.lastActivityAt),
      `<span>${w.total} worker${w.total !== 1 ? 's' : ''}${w.running ? ` · <b>${w.running} running</b>` : ''}</span>`,
      r.model ? `<span class="sc-chip">${escHtml(r.model)}</span>` : '',
      r.engine === 'sdk' ? '<span class="sc-chip">SDK</span>' : '',
      r.isolation ? `<span class="sc-chip">${escHtml(r.isolation)}</span>` : '',
      r.cost != null ? `<span class="sc-cost" title="Cost so far, orchestrator and workers">${SC.formatCost(r.cost)}</span>` : '',
      turnBadge(r.runId),
    ].filter(Boolean).join('');
    const prefix = r.orchestrator ? `${r.orchestrator}-` : '';
    const workers = SC.workerList(w.list.map(x => {
      const wTab = x.sessId ? bySess.get(x.sessId) : null;
      const report = x.lastReport ? `${x.lastReport.superseded ? 'earlier ' : ''}${x.lastReport.status}${landingWord(x)}: ${x.lastReport.summary}` : '';
      return {
        name: x.name.startsWith(prefix) ? x.name.slice(prefix.length) : x.name,
        state: x.state,
        detail: report || (x.title || ''),
        title: [x.name, x.title, report, x.lastActivityAt ? `last activity ${new Date(x.lastActivityAt).toLocaleString()}` : ''].filter(Boolean).join('\n'),
        attrs: wTab ? `data-act="switch" data-tab="${escHtml(wTab)}"` : null,
      };
    }), 'Workers');
    const actions = [];
    if (tabId) actions.push(action('Switch to tab', `data-act="switch" data-tab="${escHtml(tabId)}"`, 'vc-btn-primary', 'The orchestrator of this run is open in a tab.'));
    else if (!r.orchestratorRunning && !r.runMissing) {
      actions.push(action('Resume', `data-act="resume-run" data-run="${escHtml(r.runId)}"`, 'vc-btn-primary', 'The orchestrator continues its conversation and wakes its paused workers.'));
      actions.push(action('Resume from notes', `data-act="resume-run" data-fresh="1" data-run="${escHtml(r.runId)}"`, '', "Start a fresh orchestrator with a clean memory from the run's TODOs, notes and reports. Use it when the old conversation got too long or confused."));
    }
    if (!r.orchestratorRunning) actions.push(deleteAction(`data-act="delete-run" data-run="${escHtml(r.runId)}"`, 'sel-run', r.runId, _selectedRuns.has(r.runId)));
    return `<article class="vc-card sc-card sc-run ${SC.accentOf(r.status)}">`
      + SC.head({
        icon: '\u{1F9ED}', iconTitle: `Orchestration run ${r.runId}`, name, status: r.status,
        sub: [cardName && oldName !== cardName ? escHtml(oldName) : '', `run ${escHtml(r.runId)}`, r.cwd ? escHtml(r.cwd) : ''].filter(Boolean).join(' · '),
        subTitle: r.cwd || '',
      })
      + `<div class="sc-meta">${meta}</div>`
      + SC.todoList(r.todo)
      + workers
      + (actions.length ? `<div class="sc-actions">${actions.join('')}</div>` : '')
      + '</article>';
  }

  function plainCardHtml(s, bySess, cardName) {
    const tabId = bySess.get(s.id) || null;
    const status = tabId || s.isRunning ? 'running' : s.paused ? 'paused' : s.interrupted ? 'interrupted' : 'saved';
    const lastAt = s.lastInteractionAt || s.savedAt;
    const mappings = formatModelMap(s.settings?.modelMap);
    const meta = [
      SC.timeHtml(lastAt),
      s.startedAt ? `<span title="Started">started ${escHtml(formatDateTime(s.startedAt))}</span>` : '',
      s.settings?.model ? `<span class="sc-chip">${escHtml(s.settings.model)}</span>` : '',
      s.kind === 'sdk' ? '<span class="sc-chip">SDK</span>' : '',
      s.autoMemory === true ? '<span class="sc-chip">memory</span>' : '',
      mappings ? `<span class="sc-chip" title="${escHtml(mappings)}">${escHtml(mappings)}</span>` : '',
      s.costUsd != null ? `<span class="sc-cost" title="Cost so far">${SC.formatCost(s.costUsd)}</span>` : '',
    ].filter(Boolean).join('');
    // TODO.md progress from the session folder: 3/5 · doing 2: <item>.
    const p = s.progress;
    let progress = '';
    if (p && (p.total || p.hasResume)) {
      const pct = p.total ? Math.round((p.done / p.total) * 100) : 0;
      const bits = [p.doing ? `doing ${p.doing.id}: ${p.doing.description || ''}` : '', p.hasResume ? 'resume note' : ''].filter(Boolean).join(' · ');
      progress = '<div class="sc-todo"><div class="sc-todo-head"><span>TODO</span>'
        + (p.total ? `<span class="sc-progress"><span style="width:${pct}%"></span></span><span>${p.done}/${p.total}</span>` : '')
        + `</div>${bits ? `<div class="sc-line" title="${escHtml(bits)}">${escHtml(bits)}</div>` : ''}</div>`;
    }
    const actions = [];
    if (tabId) actions.push(action('Switch to tab', `data-act="switch" data-tab="${escHtml(tabId)}"`, 'vc-btn-primary', 'This session is open in a tab.'));
    else if (!s.isRunning) actions.push(action('Resume', `data-act="resume-saved" data-sess="${escHtml(s.id)}"`, 'vc-btn-primary', 'Continue where it left off.'));
    if (!s.isRunning) actions.push(deleteAction(`data-act="delete-saved" data-sess="${escHtml(s.id)}"`, 'sel-sess', s.id, _selectedSaved.has(s.id)));
    return `<article class="vc-card sc-card ${SC.accentOf(status)}">`
      + SC.head({
        icon: s.kind === 'sdk' ? '✨' : '⌨️', name: cardName || savedTitle(s),
        sub: [cardName && savedTitle(s) !== SC.dirName(s.cwd) ? escHtml(savedTitle(s)) : '', escHtml(s.cwd || '')].filter(Boolean).join(' · '), subTitle: s.cwd || '',
        status, label: status === 'running' && !tabId ? 'running' : status === 'running' ? 'open' : status,
      })
      + `<div class="sc-meta">${meta}</div>`
      + progress
      + (s.jsonlSize ? `<div class="sc-line">${contextGauge(s.jsonlSize)}</div>` : '')
      + (actions.length ? `<div class="sc-actions">${actions.join('')}</div>` : '')
      + '</article>';
  }

  // Redrawn only when something visible changed, so a click is not lost to
  // a rebuild under the pointer.
  function renderSessions() {
    if (!sessionsView || !sessionsShown()) return;
    let html;
    if (!_savedData) {
      html = '<p class="sc-empty">Loading sessions…</p>';
    } else {
      const bySess = openTabsBySess();
      const { sessions, runs } = _savedData;
      const plain = sessions.filter(s => !s.group?.runId);
      // Named by project, numbered by start time across runs and sessions.
      const names = SC.projectNames([
        ...runs.map(r => ({ key: `run:${r.runId}`, cwd: r.cwd, startedAt: r.startedAt })),
        ...plain.map(s => ({ key: `sess:${s.id}`, cwd: s.cwd, startedAt: s.startedAt || s.savedAt })),
      ]);
      const cards = [
        ...runs.map(r => ({ at: r.lastActivityAt || 0, html: runCardHtml(r, bySess, names.get(`run:${r.runId}`)) })),
        ...plain.map(s => ({ at: s.lastInteractionAt || s.savedAt || 0, html: plainCardHtml(s, bySess, names.get(`sess:${s.id}`)) })),
      ].sort((a, b) => b.at - a.at);
      const count = [
        runs.length ? `${runs.length} run${runs.length !== 1 ? 's' : ''}` : '',
        `${plain.length} session${plain.length !== 1 ? 's' : ''}`,
        tabs.size ? `${tabs.size} open` : '',
      ].filter(Boolean).join(' · ');
      // Multiselect over every card that has "Delete permanently".
      const sel = selectableCards();
      const selectable = sel.sess.length + sel.runs.length;
      const nSel = selectedCount();
      const selBar = selectable
        ? `<label class="sc-sel-all"><input type="checkbox" data-act="sel-all"${nSel === selectable ? ' checked' : ''}> Select all</label>`
          + (_removing
            ? btn(`<span class="sc-spin" aria-hidden="true"></span>Removing ${_removing.ids.size + _removing.runIds.size}…`, 'data-act="delete-selected" disabled aria-busy="true"', 'vc-btn-danger')
            : nSel ? btn(`Remove selected (${nSel})`, 'data-act="delete-selected"', 'vc-btn-danger') : '')
        : '';
      html = `<div class="sc-toolbar"><h3>Sessions</h3><span class="sc-count">${count}</span>${selBar}`
        + btn('+ New CLI in directory…', 'data-act="new"', 'vc-btn-primary sc-push') + '</div>'
        + (cards.length
          ? `<div class="sc-grid">${cards.map(c => c.html).join('')}</div>`
          : '<p class="sc-empty">No saved sessions yet. Click <strong>+</strong> to start a Claude Code CLI in a directory.</p>');
    }
    if (html === _sessionsHtml) return;
    _sessionsHtml = html;
    sessionsView.innerHTML = html;
    mountTurn();
  }

  // --- "Your turn" and the locks, compact -------------------------------------
  // Two buttons in the toolbar ("Your turn · N", "🔒 N") and a badge on each run
  // card that has items; all open one popover (public/owner-items.js) with the
  // checklist and the locks, a card's badge only that run's items. The buttons
  // and the popover are made once and put back after each rebuild of the cards,
  // so the popover keeps its state (open, selection, a typed answer). The
  // numbers come from ownerItems.watch(), which polls and follows run updates.

  function turnParts() {
    if (_turnView || !window.ownerItems) return _turnView;
    const mk = (cls, label) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `vc-btn vc-btn-sm sc-turn-btn ${cls}`;
      b.dataset.turn = '';
      b.dataset.act = 'turn';
      b.setAttribute('aria-haspopup', 'dialog');
      b.setAttribute('aria-label', label);
      return b;
    };
    _turnBtn = mk('sc-turn-main', 'Your turn');
    _lockBtn = mk('sc-turn-locks', 'Locks');
    _turnView = window.ownerItems.globalView({ popover: { anchor: _turnBtn, ignore: '[data-turn]' } });
    _turnView.el.classList.add('sc-turn-pop');
    paintTurn();
    _turnWatch = window.ownerItems.watch((sum) => { _turn = sum; paintTurn(); renderSessions(); });
    return _turnView;
  }

  function paintTurn() {
    if (!_turnBtn) return;
    const n = _turn.total;
    _turnBtn.textContent = n ? `Your turn · ${n}` : 'Your turn';
    _turnBtn.classList.toggle('on', n > 0);
    _turnBtn.title = n ? `${n} thing${n === 1 ? '' : 's'} only you can do or decide` : 'Nothing waits for you';
    _lockBtn.classList.toggle('hidden', !_turn.locks);
    _lockBtn.textContent = `\u{1F512} ${_turn.locks}`;
    _lockBtn.title = `${_turn.locks} lock${_turn.locks === 1 ? '' : 's'} in use on this machine`;
  }

  // The buttons go before "+ New CLI…" (they are lost with the old toolbar), the
  // popover stays the first child of the view, outside what is rebuilt.
  function mountTurn() {
    if (!turnParts()) return;
    const bar = sessionsView.querySelector('.sc-toolbar');
    const push = bar?.querySelector('.sc-push');
    if (bar && push) { bar.insertBefore(_turnBtn, push); bar.insertBefore(_lockBtn, push); }
    if (!_turnView.el.isConnected || sessionsView.firstElementChild !== _turnView.el) sessionsView.prepend(_turnView.el);
  }

  // A toolbar button shows every run's items, a card's badge one run's; the
  // same button again closes it.
  function toggleTurn(runId) {
    const v = turnParts();
    if (!v) return;
    if (v.isOpen() && (v.runId() || null) === (runId || null)) { v.close({ focus: true }); return; }
    v.setRun(runId || null);
    v.open();
  }

  sessionsView?.addEventListener('click', (e) => {
    const b = e.target.closest('[data-act]');
    if (!b || b.disabled) return;
    const { act, run, sess, tab, fresh, id } = b.dataset;
    const saved = () => _savedData?.sessions.find(s => s.id === sess);
    if (act === 'turn') toggleTurn(run || null);
    else if (act === 'new') openNewCli();
    else if (act === 'switch' && tabs.has(tab)) switchTab(tab);
    else if (act === 'resume-run') { b.disabled = true; resumeRun(run, fresh === '1'); }
    else if (act === 'delete-run') deleteRun(run);
    else if (act === 'resume-saved') { b.disabled = true; resumeSaved(sess); }
    else if (act === 'delete-saved') deleteSaved(saved());
    else if (act === 'sel-sess' || act === 'sel-run') {
      const set = act === 'sel-run' ? _selectedRuns : _selectedSaved;
      if (b.checked) set.add(id); else set.delete(id);
      renderSessions();
    }
    else if (act === 'sel-all') {
      const all = selectableCards();
      for (const x of all.sess) { if (b.checked) _selectedSaved.add(x); else _selectedSaved.delete(x); }
      for (const x of all.runs) { if (b.checked) _selectedRuns.add(x); else _selectedRuns.delete(x); }
      renderSessions();
    }
    else if (act === 'delete-selected') deleteSelectedSaved();
  });

  // Relative times age while the tab is open.
  setInterval(() => { if (sessionsShown()) renderSessions(); }, 60000);

  // --- Model picker options ---

  // Options for a model picker: the CLI's own aliases (which `--model` accepts
  // but models.json does not list), then a `<model>[1m]` variant per catalog
  // model that supports the 1M context window, then the resolved Anthropic
  // catalog. The per-tab settings modal and the SDK panel's model menu both draw
  // from this, so the two can never drift apart.
  function modelPickerOptions() {
    const aliases = (state.cliModelAliases || []).map(a => ({
      value: a.value, label: a.label, group: a.group || 'Aliases', price: '',
    }));
    const catalog = (state.models || [])
      .filter(m => m.providerKey === 'anthropic' && m.usable)
      .sort((a, b) => (a.label || a.name).localeCompare(b.label || b.name));
    // The CLI takes `<full model name>[1m]`; the API does not, so these exist
    // only here — never as routable models.json entries.
    const extended = catalog
      .filter(m => m.context1m)
      .map(m => ({
        value: `${m.name}[1m]`,
        label: `${m.label || m.name} (1M context)`,
        group: '1M context',
        price: fmtPrice(m),
      }));
    return [
      ...aliases,
      ...extended,
      ...catalog.map(m => ({
        value: m.name,
        label: (m.label || m.name) + (m.isNew ? ' (new)' : ''),
        group: 'Catalog',
        price: fmtPrice(m),
      })),
    ];
  }

  function formatModelMap(modelMap) {
    if (!modelMap) return '';
    const parts = [];
    for (const [family, mapped] of Object.entries(modelMap)) {
      if (mapped) parts.push(`${family}→${mapped}`);
    }
    return parts.join(', ');
  }

  function formatDateTime(ts) {
    if (!ts) return '—';
    const d = new Date(ts);
    const now = new Date();
    const sameDay = d.toDateString() === now.toDateString();
    const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    if (sameDay) return time;
    const date = d.toLocaleDateString([], { month: 'short', day: 'numeric' });
    return `${date} ${time}`;
  }

  function contextGauge(bytes) {
    if (!bytes) return '';
    const MAX_BYTES = 300 * 1024;
    const pct = Math.min(bytes / MAX_BYTES, 1);
    const w = 36, h = 8, fill = Math.max(pct * w, 1);
    const hue = Math.round((1 - pct) * 120);
    const sat = pct > 0.9 ? '80%' : '70%';
    const lit = pct > 0.9 ? '30%' : '45%';
    const color = `hsl(${hue},${sat},${lit})`;
    const label = bytes < 1024 ? bytes + ' B'
      : bytes < 1024 * 1024 ? Math.round(bytes / 1024) + ' KB'
      : (bytes / (1024 * 1024)).toFixed(1) + ' MB';
    return `<span class="sc-gauge" title="Transcript size"><svg width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><rect width="${w}" height="${h}" rx="2" fill="var(--bg, #111)" stroke="var(--border, #333)" stroke-width="0.5"/><rect width="${fill}" height="${h}" rx="2" fill="${color}"/></svg><span class="sc-gauge-label">${label}</span></span>`;
  }

  // --- Filesystem directory picker ---
  async function openFsDirPicker() {
    const modal = document.getElementById('dirPickerModal');
    const closeBtn = document.getElementById('dirPickerClose');
    const crumbsEl = document.getElementById('dirPickerBreadcrumbs');
    const listEl = document.getElementById('dirPickerList');
    const cancelBtn = document.getElementById('dirPickerCancelBtn');
    const selectBtn = document.getElementById('dirPickerSelectBtn');
    const newBtn = document.getElementById('dirPickerNewBtn');
    const newRow = document.getElementById('dirPickerNew');
    const newNameInput = document.getElementById('dirPickerNewName');
    const newOkBtn = document.getElementById('dirPickerNewOk');
    const newCancelBtn = document.getElementById('dirPickerNewCancel');
    const recentEl = document.getElementById('dirPickerRecent');
    const recentListEl = document.getElementById('dirPickerRecentList');

    let currentDir = '';
    let resolve;
    const promise = new Promise(r => { resolve = r; });

    async function loadRecent() {
      try {
        const resp = await fetch('/api/recent-dirs');
        const data = await resp.json();
        renderRecent(data.dirs || []);
      } catch {
        renderRecent([]);
      }
    }

    function renderRecent(dirs) {
      recentListEl.innerHTML = '';
      if (!dirs.length) { recentEl.classList.add('hidden'); return; }
      recentEl.classList.remove('hidden');
      dirs.forEach(d => {
        const parts = d.path.replace(/\/+$/, '').split('/');
        const name = parts[parts.length - 1] || d.path;
        const row = document.createElement('div');
        row.className = 'dir-picker-recent-item';
        row.title = d.path;

        const pick = document.createElement('div');
        pick.className = 'dir-picker-recent-pick';
        pick.innerHTML = `<span class="dir-picker-recent-icon">📁</span><span class="dir-picker-recent-name">${escHtml(name)}</span><span class="dir-picker-recent-path">${escHtml(d.path)}</span>`;
        pick.addEventListener('click', () => {
          cleanup();
          resolve({ dir: d.path, ...pickedOptions() });
        });
        row.appendChild(pick);

        const del = document.createElement('span');
        del.className = 'dir-picker-recent-del';
        del.textContent = '×';
        del.title = 'Remove from recent';
        del.addEventListener('click', async (e) => {
          e.stopPropagation();
          row.remove();
          try {
            await fetch('/api/recent-dirs', {
              method: 'DELETE',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ path: d.path }),
            });
          } catch {}
          if (!recentListEl.children.length) recentEl.classList.add('hidden');
        });
        row.appendChild(del);

        recentListEl.appendChild(row);
      });
    }

    async function loadDir(dirPath) {
      listEl.innerHTML = '<div class="dir-picker-empty">Loading...</div>';
      try {
        const resp = await fetch('/api/browse-dirs?path=' + encodeURIComponent(dirPath));
        const data = await resp.json();
        if (data.error) {
          listEl.innerHTML = '<div class="dir-picker-empty">' + escHtml(data.error) + '</div>';
          return;
        }
        currentDir = data.current;
        renderCrumbs(data.current, data.parent);
        renderDirs(data.dirs, data.current, data.parent);
      } catch {
        listEl.innerHTML = '<div class="dir-picker-empty">Failed to load directories.</div>';
      }
    }

    function renderCrumbs(absPath, parent) {
      crumbsEl.innerHTML = '';
      const parts = absPath.split('/').filter(Boolean);
      parts.forEach((seg, i) => {
        if (i > 0) {
          const sep = document.createElement('span');
          sep.className = 'dir-picker-sep';
          sep.textContent = ' / ';
          crumbsEl.appendChild(sep);
        }
        const crumb = document.createElement('span');
        crumb.className = 'dir-picker-crumb' + (i === parts.length - 1 ? ' active' : '');
        crumb.textContent = seg;
        if (i < parts.length - 1) {
          const target = '/' + parts.slice(0, i + 1).join('/');
          crumb.addEventListener('click', () => loadDir(target));
        }
        crumbsEl.appendChild(crumb);
      });
    }

    function renderDirs(dirs, current, parent) {
      listEl.innerHTML = '';
      if (parent && parent !== current) {
        const up = document.createElement('div');
        up.className = 'dir-picker-item parent';
        up.innerHTML = '<span class="dir-picker-item-icon">←</span><span class="dir-picker-item-name">..</span>';
        up.addEventListener('click', () => loadDir(parent));
        listEl.appendChild(up);
      }
      if (dirs.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'dir-picker-empty';
        empty.textContent = 'No subdirectories.';
        listEl.appendChild(empty);
      }
      dirs.forEach(name => {
        const item = document.createElement('div');
        item.className = 'dir-picker-item';
        item.title = name;
        const d = document.createElement('span'); d.textContent = name;
        item.innerHTML = '<span class="dir-picker-item-icon">📁</span><span class="dir-picker-item-name">' + d.innerHTML + '</span>';
        item.addEventListener('click', () => loadDir(current + '/' + name));
        listEl.appendChild(item);
      });
    }

    // New folder handlers
    function onNewBtn() {
      newRow.classList.remove('hidden');
      newNameInput.value = '';
      newNameInput.focus();
    }
    async function onNewOk() {
      const name = newNameInput.value.trim();
      if (!name) return;
      try {
        const resp = await fetch('/api/browse-dirs', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ parent: currentDir, name }),
        });
        const data = await resp.json();
        if (data.error) { showAlert(data.error); return; }
        newRow.classList.add('hidden');
        loadDir(data.created);
      } catch { showAlert('Failed to create folder.'); }
    }
    function onNewCancel() { newRow.classList.add('hidden'); }
    function onNewKey(e) { if (e.key === 'Enter') onNewOk(); }

    function cleanup() {
      modal.classList.add('hidden');
      newRow.classList.add('hidden');
      closeBtn.removeEventListener('click', onClose);
      cancelBtn.removeEventListener('click', onClose);
      selectBtn.removeEventListener('click', onSelect);
      newBtn.removeEventListener('click', onNewBtn);
      newOkBtn.removeEventListener('click', onNewOk);
      newCancelBtn.removeEventListener('click', onNewCancel);
      newNameInput.removeEventListener('keydown', onNewKey);
    }
    const autoMemoryCheckbox = document.getElementById('dirPickerAutoMemory');
    const worktreeCheckbox = document.getElementById('dirPickerWorktree');
    const landOnCloseCheckbox = document.getElementById('dirPickerLandOnClose');
    function pickedOptions() {
      return {
        autoMemory: autoMemoryCheckbox.checked,
        worktree: !!worktreeCheckbox?.checked,
        landOnClose: !!worktreeCheckbox?.checked && !!landOnCloseCheckbox?.checked,
      };
    }
    function onClose() { cleanup(); resolve(null); }
    function onSelect() { cleanup(); resolve({ dir: currentDir, ...pickedOptions() }); }

    closeBtn.addEventListener('click', onClose);
    cancelBtn.addEventListener('click', onClose);
    selectBtn.addEventListener('click', onSelect);
    newBtn.addEventListener('click', onNewBtn);
    newOkBtn.addEventListener('click', onNewOk);
    newCancelBtn.addEventListener('click', onNewCancel);
    newNameInput.addEventListener('keydown', onNewKey);

    modal.classList.remove('hidden');
    loadRecent();
    loadDir('');

    return promise;
  }

  // --- Settings modal ---
  // On a newly spawned CLI tab with no active Claude subscription, point at the
  // header pill's sign-in and remind the user that it takes effect only in a NEW
  // tab (this tab snapshotted creds at spawn time). Shown at most once per page load.
  let _noSubToastShown = false;
  function maybeNotifyNoSubscription() {
    if (_noSubToastShown) return;
    const ca = state.claudeAuth || {};
    if (ca.hasSubscription) return;
    _noSubToastShown = true;
    window.dashboard.showToast?.({
      sender: 'CLI',
      title: 'No Claude subscription detected',
      message: 'Sign in to Claude from the header pill, then open a NEW CLI tab for it to take effect (this session already started without it).',
      level: 'warning',
      duration: 12000,
    });
  }

  function openSettings(tabId) {
    if (!settingsModal) return;
    const tab = tabs.get(tabId);
    sendWs({ type: 'cli:getSettings', tabId });
    settingsModal._tabId = tabId;
    settingsModal.classList.remove('hidden');
  }

  // Compact "$in/$out per 1M tokens" tag for a model option, or '' if unpriced.
  function fmtPrice(m) {
    const inC = m.inputCostPerMTok, outC = m.outputCostPerMTok;
    if (typeof inC !== 'number' && typeof outC !== 'number') return '';
    const f = (v) => typeof v === 'number' ? `$${v % 1 === 0 ? v : v.toFixed(2)}` : '$?';
    return `${f(inC)}/${f(outC)} per 1M`;
  }

  // One modelMap family's <select>: "Default (passthrough)", then every model
  // with its price, the ones that cannot be picked disabled with the reason.
  // The settings dialog here and the SDK toolbar's Models dialog share it.
  function fillModelMapSelect(sel, models, current) {
    // Server-decided (capabilities.listModelsWithAvailability). This file used
    // to carry the only correct copy of this predicate on the platform; it is
    // now the payload's, and every surface reads the same one.
    const hasAuth = (m) => !!m.usable;
    const isRetired = (m) => m.lifecycle === 'retired';
    const allModels = [...(models || [])].sort((a, b) => {
      // Retired models sink to the bottom, then unauthenticated, then alphabetical.
      const aRet = isRetired(a), bRet = isRetired(b);
      if (aRet !== bRet) return aRet ? 1 : -1;
      const aKey = hasAuth(a), bKey = hasAuth(b);
      if (aKey !== bKey) return aKey ? -1 : 1;
      return (a.label || a.name).localeCompare(b.label || b.name);
    });
    sel.innerHTML = '<option value="">Default (passthrough)</option>';
    allModels.forEach(m => {
      const opt = document.createElement('option');
      opt.value = m.name;
      let label = m.label || m.name;
      if (m.isNew) label += ' (new)';
      const price = fmtPrice(m);
      if (price) label += `  [${price}]`;
      if (isRetired(m)) { opt.disabled = true; label += ' — unavailable (retired)'; }
      else if (m.disabled) { opt.disabled = true; label += ' — unavailable (disabled)'; }
      else if (!hasAuth(m)) { opt.disabled = true; label += ' — unavailable (no API key)'; }
      else if (m.lifecycle === 'deprecated') label += m.retiresAt ? ` (deprecated, retiring ${m.retiresAt})` : ' (deprecated)';
      opt.textContent = label;
      if (current === m.name) opt.selected = true;
      sel.appendChild(opt);
    });
  }

  function populateSettings(tabId, settings, models, hasSubscription, interactionsDir) {
    if (!settingsModal || settingsModal._tabId !== tabId) return;
    settingsModal._interactionsDir = interactionsDir || null;
    const openDirBtn = settingsModal.querySelector('.cli-settings-open-dir');
    if (openDirBtn) openDirBtn.disabled = !interactionsDir;
    const hint = document.getElementById('cliAuthHint');
    if (hint) {
      if (hasSubscription) {
        hint.className = 'cli-auth-hint cli-auth-hint-ok';
        hint.innerHTML = 'Claude subscription active &mdash; interactive sessions use it automatically.';
      } else {
        hint.className = 'cli-auth-hint cli-auth-hint-warn';
        hint.innerHTML = 'No Claude subscription detected. <button type="button" class="claude-signin-btn" data-claude-signin>Sign in to Claude</button> to use your Max/Pro plan; until then sessions fall back to the Anthropic API key.';
      }
    }
    const modelMap = settings.modelMap || { fable: null, opus: null, sonnet: null, haiku: null };

    ['fable', 'opus', 'sonnet', 'haiku'].forEach(family => {
      const sel = settingsModal.querySelector(`[data-map="${family}"]`);
      if (sel) fillModelMapSelect(sel, models, modelMap[family]);
    });

    // Per-tab --model. Empty means "unset", which makes the server re-apply the
    // default model for new tabs at the next spawn.
    const modelSel = settingsModal.querySelector('[data-setting="model"]');
    if (modelSel) {
      const defaultModel = state.cliModel || 'opus';
      modelSel.innerHTML = `<option value="">Default (${escHtml(defaultModel)})</option>`;
      let lastGroup = null;
      let matched = false;
      for (const opt of modelPickerOptions()) {
        if (opt.group !== lastGroup) {
          lastGroup = opt.group;
          const sep = document.createElement('option');
          sep.disabled = true;
          sep.textContent = `── ${opt.group} ──`;
          modelSel.appendChild(sep);
        }
        const o = document.createElement('option');
        o.value = opt.value;
        o.textContent = opt.price ? `${opt.label}  [${opt.price}]` : opt.label;
        if (settings.model === opt.value) { o.selected = true; matched = true; }
        modelSel.appendChild(o);
      }
      // A tab pinned to a model the catalog no longer offers (retired, or an
      // alias removed from the list) must still show what it is actually running.
      if (settings.model && !matched) {
        const o = document.createElement('option');
        o.value = settings.model;
        o.textContent = `${settings.model} — not in catalog`;
        o.selected = true;
        modelSel.appendChild(o);
      }
    }
  }

  function saveSettings() {
    if (!settingsModal) return;
    const tabId = settingsModal._tabId;
    const tab = tabs.get(tabId);
    const modelMap = {};
    ['fable', 'opus', 'sonnet', 'haiku'].forEach(family => {
      const sel = settingsModal.querySelector(`[data-map="${family}"]`);
      modelMap[family] = sel?.value || null;
    });
    const modelSel = settingsModal.querySelector('[data-setting="model"]');
    const settings = {
      modelMap,
      model: modelSel?.value || null,
    };
    if (tab) tab.settings = { ...tab.settings, ...settings };
    sendWs({ type: 'cli:settings', tabId, settings });
    settingsModal.classList.add('hidden');
    renderTabStrip();
    window.inspectorModule?.renderInspectorTabStrip?.();
  }

  settingsModal?.querySelectorAll('.cli-settings-cancel').forEach(el => {
    el.addEventListener('click', () => settingsModal.classList.add('hidden'));
  });
  settingsModal?.querySelector('.cli-settings-save')?.addEventListener('click', saveSettings);

  settingsModal?.querySelector('.cli-settings-open-dir')?.addEventListener('click', () => {
    const dir = settingsModal._interactionsDir;
    if (!dir) return;
    const dirs = window.directoriesModule;
    if (dirs?.openPath) {
      switchView('directories');
      dirs.openPath(dir);
      settingsModal.classList.add('hidden');
    }
  });

  // --- Message handler ---
  function handleMessage(msg) {
    switch (msg.type) {
      case 'cli:output': {
        const tab = tabs.get(msg.tabId);
        if (tab?.terminal) {
          tab.terminal.write(msg.data);
          if (tab === tabs.get(activeTabId)) _mobileBar?.onOutput(tab);
        }
        break;
      }
      case 'cli:exit': {
        const tab = tabs.get(msg.tabId);
        if (tab) {
          tab.status = 'exited';
          if (tab.terminal) tab.terminal.write('\r\n\x1b[90m[Process exited' + (msg.exitCode != null ? ' with code ' + msg.exitCode : '') + ']\x1b[0m\r\n');
          else if (isSdk(tab)) window.sdkPanel?.update(msg.tabId, sdkInfo(tab));
          renderTabStrip();
          const timer = setTimeout(() => { _pendingRemoval.delete(msg.tabId); removeTab(msg.tabId); }, 1500);
          _pendingRemoval.set(msg.tabId, timer);
        }
        break;
      }
      case 'cli:spawned': {
        const pendingTimer = _pendingRemoval.get(msg.tabId);
        if (pendingTimer) { clearTimeout(pendingTimer); _pendingRemoval.delete(msg.tabId); }
        let tab = tabs.get(msg.tabId);
        // The spawn says what the tab is only when it carries kind/engine;
        // otherwise keep what we have (cli:tabs is authoritative).
        const spawnedKind = (msg.kind || msg.settings?.engine) ? kindOf(msg) : null;
        if (tab && spawnedKind && tab.kind !== spawnedKind) tab = ensureTab(msg.tabId, spawnedKind);
        if (!tab && !msg.hidden) {
          // A tab we have not seen yet: either an app action tab, or one the
          // server restored at boot (its cli:spawned lands before the cli:tabs
          // that would otherwise introduce it). Adopt it either way.
          const isAppCli = msg.tabId.startsWith('app-');
          tab = createTab(msg.tabId, spawnedKind || 'cli');
          if (isAppCli) {
            switchTab(msg.tabId);
            if (typeof switchView === 'function') switchView('claude');
          }
        }
        if (tab) {
          _scrollbackLoaded.add(msg.tabId);
          tab.status = 'running';
          tab.cwd = msg.cwd;
          if (msg.instanceId) {
            tab.instanceId = msg.instanceId;
            tab.sessId = msg.instanceId.replace(/^cli-/, '');
          }
          if (msg.autoMemory != null) tab.autoMemory = msg.autoMemory;
          if (msg.title) tab.title = msg.title;
          tab.settings = msg.settings || {};
          if (isSdk(tab)) window.sdkPanel?.update(msg.tabId, sdkInfo(tab));
          renderTabStrip();
        }
        break;
      }
      case 'cli:tabs': {
        window.sdkPanel?.onTabs();
        handleTabList(msg.tabs || [], msg.bootId || null, msg.droppedTabs || null);
        break;
      }
      case 'cli:newTab': {
        const tabId = msg.tabId;
        if (!tabs.has(tabId)) createTab(tabId);
        switchTab(tabId);

        // Claim this reply's own intent by correlation id. An unmatched reply is
        // an empty tab (the server minted one we have no plan for), not a licence
        // to consume somebody else's pending spawn.
        const intent = msg.reqId ? _pendingNewTabs.get(msg.reqId) : null;
        if (msg.reqId) _pendingNewTabs.delete(msg.reqId);
        if (!intent || !intent.cwd) break;

        if (intent.settings) {
          sendWs({ type: 'cli:settings', tabId, settings: intent.settings });
        }
        const tab = tabs.get(tabId);
        if (tab) {
          tab.autoMemory = intent.autoMemory === true;
          if (intent.resumeSessionId) tab.sessId = intent.resumeSessionId;
        }
        const { cols, rows } = tab?.terminal ? { cols: tab.terminal.cols, rows: tab.terminal.rows } : { cols: 80, rows: 24 };
        const spawnMsg = {
          type: 'cli:spawn', tabId, cwd: intent.cwd, cols, rows,
          autoMemory: intent.autoMemory === true,
        };
        if (intent.resumeSessionId) spawnMsg.resumeSessionId = intent.resumeSessionId;
        sendWs(spawnMsg);
        maybeNotifyNoSubscription();
        break;
      }
      case 'cli:opened': {
        if (msg.error) { window.dashboard.showAlert?.(`Could not open the CLI: ${msg.error}`); break; }
        if (msg.cancelled || !msg.tabId) break;
        // The engine picked in the form decides the view before the server's
        // tab list confirms it.
        if (!tabs.has(msg.tabId)) createTab(msg.tabId, msg.engine === 'sdk' ? 'sdk' : 'cli');
        switchTab(msg.tabId);
        maybeNotifyNoSubscription();
        break;
      }
      case 'cli:settingsData': {
        populateSettings(msg.tabId, msg.settings || {}, msg.models || [], msg.hasSubscription, msg.interactionsDir);
        window.sdkPanel?.onSettingsData?.(msg);
        break;
      }
      case 'cli:savedSessions': {
        _savedData = { sessions: msg.sessions || [], runs: msg.runs || [] };
        // The selection keeps the ids still listed.
        const present = new Set(_savedData.sessions.map(s => s.id));
        for (const id of [..._selectedSaved]) if (!present.has(id)) _selectedSaved.delete(id);
        const runsPresent = new Set(_savedData.runs.map(r => r.runId));
        for (const id of [..._selectedRuns]) if (!runsPresent.has(id)) _selectedRuns.delete(id);
        if (msg.skipped) {
          window.dashboard.showToast?.({ sender: 'CLI', title: 'Some sessions were kept', message: `${msg.skipped} of ${msg.skipped + (msg.deleted || 0)} not removed: running, or still working or with uncommitted changes (use their own Delete).`, level: 'warning' });
        }
        renderSessions();
        for (const w of _savedWaiters.splice(0)) w();
        break;
      }
      case 'cli:deleteSavedSessionsDone':
        endRemoving(msg, false);
        break;
      case 'cli:fileUploaded': {
        // Success needs nothing here: the server already typed the file's path
        // into the session. A failed upload would otherwise vanish silently.
        if (msg.error) window.dashboard.showToast?.({ sender: 'CLI', title: 'Upload failed', message: msg.error, level: 'warning' });
        break;
      }
      // --- Pause / resume ---
      case 'cli:actionResult': {
        if (msg.action === 'deleteRun' && msg.refused) {
          // One dialog for both: members mid-turn and dirty worktrees.
          const busy = (msg.busy || []).map(b => `- ${b.title}`).join('\n');
          const dirty = (msg.dirty || []).map(d => `- ${d.worker}: ${d.path}`).join('\n');
          const parts = [];
          if (busy) parts.push(`These members are still working:\n${busy}`);
          if (dirty) parts.push(`These worktrees have uncommitted changes:\n${dirty}`);
          const ask = busy && dirty ? 'Stop them and delete the run anyway? The changes are lost.'
            : busy ? 'Stop them and delete the run?' : 'Delete the run anyway? The changes are lost.';
          showConfirm(`${parts.join('\n\n')}\n\n${ask}`, { confirmLabel: busy ? 'Stop & delete' : 'Delete anyway', danger: true })
            .then((ok) => { if (ok) sendWs({ type: 'cli:deleteRun', runId: msg.runId, force: true }); });
          break;
        }
        if (msg.error) { window.dashboard.showAlert?.(msg.error); break; }
        if (msg.action === 'modelMap') {
          const routed = Object.entries(msg.modelMap || {}).filter(([, v]) => v).map(([f, v]) => `${f} → ${v}`);
          const n = msg.sessions || 0;
          window.dashboard.showToast?.({ sender: 'Agent SDK', title: 'Model map applied', message: `${routed.length ? routed.join(', ') : 'Nothing mapped'} · ${n} running session${n === 1 ? '' : 's'}`, level: 'success' });
        }
        if (msg.action === 'auth') {
          // The SDK billing toggle: who switched now, who after its turn.
          const a = msg.applied || {};
          const n = (k) => a[k] || 0;
          const bits = [n('now') + n('already') && `${n('now') + n('already')} now`, n('pending') && `${n('pending')} after the turn in progress`, n('saved') && `${n('saved')} when resumed`, n('failed') && `${n('failed')} failed`].filter(Boolean);
          // An ended tab's toggle shows what its resume will use.
          const t = msg.tabId && tabs.get(msg.tabId);
          if (t && isSdk(t) && t.status === 'exited') { t.settings = { ...t.settings, auth: msg.auth }; window.sdkPanel?.update(msg.tabId, sdkInfo(t)); }
          window.dashboard.showToast?.({ sender: 'Agent SDK', title: `Billing: ${msg.auth === 'apikey' ? 'API credits' : 'Claude subscription'}`, message: `${msg.runId ? 'The whole run, and the workers it launches later' : 'This session'}${bits.length ? ` · ${bits.join(', ')}` : ''}`, level: n('failed') ? 'warning' : 'success' });
        }
        if (msg.action === 'deleteRun' && msg.keptBranches?.length) {
          window.dashboard.showToast?.({ sender: 'CLI', title: 'Run deleted', message: `Unmerged branches kept: ${msg.keptBranches.join(', ')}`, level: 'info' });
        }
        if (msg.tabId && (msg.action === 'resume' || msg.action === 'resumeRun')) {
          if (!tabs.has(msg.tabId)) createTab(msg.tabId);
          switchTab(msg.tabId);
          if (msg.fellBack || (msg.action === 'resume' && msg.fresh)) {
            window.dashboard.showToast?.({ sender: 'CLI', title: 'Started fresh', message: 'Its earlier conversation could not be restored, so a fresh session continues from its TODO.md and NOTES.md.', level: 'info' });
          }
        }
        break;
      }
      case 'cli:closeRefused': {
        if (msg.canForce) {
          showConfirm(`${msg.reason}\n\nForce-close it anyway?`, { confirmLabel: 'Force close', danger: true })
            .then((ok) => { if (ok) sendWs({ type: 'cli:closeTab', tabId: msg.tabId, forget: msg.forget, force: true }); });
        } else {
          window.dashboard.showAlert?.(msg.reason);
        }
        break;
      }
      case 'cli:deleteRefused': {
        showConfirm(`${msg.reason}\n\nDelete it anyway?`, { confirmLabel: 'Delete anyway', danger: true })
          .then((ok) => { if (ok) sendWs({ type: 'cli:deleteSavedSession', sessionId: msg.sessionId, force: true }); });
        break;
      }
      case 'cli:landing': {
        const where = msg.title ? `${msg.title}: ` : '';
        const files = msg.files?.length ? `\n${msg.files.slice(0, 8).join('\n')}` : '';
        const output = msg.outcome === 'check-failed' && msg.output ? `\n${String(msg.output).slice(-600)}` : '';
        window.dashboard.showToast?.({
          sender: 'CLI',
          title: msg.outcome === 'landed' ? 'Landed' : msg.outcome === 'nothing' ? 'Nothing to land' : 'Not landed',
          message: where + (msg.text || msg.outcome) + files + output,
          level: msg.outcome === 'landed' ? 'success' : msg.outcome === 'nothing' ? 'info' : 'warning',
        });
        break;
      }
      case 'cli:worktree': {
        if (!msg.removed) {
          window.dashboard.showToast?.({
            sender: 'CLI',
            title: 'Worktree kept',
            message: `${msg.title || msg.branch}: ${msg.path} kept — ${msg.kept}${msg.files?.length ? `\n${msg.files.slice(0, 8).join('\n')}` : ''}`,
            level: 'info',
          });
        }
        break;
      }
      case 'cli:paused': {
        requestSavedSessions();
        window.dashboard.showToast?.({
          sender: 'CLI',
          title: msg.interrupted ? 'Session interrupted' : 'Session paused',
          message: `${msg.title || 'A session'} is saved${msg.interrupted ? ' as interrupted' : ' with its resume note'}. Resume it from the Sessions tab.`,
          level: msg.interrupted ? 'warning' : 'success',
        });
        break;
      }
    }
  }

  // Report tabs the server's startup restore could not bring back, so they do not
  // just silently disappear. Once per page load.
  let _droppedToastShown = false;
  function _reportDroppedTabs(dropped) {
    if (_droppedToastShown || !Array.isArray(dropped) || dropped.length === 0) return;
    _droppedToastShown = true;
    const reasons = {
      shell: 'shell tabs cannot be resumed (no transcript)',
      'no-transcript': 'transcript missing',
    };
    const lines = dropped.map(d => `${d.title || d.cwd} — ${reasons[d.reason] || d.reason}`);
    window.dashboard.showToast?.({
      sender: 'CLI',
      title: `${dropped.length} tab${dropped.length !== 1 ? 's' : ''} not restored`,
      message: lines.join('\n'),
      level: 'warning',
      duration: 12000,
    });
  }

  // Dispose all client-side terminals without telling the server (these tabIds
  // belong to a process that is gone) and without clearing inspector instances,
  // whose history must survive the restart.
  function _teardownAllTabsLocal() {
    for (const [tabId, tab] of tabs) {
      dismissAskModalsForTab(tabId);
      _scrollbackLoaded.delete(tabId);
      _dropTabView(tabId, tab);
    }
    tabs.clear();
    activeTabId = null;
    for (const timer of _pendingRemoval.values()) clearTimeout(timer);
    _pendingRemoval.clear();
  }

  // The server owns the tab list: it persists which tabs were open and respawns
  // them itself at boot. This is therefore a pure sync — adopt whatever the server
  // reports. There is no client-side recovery left to race, so two dashboard
  // windows can no longer each resume the same session.
  function handleTabList(serverTabs, bootId, droppedTabs) {
    _reportDroppedTabs(droppedTabs);

    // A changed bootId means this is a different server process than the one we
    // last synced with. Our tabIds embed the old process's bootId and can never
    // be re-bound, so drop the orphaned terminals before adopting the new list.
    const knownBootId = _loadBootId();
    const restarted = !!(knownBootId && bootId && knownBootId !== bootId);
    if (bootId) _saveBootId(bootId);
    if (restarted) _teardownAllTabsLocal();

    const serverIds = new Set(serverTabs.map(t => t.tabId));
    for (const [tabId] of tabs) {
      if (!serverIds.has(tabId)) removeTab(tabId);
    }
    for (const st of serverTabs) {
      const tab = ensureTab(st.tabId, kindOf(st), { settings: st.settings || {}, ...(st.sessId ? { sessId: st.sessId } : {}), title: st.title || null, cwd: st.cwd });
      tab.status = st.status;
      tab.cwd = st.cwd;
      tab.title = st.title || null;
      tab.settings = st.settings || {};
      tab.pausing = st.pausing === true;
      if (st.instanceId) tab.instanceId = st.instanceId;
      if (st.sessId) tab.sessId = st.sessId;
      if (st.autoMemory != null) tab.autoMemory = st.autoMemory;
      if (st.state) tab.sdkState = st.state;
      if (typeof st.costUsd === 'number') tab.costUsd = st.costUsd;
      if (isSdk(tab)) window.sdkPanel?.update(st.tabId, sdkInfo(tab));
    }
    if (!activeTabId && !_sessionsPinned && tabs.size > 0) {
      const first = firstHomeTabId();
      if (first) switchTab(first);
    }
    renderTabStrip();
    if (sessionsShown()) {
      if (sessionsView) sessionsView.style.display = '';
      requestSavedSessions();
    }
    window.inspectorModule?.renderInspectorTabStrip?.();
  }

  // Called with the Inspector's streaming instances; with none (an SDK state
  // change, a tab strip render) it re-applies the last set.
  let _streamingInstances = new Set();
  function updateStreamingState(streamingInstances) {
    if (streamingInstances) _streamingInstances = streamingInstances;
    if (!tabStrip) return;
    // The host shows the dot on the strip button and Desks on its own tabs;
    // only a tab at home counts toward the CLIs header tab.
    let anyStreaming = false;
    for (const [tabId, tab] of tabs) {
      const instanceId = tab.instanceId;
      const streaming = (instanceId ? _streamingInstances.has(instanceId) : false)
        || (isSdk(tab) && !!window.sdkPanel?.isBusy(tabId));
      if (tab.key) tabHost.setBusy(tab.key, streaming);
      if (streaming && !(tab.key && tabHost.isOnDesk(tab.key))) anyStreaming = true;
    }
    const cliHeaderTab = document.querySelector('[data-view="claude"]');
    if (cliHeaderTab) cliHeaderTab.classList.toggle('instance-running', anyStreaming);
  }

  // --- AskUserQuestion overlay ---

  function getAskLayer() {
    let layer = document.getElementById('ask-modal-layer');
    if (!layer) {
      layer = document.createElement('div');
      layer.id = 'ask-modal-layer';
      document.body.appendChild(layer);
    }
    return layer;
  }

  function makeAskDraggable(modal, handle) {
    let startX = 0, startY = 0, baseLeft = 0, baseTop = 0, dragging = false;
    handle.addEventListener('pointerdown', (e) => {
      if (e.target.closest('button, input, textarea, select, a')) return;
      dragging = true;
      const rect = modal.getBoundingClientRect();
      baseLeft = rect.left;
      baseTop = rect.top;
      startX = e.clientX;
      startY = e.clientY;
      modal.style.left = baseLeft + 'px';
      modal.style.top = baseTop + 'px';
      modal.style.transform = 'none';
      handle.setPointerCapture(e.pointerId);
      e.preventDefault();
    });
    handle.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      const maxLeft = window.innerWidth - 60;
      const maxTop = window.innerHeight - 40;
      const left = Math.min(Math.max(0, baseLeft + (e.clientX - startX)), maxLeft);
      const top = Math.min(Math.max(0, baseTop + (e.clientY - startY)), maxTop);
      modal.style.left = left + 'px';
      modal.style.top = top + 'px';
    });
    const end = (e) => {
      if (!dragging) return;
      dragging = false;
      try { handle.releasePointerCapture(e.pointerId); } catch {}
    };
    handle.addEventListener('pointerup', end);
    handle.addEventListener('pointercancel', end);
  }

  function showAskModal(askId, forms, meta) {
    dismissAskModal(askId);
    meta = meta || {};

    const layer = getAskLayer();
    const modal = document.createElement('div');
    modal.className = 'cli-ask-modal';

    // Cascade each new modal so multiple are all visible.
    const offset = (_askCascade++ % 6) * 28;
    modal.style.left = `calc(50% + ${offset}px)`;
    modal.style.top = `${80 + offset}px`;

    const header = document.createElement('div');
    header.className = 'cli-ask-header';
    const folder = meta.cwd ? meta.cwd.split('/').filter(Boolean).pop() : null;
    const titleText = meta.title || folder || 'Question';
    const titleEl = document.createElement('span');
    titleEl.className = 'cli-ask-header-title';
    titleEl.textContent = titleText;
    header.appendChild(titleEl);
    if (meta.cwd) {
      const pathEl = document.createElement('span');
      pathEl.className = 'cli-ask-header-path';
      pathEl.textContent = meta.cwd;
      header.appendChild(pathEl);
    }
    // An ask from a session on another machine: its own colour and a
    // "Remote · host · session" line (meta.remoteLabel, capped, text only).
    if (meta.remoteLabel) {
      modal.classList.add('cli-ask-remote');
      header.insertBefore(window.remoteAsk.remoteLabelEl(document, meta.remoteLabel, 'cli-ask-header-remote'), titleEl);
    }
    modal.appendChild(header);
    // The server refused the last answer to this ask (ask:answerError).
    if (meta.error) {
      const errEl = document.createElement('div');
      errEl.className = 'cli-ask-error';
      errEl.textContent = `Answer not accepted: ${meta.error}`;
      modal.appendChild(errEl);
    }

    // An external ask's answer names its tab (remoteAsk.askAnswerMsg).
    const sendAnswer = (toolUseId, answer, files) => {
      sendWs(window.remoteAsk.askAnswerMsg(meta.ask, meta.externalTab, toolUseId, answer, files));
      _sentAnswers.set(toolUseId, { askId, forms, meta, answer, files });
    };
    const CANCELLED = [{ id: '_cancelled', question: '', answer: 'cancelled' }];

    // The New CLI ask (orchestration.askMode) draws its own dialog (new-cli.js).
    const nc = forms.length === 1 && forms[0].formData?.kind === 'new-cli' && window.newCliDialog;
    if (nc) {
      const f = forms[0];
      if (!meta.title || meta.title === 'New CLI') titleEl.textContent = 'New session';
      modal.classList.add('ncd-modal');
      const dlg = window.newCliDialog.render(f.formData.newCli, {
        uid: askId,
        onSubmit: (answer) => {
          sendAnswer(f.toolUseId, answer);
          dismissAskModal(askId);
        },
        onCancel: () => {
          sendAnswer(f.toolUseId, CANCELLED);
          dismissAskModal(askId);
        },
      });
      modal.appendChild(dlg.el);
      makeAskDraggable(modal, header);
      layer.appendChild(modal);
      pendingAskOverlays.set(askId, { overlayEl: modal, tabId: meta.tabId || null });
      renderTabStrip();
      dlg.focus();
      return;
    }

    const isSingle = forms.length === 1;
    const binders = [];

    if (!isSingle) {
      const tabBar = document.createElement('div');
      tabBar.className = 'cli-ask-tabs';
      forms.forEach((f, idx) => {
        const t = document.createElement('button');
        t.className = 'cli-ask-tab' + (idx === 0 ? ' active' : '');
        t.textContent = f.formData.title || `Question ${idx + 1}`;
        t.addEventListener('click', () => {
          tabBar.querySelectorAll('.cli-ask-tab').forEach(b => b.classList.remove('active'));
          t.classList.add('active');
          body.querySelectorAll('.cli-ask-form-panel').forEach(p => p.classList.remove('active'));
          body.children[idx].classList.add('active');
        });
        tabBar.appendChild(t);
      });
      modal.appendChild(tabBar);
    }

    const body = document.createElement('div');
    body.className = 'cli-ask-body';

    forms.forEach((f, idx) => {
      const panel = document.createElement('div');
      if (isSingle) {
        panel.style.display = 'block';
      } else {
        panel.className = 'cli-ask-form-panel' + (idx === 0 ? ' active' : '');
        panel.classList.add('ask-external-submit');
      }
      if (isSingle && !f.formData.cancelLabel) f.formData.cancelLabel = 'Cancel';
      // A remote ask may not load this machine's files or outside URLs.
      const formOpts = { cwd: meta.cwd, remote: meta.remote === true };
      panel.innerHTML = askFormBuildHTML(f.formData, formOpts);

      const binder = askFormBind(panel, f.formData, isSingle ? {
        onSubmit: (answer, files) => {
          sendAnswer(f.toolUseId, answer, files);
          dismissAskModal(askId);
        },
        onCancel: () => {
          sendAnswer(f.toolUseId, CANCELLED);
          dismissAskModal(askId);
        },
      } : {
        onSubmit: () => {},
        onCancel: () => {},
      }, formOpts);
      binders.push({ binder, form: f });
      body.appendChild(panel);
    });

    modal.appendChild(body);

    if (!isSingle) {
      const footer = document.createElement('div');
      footer.className = 'cli-ask-footer';
      const cancelBtn = document.createElement('button');
      cancelBtn.className = 'ask-cancel-btn';
      cancelBtn.textContent = 'Cancel';
      cancelBtn.addEventListener('click', () => {
        for (const { binder, form } of binders) {
          binder.disableForm();
          sendAnswer(form.toolUseId, CANCELLED);
        }
        dismissAskModal(askId);
      });
      footer.appendChild(cancelBtn);

      const submitBtn = document.createElement('button');
      submitBtn.className = 'ask-submit-btn';
      submitBtn.textContent = 'Submit All';
      submitBtn.disabled = true;

      const updateReady = () => {
        submitBtn.disabled = !binders.every(b => b.binder.checkReady());
      };

      const observer = new MutationObserver(updateReady);
      observer.observe(body, { subtree: true, attributes: true, childList: true, characterData: true });
      body.addEventListener('input', updateReady);
      body.addEventListener('change', updateReady);
      setTimeout(updateReady, 0);

      submitBtn.addEventListener('click', () => {
        for (const { binder, form } of binders) {
          const answer = binder.collectAnswers();
          const files = binder.getFileData();
          sendAnswer(form.toolUseId, answer, files);
          binder.disableForm();
        }
        dismissAskModal(askId);
      });
      footer.appendChild(submitBtn);
      modal.appendChild(footer);
    }

    const entry = { overlayEl: modal, tabId: meta.tabId || null, expired: false, expire: null, setLateBusy: null };

    // The asking tool call ended (ask:expired, or replayed with ask:question):
    // switched in place, so what the owner typed stays. The form's own buttons
    // give way to "Send as message" (ask:late) and "Discard" (ask:discard).
    let expiredText = null;
    const expiredLine = (info) => `This question expired at ${askClock(info?.at)} — the session moved on${info?.reason ? ` (${info.reason})` : ''}`;
    entry.expire = (info) => {
      // Expired already: a more precise reason replaces the banner's.
      if (entry.expired) { if (expiredText) expiredText.textContent = expiredLine(info); return; }
      entry.expired = true;
      modal.classList.add('cli-ask-expired-mode');
      const banner = document.createElement('div');
      banner.className = 'cli-ask-expired';
      const text = document.createElement('div');
      text.className = 'cli-ask-expired-text';
      text.textContent = expiredLine(info);
      expiredText = text;
      banner.appendChild(text);
      // Submitted just as it expired: the form is empty again, the answer sent is kept.
      const stored = meta.sentAnswers || [];
      if (stored.length) {
        const parts = [];
        for (const s of stored) {
          for (const a of s.answer || []) parts.push(a.question ? `${a.question}: ${askAnswerText(a.answer)}` : askAnswerText(a.answer));
        }
        const sum = document.createElement('div');
        sum.className = 'cli-ask-expired-answer';
        sum.textContent = `Your answer: ${parts.join('; ')}`;
        banner.appendChild(sum);
        // Those forms are not what gets sent: read-only.
        for (const { binder, form } of binders) if (stored.some(x => x.toolUseId === form.toolUseId)) binder.disableForm();
      }
      const actions = document.createElement('div');
      actions.className = 'cli-ask-expired-actions';
      const discardBtn = document.createElement('button');
      discardBtn.className = 'ask-cancel-btn cli-ask-late-discard';
      discardBtn.textContent = 'Discard';
      const sendBtn = document.createElement('button');
      sendBtn.className = 'ask-submit-btn cli-ask-late-send';
      sendBtn.textContent = 'Send as message';
      const setBusy = (busy) => { sendBtn.disabled = busy; discardBtn.disabled = busy; };
      entry.setLateBusy = setBusy;

      sendBtn.addEventListener('click', () => {
        // Collected the way Submit does; not ready is still sent (partial beats none).
        const lates = binders.map(({ binder, form }) => {
          const s = stored.find(x => x.toolUseId === form.toolUseId);
          return s
            ? { toolUseId: form.toolUseId, answer: s.answer, files: s.files ?? null }
            : { toolUseId: form.toolUseId, answer: binder.collectAnswers(), files: binder.getFileData() };
        });
        const go = () => {
          setBusy(true);
          for (const l of lates) sendWs({ type: 'ask:late', toolUseId: l.toolUseId, answer: l.answer, files: l.files });
        };
        const allEmpty = lates.every(l => !l.files?.length && (l.answer || []).every(a => askAnswerEmpty(a.answer)));
        const confirm = window.dashboard.showConfirm;
        if (!allEmpty || !confirm) { go(); return; }
        setBusy(true);
        confirm('Every answer is empty. Send it as a message anyway?', { confirmLabel: 'Send' })
          .then((ok) => { if (ok) go(); else setBusy(false); });
      });
      discardBtn.addEventListener('click', () => {
        setBusy(true);
        for (const { form } of binders) sendWs({ type: 'ask:discard', toolUseId: form.toolUseId });
      });
      actions.appendChild(discardBtn);
      actions.appendChild(sendBtn);
      banner.appendChild(actions);
      modal.insertBefore(banner, header.nextSibling);
    };

    makeAskDraggable(modal, header);
    layer.appendChild(modal);
    pendingAskOverlays.set(askId, entry);
    if (meta.expired) entry.expire(meta.expired);
    renderTabStrip();
  }

  // "HH:MM" (local, 24h) of an ISO time; now when it does not parse.
  function askClock(at) {
    let d = new Date(at);
    if (isNaN(d.getTime())) d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return `${p(d.getHours())}:${p(d.getMinutes())}`;
  }
  const askAnswerEmpty = (v) => v == null || (typeof v === 'string' && !v.trim()) || (Array.isArray(v) && v.length === 0);
  const askAnswerText = (v) => Array.isArray(v) ? v.join(', ') : String(v ?? '');

  function dismissAskModal(askId) {
    const pending = pendingAskOverlays.get(askId);
    if (pending) {
      pending.overlayEl.remove();
      pendingAskOverlays.delete(askId);
      renderTabStrip();
    }
  }

  function dismissAskModalsForTab(tabId, { keepExpired = false } = {}) {
    for (const [askId, pending] of pendingAskOverlays) {
      if (pending.tabId === tabId && !(keepExpired && pending.expired)) {
        pending.overlayEl.remove();
        pendingAskOverlays.delete(askId);
      }
    }
    renderTabStrip();
  }

  function handleAskMessage(msg) {
    switch (msg.type) {
      case 'ask:question': {
        const askId = msg.askId || (msg.toolUseIds && msg.toolUseIds[0]);
        if (!askId) return;
        // Replayed as expired while its form is open: switch in place, keep what was typed.
        const open = pendingAskOverlays.get(askId);
        if (msg.expired && open?.expire) { open.expire(msg.expired); renderTabStrip(); break; }
        const tab = tabs.get(msg.tabId ?? msg.remote?.tabId);
        showAskModal(askId, msg.forms || [], {
          title: msg.title, cwd: msg.cwd, tabId: msg.tabId,
          remoteLabel: window.remoteAsk?.remoteAskLabel(msg) || null,
          remote: msg.host != null,
          ask: msg, externalTab: tab?.external === true || !!tab?.settings?.externalHost,
          expired: msg.expired || null,
        });
        break;
      }
      case 'ask:expired': {
        // Only an open form changes; none open means nothing to show.
        const open = pendingAskOverlays.get(msg.askId);
        if (!open?.expire) break;
        open.expire({ at: msg.at, reason: msg.reason });
        renderTabStrip();
        break;
      }
      case 'ask:answered':
      case 'ask:closed': {
        if (msg.askId) dismissAskModal(msg.askId);
        for (const [id, sent] of _sentAnswers) if (id === msg.askId || sent.askId === msg.askId) _sentAnswers.delete(id);
        break;
      }
      case 'ask:lateResult': {
        // Only to the dashboard that pressed Send as message / Discard.
        const level = !msg.ok ? 'error' : msg.how === 'queued-not-running' ? 'warning' : 'info';
        const message = String((msg.ok ? msg.message : msg.message || msg.error) || (msg.ok ? 'Sent' : 'Failed'));
        window.dashboard.showToast?.({ message, level });
        if (!msg.ok) pendingAskOverlays.get(msg.askId)?.setLateBusy?.(false);
        break;
      }
      case 'ask:answerError': {
        // Not answered after all: the form comes back with the server's reason.
        const sent = _sentAnswers.get(msg.toolUseId);
        const error = String(msg.error || 'refused');
        if (!sent) { window.dashboard.showToast?.({ message: `Answer not accepted: ${error}`, level: 'error' }); break; }
        _sentAnswers.delete(msg.toolUseId);
        // A multi-form ask is refused form by form: show it once.
        if (pendingAskOverlays.has(sent.askId)) break;
        if (msg.expired) {
          // Submitted just as the call ended: back expired, with the answer that was sent.
          const sentAnswers = [{ toolUseId: msg.toolUseId, answer: sent.answer, files: sent.files }];
          for (const [id, s] of _sentAnswers) if (s.askId === sent.askId) sentAnswers.push({ toolUseId: id, answer: s.answer, files: s.files });
          showAskModal(sent.askId, sent.forms, { ...sent.meta, error: null, expired: msg.expired, sentAnswers });
          break;
        }
        showAskModal(sent.askId, sent.forms, { ...sent.meta, error });
        break;
      }
    }
  }


  window.dashboard.registerModule?.('orchestration:', (msg) => {
    if (msg.type === 'orchestration:run') { window.sdkPanel?.onRunUpdate(msg); window.ownerItems?.onRunUpdate(msg); }
    if (msg.type === 'orchestration:run') requestSavedSessions(1000);
  });

  // The Sessions tab is there before the first tab list arrives.
  renderTabStrip();
  renderSessions();
  _mobileBar?.onTabChange(null);

  // Expose module
  window.cliModule = { handleMessage, handleAskMessage, cliMenuItems, tabs, updateStreamingState, switchTab, computeTabLabel, modelPickerOptions, fillModelMapSelect, tabHost };
})();
