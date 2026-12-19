(function () {
  if (window.__mdNavInstalled) return;
  window.__mdNavInstalled = true;

  // Unregister service worker so future reloads also receive this navigation bridge.
  try {
    if (navigator.serviceWorker && navigator.serviceWorker.getRegistrations) {
      navigator.serviceWorker.getRegistrations().then(function (regs) {
        regs.forEach(function (r) { try { r.unregister(); } catch (e) {} });
      }).catch(function () {});
    }
    if (window.caches && window.caches.keys) {
      window.caches.keys().then(function (keys) {
        keys.forEach(function (k) {
          if (k.indexOf('macro-deck-shell-') === 0) {
            try { window.caches.delete(k); } catch (e) {}
          }
        });
      }).catch(function () {});
    }
  } catch (e) {}

  var state = {
    authHeader: null,
    activeSocket: null,
    profiles: [],
    foldersByProfile: {},
    activeProfileId: null,
    activeFolderId: null,
    lastRefreshAt: 0,
    refreshing: false,
    isTransitioning: false
  };

  // In-memory decoded bitmap pin cache so Chromium never evicts icons on page switch.
  var pinnedImages = new Map();
  var MAX_PINNED_IMAGES = 250;

  function safeLog(msg) {
    try { console.log('[md-nav] ' + msg); } catch (e) {}
  }

  function injectStyles() {
    if (document.getElementById('md-nav-styles')) return;
    var style = document.createElement('style');
    style.id = 'md-nav-styles';
    style.textContent = [
      'html, body { overflow: hidden !important; overscroll-behavior: none !important; }',
      '.wc-deck { will-change: transform, opacity; transform: translate3d(0,0,0); backface-visibility: hidden; }'
    ].join('\n');
    (document.head || document.documentElement).appendChild(style);
  }

  function sortByOrder(list) {
    return (list || []).slice().sort(function (a, b) {
      var oa = typeof a.order === 'number' ? a.order : 0;
      var ob = typeof b.order === 'number' ? b.order : 0;
      if (oa !== ob) return oa - ob;
      return String(a.name || '').localeCompare(String(b.name || ''));
    });
  }

  function getDeckEl() {
    return document.querySelector('.wc-deck') || document.querySelector('.deck-grid');
  }

  function notifyAndroid() {
    try {
      if (window.AndroidBridge && window.AndroidBridge.onStateChanged) {
        window.AndroidBridge.onStateChanged(getStateJson());
      }
    } catch (e) {}
    updateIndicator();
  }

  function getActiveFolders() {
    if (!state.activeProfileId) return [];
    return sortByOrder(state.foldersByProfile[state.activeProfileId] || []);
  }

  function getSiblingFolders() {
    var all = getActiveFolders();
    if (all.length === 0) return [];
    var current = all.find(function (f) { return f.id === state.activeFolderId; }) || all[0];
    var parentId = current && current.parentId ? current.parentId : null;
    var siblings = all.filter(function (f) {
      var fp = f.parentId ? f.parentId : null;
      return fp === parentId;
    });
    return sortByOrder(siblings);
  }

  function ensureActiveSelection() {
    if (state.profiles.length > 0) {
      var hasActiveProfile = state.profiles.some(function (p) { return p.id === state.activeProfileId; });
      if (!hasActiveProfile) {
        var defP = state.profiles.find(function (p) { return p.isDefault; }) || state.profiles[0];
        state.activeProfileId = defP.id;
      }
    }
    var folders = getActiveFolders();
    if (folders.length > 0) {
      var hasActiveFolder = folders.some(function (f) { return f.id === state.activeFolderId; });
      if (!hasActiveFolder) {
        var defF = folders.find(function (f) { return f.isDefault; }) || folders[0];
        state.activeFolderId = defF.id;
      }
    }
  }

  function getStateJson() {
    ensureActiveSelection();
    return JSON.stringify({
      activeProfileId: state.activeProfileId,
      activeFolderId: state.activeFolderId,
      profiles: state.profiles.map(function (p) {
        return { id: p.id, name: p.name || 'Profile', isDefault: !!p.isDefault };
      }),
      folders: getActiveFolders().map(function (f) {
        return {
          id: f.id,
          name: f.name || 'Folder',
          parentId: f.parentId || null,
          order: typeof f.order === 'number' ? f.order : 0,
          isDefault: !!f.isDefault
        };
      }),
      foldersByProfile: Object.keys(state.foldersByProfile).reduce(function (acc, pid) {
        acc[pid] = sortByOrder(state.foldersByProfile[pid]).map(function (f) {
          return { id: f.id, name: f.name || 'Folder', parentId: f.parentId || null, isDefault: !!f.isDefault };
        });
        return acc;
      }, {})
    });
  }

  // ---- Persistent Page Indicator disabled ----
  function updateIndicator() {
    var existing = document.getElementById('md-page-indicator');
    if (existing && existing.parentNode) existing.parentNode.removeChild(existing);
    if (document.body) document.body.classList.remove('md-has-pages');
  }

  // ---- Icon Preloading & Bitmap Cache ----
  function pinIconUrl(url) {
    if (!url || typeof url !== 'string') return;
    if (url.indexOf('/api/ui/resources/') < 0) return;
    if (pinnedImages.has(url)) return;
    if (pinnedImages.size >= MAX_PINNED_IMAGES) {
      var oldest = pinnedImages.keys().next().value;
      pinnedImages.delete(oldest);
    }
    var img = new Image();
    img.decoding = 'sync';
    pinnedImages.set(url, img);
    img.src = url;
    if (typeof img.decode === 'function') {
      img.decode().catch(function () {});
    }
  }

  function scanJsonForResources(node, depth) {
    if (!node || depth > 8) return;
    if (Array.isArray(node)) {
      for (var i = 0; i < node.length; i++) scanJsonForResources(node[i], depth + 1);
      return;
    }
    if (typeof node === 'string') {
      if (node.charAt(0) === '{' || node.charAt(0) === '[') {
        try { scanJsonForResources(JSON.parse(node), depth + 1); } catch (e) {}
      }
      return;
    }
    if (typeof node === 'object') {
      if (typeof node.resourceId === 'string' && node.resourceId.length > 0) {
        var path = '/api/ui/resources/' + encodeURIComponent(node.resourceId);
        var url = node.contentHash
          ? (path + '?v=' + encodeURIComponent(node.contentHash))
          : path;
        pinIconUrl(url);
      }
      var keys = Object.keys(node);
      for (var j = 0; j < keys.length; j++) {
        scanJsonForResources(node[keys[j]], depth + 1);
      }
    }
  }

  function pinVisibleImages(root) {
    try {
      var scope = root && root.querySelectorAll ? root : document;
      var imgs = scope.querySelectorAll('img');
      for (var i = 0; i < imgs.length; i++) {
        var im = imgs[i];
        if (im.decoding !== 'sync') im.decoding = 'sync';
        if (im.loading === 'lazy') im.loading = 'eager';
        var src = im.currentSrc || im.getAttribute('src') || '';
        if (src && src.indexOf('/api/ui/resources/') >= 0) {
          pinIconUrl(src);
        }
      }
    } catch (e) {}
  }

  function startDomObserver() {
    if (!document.body || typeof MutationObserver === 'undefined') return;
    var observer = new MutationObserver(function (mutations) {
      var needIndicator = false;
      for (var i = 0; i < mutations.length; i++) {
        var m = mutations[i];
        if (m.addedNodes && m.addedNodes.length > 0) {
          for (var j = 0; j < m.addedNodes.length; j++) {
            var n = m.addedNodes[j];
            if (n.nodeType === 1) {
              if (n.tagName === 'IMG') {
                n.decoding = 'sync';
                n.loading = 'eager';
                var s = n.getAttribute('src') || '';
                if (s.indexOf('/api/ui/resources/') >= 0) pinIconUrl(s);
              } else if (n.querySelectorAll) {
                pinVisibleImages(n);
                if (n.classList && (n.classList.contains('wc-deck') || n.classList.contains('deck-grid'))) {
                  needIndicator = true;
                }
              }
            }
          }
        }
      }
      if (needIndicator) updateIndicator(false);
    });
    observer.observe(document.body, { childList: true, subtree: true });
    pinVisibleImages(document);
    updateIndicator(false);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () {
      injectStyles();
      startDomObserver();
    });
  } else {
    injectStyles();
    startDomObserver();
  }

  // ---- Network Hooks ----
  function extractAuthFromFetch(input, init) {
    try {
      var urlStr = typeof input === 'string' ? input : (input && input.url ? input.url : '');
      if (!urlStr) return;
      var u = new URL(urlStr, window.location.href);
      if (u.origin !== window.location.origin) return;
      if (u.pathname.indexOf('/api/') !== 0) return;

      var headers = (init && init.headers) || (input && input.headers) || null;
      if (!headers) return;
      var auth = null;
      if (typeof Headers !== 'undefined' && headers instanceof Headers) {
        auth = headers.get('Authorization') || headers.get('authorization');
      } else if (Array.isArray(headers)) {
        for (var i = 0; i < headers.length; i++) {
          if (String(headers[i][0]).toLowerCase() === 'authorization') {
            auth = headers[i][1];
            break;
          }
        }
      } else if (typeof headers === 'object') {
        auth = headers.Authorization || headers.authorization || null;
      }
      if (auth && auth !== state.authHeader) {
        state.authHeader = auth;
        scheduleRefresh(150);
      }
    } catch (e) {}
  }

  function inspectApiResponse(urlStr, response) {
    try {
      var u = new URL(urlStr, window.location.href);
      if (u.origin !== window.location.origin) return;
      if (!response || !response.ok) return;

      if (u.pathname === '/api/profiles') {
        response.clone().json().then(function (data) {
          if (data && Array.isArray(data.profiles)) {
            state.profiles = sortByOrder(data.profiles);
            ensureActiveSelection();
            notifyAndroid();
            safeLog('profiles loaded: ' + state.profiles.map(function (p) { return p.name; }).join(', '));
          }
        }).catch(function () {});
      } else if (u.pathname === '/api/folders') {
        var pid = u.searchParams.get('profileId');
        response.clone().json().then(function (data) {
          if (data && Array.isArray(data.folders)) {
            var key = pid || state.activeProfileId || '__default__';
            if (pid && !state.activeProfileId) state.activeProfileId = pid;
            state.foldersByProfile[key] = sortByOrder(data.folders);
            if (!pid && state.activeProfileId) {
              state.foldersByProfile[state.activeProfileId] = sortByOrder(data.folders);
            }
            ensureActiveSelection();
            notifyAndroid();
            // Preload icons for ALL folders in this profile in background
            setTimeout(function () { scanJsonForResources(data.folders, 0); }, 250);
            safeLog('folders loaded (' + key + '): ' + data.folders.map(function (f) { return f.name; }).join(', '));
          }
        }).catch(function () {});
      }
    } catch (e) {}
  }

  var origFetch = window.fetch;
  if (typeof origFetch === 'function') {
    window.fetch = function (input, init) {
      extractAuthFromFetch(input, init);
      var p = origFetch.apply(this, arguments);
      try {
        var urlStr = typeof input === 'string' ? input : (input && input.url ? input.url : '');
        if (urlStr && (urlStr.indexOf('/api/profiles') >= 0 || urlStr.indexOf('/api/folders') >= 0)) {
          p.then(function (res) { inspectApiResponse(urlStr, res); }).catch(function () {});
        }
      } catch (e) {}
      return p;
    };
  }

  function authedGetJson(path) {
    var headers = {};
    if (state.authHeader) headers['Authorization'] = state.authHeader;
    return origFetch.call(window, path, { method: 'GET', headers: headers, cache: 'no-store' })
      .then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.json();
      });
  }

  var refreshTimer = null;
  function scheduleRefresh(delay) {
    if (refreshTimer) clearTimeout(refreshTimer);
    refreshTimer = setTimeout(function () {
      refreshTimer = null;
      refreshCatalog();
    }, delay || 0);
  }

  function refreshCatalog() {
    if (state.refreshing) return Promise.resolve();
    if (!state.authHeader) return Promise.resolve();
    state.refreshing = true;
    state.lastRefreshAt = Date.now();
    return authedGetJson('/api/profiles').then(function (data) {
      if (data && Array.isArray(data.profiles)) {
        state.profiles = sortByOrder(data.profiles);
        ensureActiveSelection();
      }
      var jobs = state.profiles.map(function (p) {
        return authedGetJson('/api/folders?profileId=' + encodeURIComponent(p.id))
          .then(function (fdata) {
            if (fdata && Array.isArray(fdata.folders)) {
              state.foldersByProfile[p.id] = sortByOrder(fdata.folders);
              setTimeout(function () { scanJsonForResources(fdata.folders, 0); }, 200);
            }
          }).catch(function () {});
      });
      return Promise.all(jobs);
    }).then(function () {
      ensureActiveSelection();
      notifyAndroid();
      safeLog('catalog ready: ' + state.profiles.length + ' profile(s)');
    }).catch(function (err) {
      safeLog('catalog refresh skipped: ' + (err && err.message ? err.message : err));
    }).finally(function () {
      state.refreshing = false;
    });
  }

  // ---- WebSocket Hook ----
  var OrigWebSocket = window.WebSocket;
  if (typeof OrigWebSocket === 'function') {
    var WrappedWebSocket = function (url, protocols) {
      var ws = protocols !== undefined ? new OrigWebSocket(url, protocols) : new OrigWebSocket(url);
      try {
        var protoStr = Array.isArray(protocols) ? protocols.join(',') : String(protocols || '');
        if (String(url).indexOf('/ws/ui') >= 0 || protoStr.indexOf('macrodeck.ui.v1') >= 0) {
          state.activeSocket = ws;
          safeLog('captured UI WebSocket');
          ws.addEventListener('message', function (ev) {
            try {
              var msg = JSON.parse(String(ev.data));
              if (msg && msg.kind === 'message') {
                if (msg.type === 'FolderNavigationEvent' && msg.payload) {
                  if (msg.payload.profileId) state.activeProfileId = msg.payload.profileId;
                  if (msg.payload.folderId) state.activeFolderId = msg.payload.folderId;
                  notifyAndroid();
                  updateIndicator(true);
                } else if (msg.type === 'FolderCreatedEvent' || msg.type === 'FolderUpdatedEvent' || msg.type === 'FolderDeletedEvent' || msg.type === 'ProfileUpdatedEvent' || msg.type === 'ProfileCreatedEvent' || msg.type === 'ProfileDeletedEvent') {
                  scheduleRefresh(250);
                } else if (msg.type === 'UiSessionTreeUpdatedEvent') {
                  setTimeout(function () { pinVisibleImages(document); }, 50);
                }
              }
            } catch (e) {}
          });
          ws.addEventListener('open', function () {
            scheduleRefresh(500);
          });
        }
      } catch (e) {}
      return ws;
    };
    WrappedWebSocket.prototype = OrigWebSocket.prototype;
    WrappedWebSocket.CONNECTING = OrigWebSocket.CONNECTING;
    WrappedWebSocket.OPEN = OrigWebSocket.OPEN;
    WrappedWebSocket.CLOSING = OrigWebSocket.CLOSING;
    WrappedWebSocket.CLOSED = OrigWebSocket.CLOSED;
    window.WebSocket = WrappedWebSocket;
  }

  // ---- Smooth Slide Navigation ----
  function sendNavigationRaw(payload) {
    var ws = state.activeSocket;
    if (!ws || typeof ws.onmessage !== 'function') {
      safeLog('no active UI WebSocket to navigate');
      return false;
    }
    var frame = {
      protocolVersion: 1,
      kind: 'message',
      type: 'FolderNavigationEvent',
      payload: payload
    };
    try {
      ws.onmessage({ data: JSON.stringify(frame) });
      if (payload.profileId) state.activeProfileId = payload.profileId;
      if (payload.folderId) state.activeFolderId = payload.folderId;
      notifyAndroid();
      updateIndicator(true);
      return true;
    } catch (e) {
      safeLog('navigation dispatch failed: ' + e);
      return false;
    }
  }

  var currentDragX = 0;

  function resetDeckTransform(deck, animate) {
    if (!deck) return;
    var fromX = currentDragX;
    currentDragX = 0;
    deck.style.transition = 'none';
    if (animate && typeof deck.animate === 'function' && Math.abs(fromX) > 1) {
      deck.style.transform = '';
      deck.animate(
        [
          { transform: 'translate3d(' + fromX.toFixed(1) + 'px, 0, 0)' },
          { transform: 'translate3d(0, 0, 0)' }
        ],
        { duration: 190, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' }
      );
    } else {
      deck.style.transform = '';
    }
  }

  function performAnimatedNavigation(payload, direction) {
    if (state.isTransitioning) return false;
    var deck = getDeckEl();
    if (!deck) {
      currentDragX = 0;
      return sendNavigationRaw(payload);
    }

    state.isTransitioning = true;
    // dir = +1 means moving to next page (slide current LEFT, bring next from RIGHT)
    var dir = direction >= 0 ? 1 : -1;
    var width = Math.max(window.innerWidth || 800, 320);
    var startX = currentDragX;
    currentDragX = 0;
    var outX = -dir * width;
    var inX = dir * width;

    // Pure GPU-composited horizontal slide (no opacity fade, no forced reflow, no stall)
    deck.style.transition = 'none';
    deck.style.transform = '';
    var unlockTimer = setTimeout(function () { state.isTransitioning = false; }, 650);

    var finishOut = function (outAnimRef) {
      var ok = sendNavigationRaw(payload);
      if (outAnimRef) {
        outAnimRef._handingOff = true;
        try { outAnimRef.cancel(); } catch (e) {}
      }
      if (!ok) {
        clearTimeout(unlockTimer);
        state.isTransitioning = false;
        return;
      }

      var targetDeck = getDeckEl() || deck;
      targetDeck.style.transition = 'none';
      targetDeck.style.transform = 'translate3d(' + inX + 'px, 0, 0)';
      pinVisibleImages(targetDeck);

      requestAnimationFrame(function () {
        if (typeof targetDeck.animate === 'function') {
          targetDeck.style.transform = '';
          var inAnim = targetDeck.animate(
            [
              { transform: 'translate3d(' + inX + 'px, 0, 0)' },
              { transform: 'translate3d(0, 0, 0)' }
            ],
            { duration: 200, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' }
          );
          var done = function () { clearTimeout(unlockTimer); state.isTransitioning = false; };
          inAnim.onfinish = done;
          inAnim.oncancel = done;
        } else {
          targetDeck.style.transition = 'transform 200ms cubic-bezier(0.22, 1, 0.36, 1)';
          targetDeck.style.transform = 'translate3d(0, 0, 0)';
          setTimeout(function () {
            clearTimeout(unlockTimer);
            targetDeck.style.transition = '';
            targetDeck.style.transform = '';
            state.isTransitioning = false;
          }, 210);
        }
      });
    };

    if (typeof deck.animate === 'function') {
      var remain = Math.max(0.25, Math.min(1, Math.abs(outX - startX) / width));
      var outDuration = Math.round(140 * remain);
      var outAnim = deck.animate(
        [
          { transform: 'translate3d(' + startX.toFixed(1) + 'px, 0, 0)' },
          { transform: 'translate3d(' + outX + 'px, 0, 0)' }
        ],
        { duration: outDuration, easing: 'cubic-bezier(0.32, 0, 0.67, 0)', fill: 'forwards' }
      );
      outAnim.onfinish = function () {
        finishOut(outAnim);
      };
      outAnim.oncancel = function () {
        // Ignore expected cancel triggered by finishOut()
        if (!outAnim._handingOff) {
          clearTimeout(unlockTimer);
          state.isTransitioning = false;
        }
      };
    } else {
      finishOut(null);
    }

    return true;
  }

  function goToFolder(folderId, profileId) {
    ensureActiveSelection();
    var pid = profileId || state.activeProfileId;
    var folders = sortByOrder(state.foldersByProfile[pid] || []);
    var curIdx = folders.findIndex(function (f) { return f.id === state.activeFolderId; });
    var tgtIdx = folders.findIndex(function (f) { return f.id === folderId; });
    var dir = (curIdx >= 0 && tgtIdx >= 0 && tgtIdx < curIdx) ? -1 : 1;
    var payload = { command: 'changeTo', folderId: folderId };
    if (profileId) payload.profileId = profileId;
    return performAnimatedNavigation(payload, dir);
  }

  function goToProfile(profileId, forcedDir) {
    var folders = sortByOrder(state.foldersByProfile[profileId] || []);
    var targetFolder = folders.find(function (f) { return f.isDefault; }) || folders[0];
    var dir = typeof forcedDir === 'number' ? forcedDir : 1;
    if (!targetFolder) {
      return refreshCatalog().then(function () {
        var fs = sortByOrder(state.foldersByProfile[profileId] || []);
        var tf = fs.find(function (f) { return f.isDefault; }) || fs[0];
        if (!tf) return false;
        return performAnimatedNavigation({ command: 'changeTo', folderId: tf.id, profileId: profileId }, dir);
      });
    }
    return performAnimatedNavigation({ command: 'changeTo', folderId: targetFolder.id, profileId: profileId }, dir);
  }

  function canStepPage(delta, fingers) {
    ensureActiveSelection();
    if (fingers >= 2) {
      if (state.profiles.length < 2) return false;
      var pidx = state.profiles.findIndex(function (p) { return p.id === state.activeProfileId; });
      if (pidx < 0) pidx = 0;
      var pnext = pidx + delta;
      return pnext >= 0 && pnext < state.profiles.length;
    }
    var siblings = getSiblingFolders();
    if (siblings.length >= 2) {
      var idx = siblings.findIndex(function (f) { return f.id === state.activeFolderId; });
      if (idx < 0) idx = 0;
      var next = idx + delta;
      return next >= 0 && next < siblings.length;
    }
    if (state.profiles.length >= 2) {
      return canStepPage(delta, 2);
    }
    return false;
  }

  function stepProfile(delta) {
    ensureActiveSelection();
    if (state.profiles.length < 2) return false;
    var idx = state.profiles.findIndex(function (p) { return p.id === state.activeProfileId; });
    if (idx < 0) idx = 0;
    var nextIdx = idx + delta;
    if (nextIdx < 0 || nextIdx >= state.profiles.length) return false;
    return goToProfile(state.profiles[nextIdx].id, delta);
  }

  function stepPage(delta) {
    ensureActiveSelection();
    var siblings = getSiblingFolders();
    if (siblings.length >= 2) {
      var idx = siblings.findIndex(function (f) { return f.id === state.activeFolderId; });
      if (idx < 0) idx = 0;
      var nextIdx = idx + delta;
      if (nextIdx < 0 || nextIdx >= siblings.length) return false;
      var target = siblings[nextIdx];
      return performAnimatedNavigation({ command: 'changeTo', folderId: target.id, profileId: state.activeProfileId }, delta);
    }
    if (state.profiles.length >= 2) {
      return stepProfile(delta);
    }
    return false;
  }

  // ---- Interactive Drag-Follow Touch Gestures ----
  var gesture = null;
  var lastPointerId = 1;

  document.addEventListener('pointerdown', function (ev) {
    lastPointerId = ev.pointerId || 1;
  }, { capture: true, passive: true });

  function isBlockedTarget(el) {
    if (!el || !el.closest) return false;
    return !!el.closest('input, textarea, select, [contenteditable="true"], [role="slider"], #md-page-indicator');
  }

  function cancelTilePress(target, pointerId) {
    try {
      if (!target) return;
      target.dispatchEvent(new PointerEvent('pointercancel', {
        bubbles: true,
        cancelable: true,
        pointerId: pointerId || lastPointerId || 1
      }));
    } catch (e) {}
  }

  document.addEventListener('touchstart', function (ev) {
    if (state.isTransitioning) { gesture = null; return; }
    if (!ev.touches || ev.touches.length === 0) return;
    if (isBlockedTarget(ev.target)) { gesture = null; return; }
    var t0 = ev.touches[0];
    // Preserve Macro Deck's own left-edge swipe to open settings
    if (ev.touches.length === 1 && t0.clientX <= 36) { gesture = null; return; }
    var count = ev.touches.length;
    var avgX = 0, avgY = 0;
    for (var i = 0; i < count; i++) {
      avgX += ev.touches[i].clientX;
      avgY += ev.touches[i].clientY;
    }
    avgX /= count;
    avgY /= count;
    gesture = {
      fingers: Math.max(gesture ? gesture.fingers : 1, count),
      startX: avgX,
      startY: avgY,
      lastX: avgX,
      lastY: avgY,
      startAt: Date.now(),
      target: ev.target,
      deck: getDeckEl(),
      dragging: false,
      cancelledPress: false,
      lockedOut: false
    };
  }, { capture: true, passive: true });

  document.addEventListener('touchmove', function (ev) {
    if (!gesture || !ev.touches || ev.touches.length === 0) return;
    var count = ev.touches.length;
    if (count > gesture.fingers) gesture.fingers = count;
    var avgX = 0, avgY = 0;
    for (var i = 0; i < count; i++) {
      avgX += ev.touches[i].clientX;
      avgY += ev.touches[i].clientY;
    }
    avgX /= count;
    avgY /= count;
    gesture.lastX = avgX;
    gesture.lastY = avgY;

    var dx = avgX - gesture.startX;
    var dy = avgY - gesture.startY;

    if (!gesture.dragging && !gesture.lockedOut) {
      if (Math.abs(dy) > 22 && Math.abs(dy) > Math.abs(dx) * 1.2) {
        gesture.lockedOut = true;
        return;
      }
      if (Math.abs(dx) > 16 && Math.abs(dx) > Math.abs(dy) * 1.25) {
        gesture.dragging = true;
        if (!gesture.cancelledPress) {
          gesture.cancelledPress = true;
          cancelTilePress(gesture.target, lastPointerId);
        }
      }
    }

    if (gesture.dragging && gesture.deck) {
      var width = Math.max(window.innerWidth || 800, 320);
      var dragDelta = dx < 0 ? 1 : -1;
      var atBoundary = !canStepPage(dragDelta, gesture.fingers);
      var scaledDx = atBoundary ? (dx * 0.22) : dx;
      var maxPull = atBoundary ? (width * 0.16) : (width * 0.85);
      currentDragX = Math.max(-maxPull, Math.min(maxPull, scaledDx));
      gesture.deck.style.transition = 'none';
      gesture.deck.style.transform = 'translate3d(' + currentDragX.toFixed(1) + 'px, 0, 0)';
    }
  }, { capture: true, passive: true });

  document.addEventListener('touchend', function (ev) {
    if (!gesture) return;
    if (ev.touches && ev.touches.length > 0) return;
    var g = gesture;
    gesture = null;
    var dt = Math.max(1, Date.now() - g.startAt);
    var dx = g.lastX - g.startX;
    var dy = g.lastY - g.startY;
    var velocity = Math.abs(dx) / dt; // px/ms

    var minDist = g.fingers >= 2 ? 48 : 54;
    var fastFlick = Math.abs(dx) > 28 && velocity > 0.45 && Math.abs(dx) > Math.abs(dy) * 1.4;
    var committed = (Math.abs(dx) >= minDist && Math.abs(dx) > Math.abs(dy) * 1.35) || fastFlick;

    if (!committed || dt > 1200) {
      if (g.dragging && g.deck) resetDeckTransform(g.deck, true);
      return;
    }

    // Swipe left (dx < 0) -> next page (+1); swipe right (dx > 0) -> previous page (-1)
    var delta = dx < 0 ? 1 : -1;
    var run = function () {
      var moved = (g.fingers >= 2) ? stepProfile(delta) : stepPage(delta);
      if (!moved && g.dragging && g.deck) {
        resetDeckTransform(g.deck, true);
      }
    };

    if (state.profiles.length === 0) {
      refreshCatalog().then(run);
    } else {
      run();
      if (Date.now() - state.lastRefreshAt > 30000) {
        scheduleRefresh(450);
      }
    }
  }, { capture: true, passive: true });

  document.addEventListener('touchcancel', function () {
    if (gesture && gesture.dragging && gesture.deck) {
      resetDeckTransform(gesture.deck, true);
    }
    gesture = null;
  }, { capture: true, passive: true });

  window.__mdNav = {
    getStateJson: getStateJson,
    goToFolder: goToFolder,
    goToProfile: goToProfile,
    nextPage: function () { return stepPage(1); },
    prevPage: function () { return stepPage(-1); },
    nextProfile: function () { return stepProfile(1); },
    prevProfile: function () { return stepProfile(-1); },
    refresh: refreshCatalog,
    updateIndicator: function () { updateIndicator(false); },
    pinnedIconCount: function () { return pinnedImages.size; }
  };

  safeLog('bridge v2.3 installed (bounded pages, pure GPU slide, no fade, no bottom pill)');
})();
