/* CLI-session Mini App — the phone surface for agent interactions.

   Stateless by construction, like public/vista/: Telegram kills backgrounded
   webviews, so the server is the source of truth and the only client state is
   which session is open.

   Three pages, picked from the URL on boot (docs/miniapp-voice.md):
   - hub (no params, the home page): GET api/hub every 3 s → the remote
     sessions' questions no run holds (answered over api/remote/answer), then
     one card per live agent session or orchestrator run: its state, its voice
     mode, question and finished badges and the last line of its lane. A tap on
     a card is the user gesture that unlocks audio, then opens that session.
   - session (?voice=<sessId>[&app=] or ?run=<runId>): tg-voice.js's voice view
     of ONE session (its stream, its lane, mic, text, a run's workers and
     follow toggle). The hub is polled every 5 s for the header and the
     finished badge (cleared with api/hub/seen while the session is in view).
     Back (Telegram's BackButton or the header ‹) returns to the hub; leaving
     closes the stream and the session stays on in text mode.
   - launch (?launch=<proposalId>): tg-voice.js's launch view, which ends in
     the session view.
   Every page posts api/presence (tg-presence.js): a sign of life every 10 s
   while visible, one { away: true } when hidden.

   Auth and the bearer live in /pro/tg-common/miniapp.js. All server text is
   set with textContent. */
(function () {
  'use strict';

  var TICK_MS = 1000;
  var HUB_POLL_MS = 3000;
  var ITEM_POLL_MS = 5000;

  var el = function (id) { return document.getElementById(id); };
  var titleEl = el('title');
  var statusPill = el('status-pill');
  var backBtn = el('back-btn');
  var bannerEl = el('banner');
  var pickerEl = el('picker');
  var hubList = el('hub-list');
  var remoteEl = el('remote-list');
  var voiceEl = el('voice');

  var app = window.VcMiniApp.create({
    base: 'api',
    // Unchanged from the pre-tg-common client so an open webview keeps its
    // token; distinct from Vista's (headers and storage are origin-global).
    storageKey: 'vcTgToken',
    header: 'X-TG-Session',
    onStatus: function (cls, text) { if (cls === 'error') showBanner(text, 'net'); },
  });
  var tg = app.tg;
  var hasTgBack = !!(tg && tg.BackButton && tg.isVersionAtLeast && tg.isVersionAtLeast('6.1'));

  var view = 'hub';       // 'hub' | 'item' (a session in view) | 'launch'
  var items = [];         // GET hub `sessions`
  var hubLoaded = false;
  var hubSig = '';
  var inView = null;      // the session in view: { key, sessId, runId, app, title }
  var remoteGroups = [];  // GET hub `remote`: the asks no run holds, peer → session
  var remoteLayout = null;
  var remoteCards = new Map();          // peer + session tab → { el, stateEl }
  var remoteAnswered = Object.create(null);
  var remoteSeen = Object.create(null);
  var inflight = false;
  var again = false;      // a refresh was asked for while a fetch was in flight
  var lastFetch = 0;
  var failCount = 0;
  var retryAt = 0;
  var bannerKind = null;
  var toastTimer = null;
  var started = false;
  var seenInflight = null;

  var params = new URLSearchParams(location.search);
  var deepLaunch = params.get('launch');
  var deepVoice = params.get('voice');
  var deepRun = params.get('run');

  // --- small helpers -----------------------------------------------------------

  function toMs(v) {
    if (v == null || v === '') return null;
    if (typeof v === 'number') return v < 1e12 ? v * 1000 : v;
    var n = Date.parse(v);
    return isNaN(n) ? null : n;
  }

  function clock(ms) {
    return ms ? new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
  }

  function relTime(v) {
    var ms = toMs(v);
    if (!ms) return '';
    var d = Date.now() - ms;
    if (d < 60000) return 'just now';
    if (d < 3600000) return Math.round(d / 60000) + ' min ago';
    if (d < 86400000) return clock(ms);
    return new Date(ms).toLocaleDateString([], { day: 'numeric', month: 'short' });
  }

  function oneLine(s, max) {
    s = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
    return s.length > max ? s.slice(0, max - 1) + '…' : s;
  }

  function tick0() {
    try { tg && tg.HapticFeedback && tg.HapticFeedback.selectionChanged(); } catch (e) { /* optional */ }
  }

  // --- banner: network trouble (sticky) and action results (toast) ------------

  function showBanner(text, kind) {
    bannerKind = kind;
    bannerEl.textContent = text;
    bannerEl.hidden = false;
    if (toastTimer) { clearTimeout(toastTimer); toastTimer = null; }
  }
  function hideBanner(kind) {
    if (kind && bannerKind !== kind) return;
    bannerEl.hidden = true;
    bannerKind = null;
  }
  function toast(text) {
    if (bannerKind === 'net') return; // the connection problem is the more important line
    showBanner(text, 'toast');
    toastTimer = setTimeout(function () { hideBanner('toast'); }, 2600);
  }

  // A remote session's question is answered naming its tab, as core requires
  // of the dashboard (and the server of the Mini App).
  function answerBody(p, answer) {
    var body = { askId: p.askId, answer: answer };
    if (p.remote && typeof p.remote.tabId === 'string') body.tabId = p.remote.tabId;
    return body;
  }

  // --- question form (the same field set as the dashboard's ask form) --------

  // Only inline images: any other src is a master path the webview can't load.
  var DATA_IMAGE = /^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+\/]+={0,2}$/;

  function plainCap(s, n) {
    return String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim().slice(0, n);
  }

  // A relayed ask's text was escaped for core's markdown renderer (mdText);
  // shown here with textContent, so undo it.
  function unMd(s) {
    if (s == null) return s;
    return String(s).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#58;/g, ':').replace(/&#46;/g, '.').replace(/&amp;/g, '&')
      .replace(/\\([\\[\]`])/g, '$1');
  }

  function imageNode(src, caption) {
    if (typeof src !== 'string' || !DATA_IMAGE.test(src)) return null;
    var fig = document.createElement('figure');
    fig.className = 'q-image';
    var img = document.createElement('img');
    img.alt = '';
    img.src = src;
    fig.appendChild(img);
    if (caption) {
      var cap = document.createElement('figcaption');
      cap.textContent = caption;
      fig.appendChild(cap);
    }
    return fig;
  }

  // submitAnswer(answer) → Promise; answered() after it succeeded.
  function buildForm(p, total, submitAnswer, answered) {
    var wrap = document.createElement('div');
    var fd = p.formData || {};
    var questions = p.questions || [];
    // answers[qid] = current value
    var answers = {};
    var remote = p.remote && typeof p.remote === 'object' ? p.remote : null;
    var shown = remote ? unMd : function (s) { return s; };

    if (remote) {
      wrap.className = 'q-remote';
      var rl = document.createElement('div');
      rl.className = 'q-remote-label';
      rl.textContent = ['Remote', plainCap(remote.host, 100), plainCap(remote.session, 120)].filter(Boolean).join(' · ');
      wrap.appendChild(rl);
    }

    var h = document.createElement('h3');
    h.textContent = shown(fd.title) || 'A question for you';
    if (total > 1) {
      var cnt = document.createElement('span');
      cnt.className = 'q-count';
      cnt.textContent = '1 of ' + total;
      h.appendChild(cnt);
    }
    wrap.appendChild(h);
    if (fd.description) {
      var d = document.createElement('div');
      d.className = 'q-desc';
      d.textContent = shown(fd.description);
      wrap.appendChild(d);
    }

    var blocks = [];
    // An option's face: its image (data: only), label, description; the
    // answer stays o.label as sent.
    function optionFace(b, o) {
      var img = imageNode(typeof o.image === 'string' ? o.image : o.image && o.image.src);
      if (img) b.appendChild(img);
      var t = document.createElement('span');
      t.textContent = shown(o.label);
      b.appendChild(t);
      if (o.description) {
        var od = document.createElement('small');
        od.className = 'q-opt-desc';
        od.textContent = shown(o.description);
        b.appendChild(od);
      }
    }

    function optionButtons(block, opts, pick) {
      var box = document.createElement('div');
      box.className = 'q-options';
      opts.forEach(function (o) {
        var b = document.createElement('button');
        b.type = 'button';
        optionFace(b, o);
        b.onclick = function () {
          pick(o);
          box.querySelectorAll('button').forEach(function (x) { x.classList.toggle('selected', x === b); });
          tick0();
          refreshVisibility();
        };
        box.appendChild(b);
      });
      block.appendChild(box);
    }

    questions.forEach(function (q) {
      var block = document.createElement('div');
      block.className = 'q-block';
      block.dataset.qid = q.id;
      var label = document.createElement('div');
      label.className = 'q-label';
      label.textContent = shown(q.question) || q.id;
      block.appendChild(label);
      (Array.isArray(q.images) ? q.images : []).forEach(function (im) {
        var fig = im && imageNode(im.src, im.caption ? shown(String(im.caption)) : '');
        if (fig) block.appendChild(fig);
      });
      if (q.defaultValue !== undefined) answers[q.id] = q.defaultValue;

      var type = q.type || 'text';
      var inp;
      if (type === 'select' || type === 'confirm' || (type === 'dropdown' && (q.options || []).length <= 8)) {
        var opts = type === 'confirm' ? [{ label: 'Yes' }, { label: 'No' }] : (q.options || []);
        optionButtons(block, opts, function (o) { answers[q.id] = type === 'confirm' ? (o.label === 'Yes') : o.label; });
      } else if (type === 'toggle') {
        optionButtons(block, [{ label: 'Yes', v: true }, { label: 'No', v: false }], function (o) { answers[q.id] = o.v; });
      } else if (type === 'multiselect') {
        var box = document.createElement('div');
        box.className = 'q-options';
        answers[q.id] = Array.isArray(answers[q.id]) ? answers[q.id] : [];
        (q.options || []).forEach(function (o) {
          var b = document.createElement('button');
          b.type = 'button';
          b.className = 'q-check';
          optionFace(b, o);
          b.onclick = function () {
            var arr = answers[q.id];
            var i = arr.indexOf(o.label);
            if (i >= 0) arr.splice(i, 1); else arr.push(o.label);
            b.classList.toggle('selected', i < 0);
            tick0();
            refreshVisibility();
          };
          box.appendChild(b);
        });
        block.appendChild(box);
      } else if (type === 'dropdown') {
        var sel = document.createElement('select');
        sel.innerHTML = '<option value="" disabled selected>Choose…</option>';
        (q.options || []).forEach(function (o) {
          var opt = document.createElement('option');
          opt.value = o.label;
          opt.textContent = shown(o.label);
          sel.appendChild(opt);
        });
        sel.onchange = function () { answers[q.id] = sel.value; refreshVisibility(); };
        block.appendChild(sel);
      } else if (type === 'number') {
        inp = document.createElement('input');
        inp.type = 'number';
        if (q.min != null) inp.min = q.min;
        if (q.max != null) inp.max = q.max;
        if (q.step != null) inp.step = q.step;
        if (q.placeholder) inp.placeholder = q.placeholder;
        inp.oninput = function () { answers[q.id] = inp.value === '' ? undefined : Number(inp.value); };
        block.appendChild(inp);
      } else if (type === 'textarea') {
        inp = document.createElement('textarea');
        inp.rows = 3;
        if (q.placeholder) inp.placeholder = q.placeholder;
        inp.oninput = function () { answers[q.id] = inp.value; };
        block.appendChild(inp);
      } else if (type === 'file') {
        var note = document.createElement('div');
        note.className = 'q-unsupported';
        note.textContent = 'File upload is not available in Telegram — answer will be sent as "not available".';
        answers[q.id] = 'file upload not available via Telegram';
        block.appendChild(note);
      } else { // text
        inp = document.createElement('input');
        inp.type = 'text';
        if (q.placeholder) inp.placeholder = q.placeholder;
        inp.oninput = function () { answers[q.id] = inp.value; };
        block.appendChild(inp);
      }
      blocks.push({ q: q, block: block });
      wrap.appendChild(block);
    });

    // Minimal showIf support: equals / notEquals / includes on earlier answers.
    function refreshVisibility() {
      blocks.forEach(function (x) {
        var c = x.q.showIf;
        if (!c) return;
        var v = answers[c.questionId];
        var show = true;
        if ('equals' in c) show = v === c.equals;
        else if ('notEquals' in c) show = v !== c.notEquals;
        else if ('includes' in c) show = Array.isArray(v) && v.includes(c.includes);
        x.block.style.display = show ? '' : 'none';
      });
    }
    refreshVisibility();

    var submitRow = document.createElement('div');
    submitRow.className = 'q-submit';
    var submit = document.createElement('button');
    submit.type = 'button';
    submit.textContent = fd.submitLabel || 'Submit';
    var cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'ghost';
    cancel.textContent = fd.cancelLabel || 'Cancel';

    async function send(answer, btn, idle) {
      submit.disabled = cancel.disabled = true;
      try {
        await submitAnswer(answer);
        app.haptic('success');
        answered();
        refreshNow();
      } catch (e) {
        app.haptic('error');
        submit.disabled = cancel.disabled = false;
        btn.textContent = 'Failed: ' + e.message;
        setTimeout(function () { btn.textContent = idle; }, 2400);
      }
    }

    submit.onclick = function () {
      var payload = questions
        .filter(function (q) {
          var b = blocks.find(function (x) { return x.q === q; });
          return !b || b.block.style.display !== 'none';
        })
        .map(function (q) { return { id: q.id, question: q.question || '', answer: answers[q.id] !== undefined ? answers[q.id] : '' }; });
      var missing = payload.find(function (a) {
        var q = questions.find(function (x) { return x.id === a.id; });
        var required = !q || q.required !== false;
        return required && (a.answer === '' || a.answer === undefined || (Array.isArray(a.answer) && !a.answer.length));
      });
      if (missing) {
        app.haptic('warning');
        submit.textContent = 'Please answer all questions';
        setTimeout(function () { submit.textContent = fd.submitLabel || 'Submit'; }, 1600);
        return;
      }
      send(payload, submit, fd.submitLabel || 'Submit');
    };
    cancel.onclick = function () {
      send([{ id: '_cancelled', question: '', answer: 'cancelled' }], cancel, fd.cancelLabel || 'Cancel');
    };
    submitRow.appendChild(submit);
    submitRow.appendChild(cancel);
    wrap.appendChild(submitRow);
    return wrap;
  }

  function mk(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = String(text);
    return e;
  }

  function setStatus(cls, text) {
    statusPill.className = 'pill ' + (cls || '');
    statusPill.textContent = text;
  }

  // --- hub: one card per live agent session or run ------------------------------

  // The hub's `state` → the pill class (tg-session.css) and the words.
  var STATE_LOOK = {
    busy: { cls: 'working', text: 'working' },
    awaiting: { cls: 'waiting', text: 'waiting for an answer' },
    idle: { cls: 'idle', text: 'idle' },
    pausing: { cls: 'pausing', text: 'pausing' },
    paused: { cls: 'paused', text: 'paused' },
    exited: { cls: 'exited', text: 'exited' },
  };
  function stateLook(state) { return STATE_LOOK[state] || { cls: '', text: plainCap(state, 20) || 'unknown' }; }

  var LAST_ICON = { heard: '🎙', said: '🔊', sent: '➜', asked: '❓', answered: '✔' };
  var VOICE_WORD = { off: 'voice off', text: 'voice text', audio: 'voice audio', unavailable: 'voice unavailable' };

  // "run · 3 workers (1 busy)" for a run, the app's name for a session.
  function kindLine(it) {
    if (it.kind === 'run') {
      var w = it.workers;
      if (!w || typeof w.total !== 'number') return 'run';
      return 'run · ' + w.total + ' worker' + (w.total === 1 ? '' : 's') + ' (' + (Number(w.busy) || 0) + ' busy)';
    }
    return plainCap(it.app, 60) || 'session';
  }

  function hubCard(it) {
    var q = Number(it.question) || 0;
    var look = stateLook(it.state);
    var b = mk('button', 'hub-card' + (q > 0 ? ' asking' : '') + (it.finished ? ' finished' : ''));
    b.type = 'button';
    b.dataset.key = String(it.key);
    var head = mk('div', 'hc-head');
    head.appendChild(mk('span', 'hc-title', plainCap(it.title, 120) || kindLine(it)));
    head.appendChild(mk('span', 'pill ' + look.cls, look.text));
    var meta = mk('div', 'hc-meta');
    meta.appendChild(mk('span', 'hc-kind', kindLine(it)));
    var chip = mk('span', 'chip voice-' + plainCap(it.voice, 20).replace(/[^a-z]/g, ''), VOICE_WORD[it.voice] || 'voice ' + plainCap(it.voice, 20));
    if (it.reason) chip.title = plainCap(it.reason, 200);
    meta.appendChild(chip);
    if (q > 0) meta.appendChild(mk('span', 'badge ask', '❓ ' + q));
    if (it.finished) meta.appendChild(mk('span', 'badge done', '● finished'));
    b.appendChild(head);
    b.appendChild(meta);
    if (it.last && it.last.text) {
      var last = mk('div', 'hc-last');
      last.appendChild(mk('span', 'hc-ic', LAST_ICON[it.last.kind] || '•'));
      last.appendChild(mk('span', 'hc-text', oneLine(it.last.text, 160)));
      var when = relTime(it.last.at);
      if (when) last.appendChild(mk('span', 'hc-time', when));
      b.appendChild(last);
    }
    return b;
  }

  function renderHub() {
    renderRemote();
    var sig = JSON.stringify(items) + '|' + hubLoaded + '|' + Math.floor(Date.now() / 60000); // minute tick keeps "5 min ago" honest
    if (sig === hubSig) return;
    hubSig = sig;
    if (!hubLoaded) { hubList.replaceChildren(mk('div', 'empty', 'Loading…')); return; }
    if (!items.length) { hubList.replaceChildren(mk('div', 'empty', 'No live agent sessions. Ask Horst in the chat to start one.')); return; }
    hubList.replaceChildren.apply(hubList, items.map(hubCard));
  }

  function applyHub(data) {
    items = Array.isArray(data && data.sessions) ? data.sessions : [];
    remoteGroups = Array.isArray(data && data.remote) ? data.remote : [];
    hubLoaded = true;
  }

  // The hub's item for the session in view: by key, else by its session id.
  function currentItem() {
    if (!inView) return null;
    return items.find(function (i) { return i.key === inView.key; })
      || (inView.sessId && items.find(function (i) { return i.sessId === inView.sessId; })) || null;
  }

  function renderHeader() {
    if (view === 'hub') {
      titleEl.textContent = 'Agent sessions';
      var waiting = items.filter(function (i) { return (Number(i.question) || 0) > 0; }).length
        + remotePending().reduce(function (n, g) { return n + g.sessions.length; }, 0);
      if (!hubLoaded) setStatus('', 'connecting…');
      else if (waiting) setStatus('waiting', waiting + ' need' + (waiting === 1 ? 's' : '') + ' you');
      else setStatus('idle', items.length + ' session' + (items.length === 1 ? '' : 's'));
    } else if (view === 'item' && inView) {
      var it = currentItem();
      titleEl.textContent = plainCap(it && it.title, 120) || inView.title || inView.app || 'Session';
      if (it) { var look = stateLook(it.state); setStatus(look.cls, look.text); } else setStatus('', 'voice');
    } else if (view === 'launch') {
      setStatus('', 'voice');
    }
    syncChrome();
  }

  // --- remote sessions: the slaves' questions no run holds ----------------------

  // The groups with what is still unanswered here; everything in them is the
  // slave's, so it is only ever set as text.
  function remotePending() {
    return remoteGroups.map(function (g) {
      return {
        host: plainCap(g && g.host, 100),
        sessions: (Array.isArray(g && g.sessions) ? g.sessions : []).map(function (s) {
          return {
            key: plainCap(g.host, 100) + '\u0000' + plainCap(s && s.tabId, 200),
            session: plainCap(s && s.session, 120), state: plainCap(s && s.state, 20), costUsd: s && s.costUsd,
            asks: (Array.isArray(s && s.asks) ? s.asks : []).filter(function (a) { return a && !remoteAnswered[a.askId]; }),
          };
        }).filter(function (s) { return s.asks.length; }),
      };
    }).filter(function (g) { return g.sessions.length; });
  }

  function remoteStateLine(s) {
    var bits = [s.state || 'unknown'];
    if (typeof s.costUsd === 'number' && isFinite(s.costUsd)) bits.push('$' + s.costUsd.toFixed(2));
    return bits.join(' · ');
  }

  function remoteCard(s) {
    var card = document.createElement('div');
    card.className = 'remote-session';
    var t = document.createElement('div');
    t.className = 'rs-title';
    t.textContent = s.session || 'Remote session';
    var st = document.createElement('div');
    st.className = 'rs-state';
    card.appendChild(t);
    card.appendChild(st);
    var ask = s.asks[0];
    // One question at a time per session, like a run's.
    card.appendChild(buildForm(ask, s.asks.length, function (answer) {
      return app.api('remote/answer', { method: 'POST', body: answerBody(ask, answer) });
    }, function () {
      remoteAnswered[ask.askId] = true;
      renderRemote();
      renderHeader();
    }));
    return { el: card, stateEl: st };
  }

  // Rebuilt only when the set of questions changes, so a half-filled answer
  // survives the polls; the state lines are updated in place.
  function renderRemote() {
    var groups = remotePending();
    var fresh = false;
    groups.forEach(function (g) {
      g.sessions.forEach(function (s) {
        s.asks.forEach(function (a) { if (!remoteSeen[a.askId]) { remoteSeen[a.askId] = true; fresh = true; } });
      });
    });
    if (fresh && remoteLayout !== null) app.haptic('warning');
    var layout = groups.map(function (g) {
      return g.sessions.map(function (s) { return s.key + '\u0001' + s.asks.map(function (a) { return a.askId; }).join(','); }).join('\u0002');
    }).join('\u0003');
    if (layout !== remoteLayout) {
      remoteLayout = layout;
      var keep = new Map();
      remoteEl.textContent = '';
      if (groups.length) {
        var head = document.createElement('div');
        head.className = 'section-head';
        head.textContent = 'Remote sessions';
        remoteEl.appendChild(head);
      }
      groups.forEach(function (g) {
        var ph = document.createElement('div');
        ph.className = 'remote-peer';
        ph.textContent = g.host || 'Remote';
        remoteEl.appendChild(ph);
        g.sessions.forEach(function (s) {
          var sig = s.asks.map(function (a) { return a.askId; }).join(',');
          var c = remoteCards.get(s.key);
          if (!c || c.sig !== sig) { c = remoteCard(s); c.sig = sig; }
          keep.set(s.key, c);
          remoteEl.appendChild(c.el);
        });
      });
      remoteCards = keep;
    }
    groups.forEach(function (g) {
      g.sessions.forEach(function (s) { var c = remoteCards.get(s.key); if (c) c.stateEl.textContent = remoteStateLine(s); });
    });
    remoteEl.hidden = !groups.length;
  }

  // --- navigation ----------------------------------------------------------------

  function setView(v) {
    view = v;
    pickerEl.hidden = v !== 'hub';
    voiceEl.hidden = v === 'hub';
    renderHeader();
  }

  // Telegram's own chrome: its BackButton returns from a session to the hub;
  // outside Telegram (and as a second way) the header ‹ does the same.
  function syncChrome() {
    backBtn.hidden = view === 'hub';
    if (!hasTgBack) return;
    try { if (view === 'hub') tg.BackButton.hide(); else tg.BackButton.show(); } catch (e) { /* older Telegram clients */ }
  }

  function hubUrl() { return location.pathname + location.hash; }  // Telegram's launch data lives in the hash

  function showHub() {
    if (vc) vc.close();       // the stream closes; the session stays on in text mode
    inView = null;
    hubSig = '';
    setView('hub');
    renderHub();
    refreshNow();
  }

  function goBack() {
    if (view === 'hub') return;
    tick0();
    if (history.state && history.state.vcPush) { history.back(); return; }   // popstate → route()
    try { history.replaceState(null, '', hubUrl()); } catch (e) { /* cosmetic */ }
    showHub();
  }

  function itemQuery(it) {
    if (it.kind === 'run' && it.runId) return 'run=' + encodeURIComponent(it.runId);
    return 'voice=' + encodeURIComponent(it.sessId) + (it.app ? '&app=' + encodeURIComponent(it.app) : '');
  }

  // Opens one session in this page. opts: { push (a new history entry), gesture (a tap: unlock the audio) }.
  function openItem(it, opts) {
    opts = opts || {};
    if (!vc) { toast('Voice is not available in this page.'); return; }
    if (!it.sessId && it.kind !== 'run') { toast('That session is not running.'); return; }
    inView = { key: it.key, sessId: it.sessId || null, runId: it.runId || null, app: plainCap(it.app, 60), title: plainCap(it.title, 120) };
    if (opts.push) { try { history.pushState({ vcPush: true }, '', location.pathname + '?' + itemQuery(it) + location.hash); } catch (e) { /* cosmetic */ } }
    if (opts.gesture) vc.unlock();
    setView('item');
    if (it.kind === 'run') vc.openRun(it);
    else vc.openVoice(it.sessId, it.app || it.title || '', { noUrl: true, item: it });
    markSeen(it.key);
  }

  // The voice view opened a session by itself (the launch view's end, a resumed run): the page follows.
  function onOpen(sessId) {
    if (!inView) inView = { key: 's:' + sessId, sessId: sessId, runId: null, app: '', title: '' };
    else inView.sessId = sessId;
    if (view !== 'item') setView('item'); else renderHeader();
  }

  function markSeen(key) {
    if (!key || seenInflight === key) return;
    seenInflight = key;
    app.api('hub/seen', { method: 'POST', body: { key: key } }).catch(function () { /* a key the hub does not know */ })
      .then(function () { if (seenInflight === key) seenInflight = null; });
  }

  // The hub's answer while a session is in view: the header, the run's follow state, the finished badge.
  function applyHubInView() {
    var it = currentItem();
    if (it && inView) {
      inView.key = it.key;
      inView.runId = it.runId || inView.runId;
      inView.title = plainCap(it.title, 120);
      if (vc) vc.setItem(it);
      if (it.finished) markSeen(it.key);
    }
    renderHeader();
  }

  // The URL decides the page: ?launch= / ?voice= / ?run= / the hub. Also on Back and Forward.
  async function route() {
    var p = new URLSearchParams(location.search);
    var launch = p.get('launch'), voiceId = p.get('voice'), runId = p.get('run');
    if (launch && vc) {
      vc.close();
      inView = null;
      setView('launch');
      vc.openLaunch(launch);
    } else if (voiceId && vc) {
      openItem({ key: 's:' + voiceId, kind: 'session', sessId: voiceId, app: p.get('app') || '', title: '' }, {});
    } else if (runId && vc) {
      try {
        applyHub(await app.api('hub'));
      } catch (e) { /* the poll shows the problem */ }
      var it = items.find(function (i) { return i.runId === runId; });
      if (it) openItem(it, {});
      else {
        toast('That run is no longer available.');
        try { history.replaceState(null, '', hubUrl()); } catch (e) { /* cosmetic */ }
        showHub();
      }
    } else {
      showHub();
    }
  }

  hubList.addEventListener('click', function (e) {
    var card = e.target.closest && e.target.closest('[data-key]');
    if (!card) return;
    var it = items.find(function (i) { return i.key === card.dataset.key; });
    if (!it) return;
    tick0();
    openItem(it, { push: true, gesture: true });
  });

  backBtn.onclick = goBack;
  window.addEventListener('popstate', function () { route(); });

  // --- the voice views ---------------------------------------------------------

  var vc = window.VcTgVoice && window.VcVoicePure ? window.VcTgVoice.create({
    doc: document, win: window, nav: navigator, tg: tg, app: app, EventSource: window.EventSource,
    P: window.VcVoicePure, pickMime: window.VcAttach && window.VcAttach.pickRecorderMime,
    mount: voiceEl, videoSrc: 'keep-awake.mp4',
    // The hash carries Telegram's launch data: kept.
    setUrl: function (q) { try { history.replaceState(null, '', location.pathname + '?' + q + location.hash); } catch (e) { /* optional */ } },
    title: function (t) { if (!inView) titleEl.textContent = t; },
    onOpen: onOpen,
  }) : null;

  // --- presence: a sign of life while this page is in the foreground ---------------

  var presence = window.VcTgPresence ? window.VcTgPresence.create({
    post: function (body) { return app.api('presence', { method: 'POST', body: body }); },
    doc: document, win: window, tg: tg,
  }) : null;

  if (tg) {
    try { if (hasTgBack) tg.BackButton.onClick(goBack); } catch (e) { /* older Telegram clients */ }
    try { tg.setHeaderColor && tg.setHeaderColor('secondary_bg_color'); } catch (e) { /* optional */ }
    try { tg.disableVerticalSwipes && tg.disableVerticalSwipes(); } catch (e) { /* optional */ }
    var scheme = function () { document.documentElement.style.colorScheme = tg.colorScheme === 'light' ? 'light' : 'dark'; };
    scheme();
    try { tg.onEvent('themeChanged', scheme); } catch (e) { /* optional */ }
  }

  // --- polling -------------------------------------------------------------------

  // One fetch at a time: the hub every 3 s (5 s with a session in view); hidden = no fetch.
  async function poll() {
    if (document.hidden || inflight || view === 'launch') return;
    var now = Date.now();
    if (now < retryAt) return;
    if (now - lastFetch < (view === 'hub' ? HUB_POLL_MS : ITEM_POLL_MS)) return;
    inflight = true;
    lastFetch = now;
    try {
      applyHub(await app.api('hub'));
      if (view === 'hub') { renderHub(); renderHeader(); }
      else if (view === 'item') applyHubInView();
      failCount = 0;
      retryAt = 0;
      hideBanner('net');
    } catch (e) {
      failCount++;
      retryAt = Date.now() + Math.min(30000, 1000 * Math.pow(2, failCount - 1));
      var why = e.message === 'unauthorized' ? 'Not authorized — reopen this from the Telegram bot.'
        : (e.name === 'TypeError' ? 'Connection lost' : e.message) + ' — retrying…';
      showBanner(why, 'net');
    } finally {
      inflight = false;
      if (again) { again = false; setTimeout(refreshNow, 0); }
    }
  }

  function refreshNow() {
    if (inflight) { again = true; return; }
    lastFetch = 0;
    retryAt = 0;
    poll();
  }

  // Boot's tick, after the sign-in: the first one starts presence and picks the page from the URL.
  function onTick() {
    if (!started) {
      started = true;
      if (presence) presence.start();
      route();
    }
    if (vc && view !== 'hub') vc.tick();
    poll();
  }

  document.addEventListener('visibilitychange', function () {
    if (!document.hidden) refreshNow();
  });

  setView(deepLaunch ? 'launch' : (deepVoice || deepRun) ? 'item' : 'hub');
  if (view === 'hub') renderHub();
  app.boot(onTick, TICK_MS);
})();
