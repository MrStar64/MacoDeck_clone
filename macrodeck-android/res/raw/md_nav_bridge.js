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
      'html, body { overflow: hidden !important; overscroll-behavior: none !important; touch-action: manipulation; }',
      '.wc-deck { will-change: transform; transform: translate3d(0,0,0); backface-visibility: hidden; }',
      '.widget-list > *:not(.widget-list-jump) { content-visibility: auto; contain-intrinsic-size: auto 48px; }',
      'body.md-animating .deck-grid-tile { box-shadow: none !important; }',
      'body.md-animating *, body.md-animating *::before, body.md-animating *::after { animation-play-state: paused !important; }'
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
    img.decoding = 'async';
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

  // ---- Viewport Windowing for .widget-list ----
  var OVERSCAN_PX = 160;

  function updateListWindow(listEl) {
    if (!listEl || !listEl.children) return;
    var horizontal = listEl.classList.contains('widget-list-horizontal');
    var viewStart = horizontal ? listEl.scrollLeft : listEl.scrollTop;
    var viewSize = horizontal ? listEl.clientWidth : listEl.clientHeight;
    if (viewSize <= 0) return;

    var minBound = viewStart - OVERSCAN_PX;
    var maxBound = viewStart + viewSize + OVERSCAN_PX;
    var children = listEl.children;

    for (var i = 0; i < children.length; i++) {
      var child = children[i];
      if (child.classList && child.classList.contains('widget-list-jump')) continue;
      var start = horizontal ? child.offsetLeft : child.offsetTop;
      var size = horizontal ? child.offsetWidth : child.offsetHeight;
      var end = start + size;
      var inWindow = end >= minBound && start <= maxBound;

      if (inWindow) {
        if (child.dataset.mdCulled === '1') {
          child.style.visibility = '';
          child.style.contentVisibility = '';
          delete child.dataset.mdCulled;
        }
      } else if (size > 0 && child.dataset.mdCulled !== '1') {
        if (horizontal) {
          child.style.containIntrinsicWidth = size + 'px';
        } else {
          child.style.containIntrinsicHeight = size + 'px';
        }
        child.style.contentVisibility = 'hidden';
        child.style.visibility = 'hidden';
        child.dataset.mdCulled = '1';
      }
    }
  }

  function attachListVirtualization(root) {
    try {
      var scope = root && root.querySelectorAll ? root : document;
      var lists = scope.querySelectorAll('.widget-list');
      for (var i = 0; i < lists.length; i++) {
        var listEl = lists[i];
        if (!listEl.dataset.mdWinAttached) {
          listEl.dataset.mdWinAttached = '1';
          (function (el) {
            var rafPending = 0;
            el.addEventListener('scroll', function () {
              if (rafPending) return;
              rafPending = requestAnimationFrame(function () {
                rafPending = 0;
                updateListWindow(el);
              });
            }, { passive: true });
          })(listEl);
        }
        if (listEl.children && listEl.children.length > 12) {
          updateListWindow(listEl);
        }
      }
    } catch (e) {}
  }

  function pinVisibleImages(root) {
    try {
      var scope = root && root.querySelectorAll ? root : document;
      var imgs = scope.querySelectorAll('img');
      for (var i = 0; i < imgs.length; i++) {
        var im = imgs[i];
        if (im.decoding !== 'async') im.decoding = 'async';
        if (im.loading === 'lazy') im.loading = 'eager';
        var src = im.currentSrc || im.getAttribute('src') || '';
        if (src && src.indexOf('/api/ui/resources/') >= 0) {
          pinIconUrl(src);
        }
      }
      attachListVirtualization(scope);
    } catch (e) {}
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () {
      injectStyles();
      pinVisibleImages(document);
    });
  } else {
    injectStyles();
    pinVisibleImages(document);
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
      setTimeout(notifyAndroid, 260);
      return true;
    } catch (e) {
      safeLog('navigation dispatch failed: ' + e);
      return false;
    }
  }

  var currentDragX = 0;
  var pageSnapshotCache = {};
  var dragAdjGhost = null;
  var dragAdjDir = 0;

  function cacheKey(pid, fid) {
    return (pid || '') + ':' + (fid || '');
  }

  function saveCurrentPageSnapshot() {
    try {
      ensureActiveSelection();
      if (!state.activeFolderId) return;
      var deck = getDeckEl();
      if (!deck) return;
      var snap = cloneDeckSnapshot(deck, 0);
      if (snap) {
        pageSnapshotCache[cacheKey(state.activeProfileId, state.activeFolderId)] = snap;
      }
    } catch (e) {}
  }

  function getTargetInfo(delta, fingers) {
    ensureActiveSelection();
    if (fingers >= 2) {
      if (state.profiles.length < 2) return null;
      var pidx = state.profiles.findIndex(function (p) { return p.id === state.activeProfileId; });
      if (pidx < 0) pidx = 0;
      var pnext = pidx + delta;
      if (pnext < 0 || pnext >= state.profiles.length) return null;
      var prof = state.profiles[pnext];
      var pfolders = sortByOrder(state.foldersByProfile[prof.id] || []);
      var pf = pfolders.find(function (f) { return f.isDefault; }) || pfolders[0];
      return pf ? { profileId: prof.id, folderId: pf.id } : null;
    }
    var siblings = getSiblingFolders();
    if (siblings.length >= 2) {
      var idx = siblings.findIndex(function (f) { return f.id === state.activeFolderId; });
      if (idx < 0) idx = 0;
      var next = idx + delta;
      if (next < 0 || next >= siblings.length) return null;
      return { profileId: state.activeProfileId, folderId: siblings[next].id };
    }
    if (state.profiles.length >= 2) {
      return getTargetInfo(delta, 2);
    }
    return null;
  }

  function clearDragAdjGhost() {
    if (dragAdjGhost && dragAdjGhost.parentNode) {
      dragAdjGhost.parentNode.removeChild(dragAdjGhost);
    }
    dragAdjGhost = null;
    dragAdjDir = 0;
  }

  function ensureDragAdjGhost(dir, fingers, width) {
    if (dragAdjGhost && dragAdjDir === dir) return dragAdjGhost;
    clearDragAdjGhost();
    var info = getTargetInfo(dir, fingers);
    if (!info) return null;
    var cached = pageSnapshotCache[cacheKey(info.profileId, info.folderId)];
    if (!cached) return null;
    var clone = cached.cloneNode(true);
    var origCanvases = cached.querySelectorAll ? cached.querySelectorAll('canvas') : [];
    var cloneCanvases = clone.querySelectorAll ? clone.querySelectorAll('canvas') : [];
    for (var i = 0; i < origCanvases.length && i < cloneCanvases.length; i++) {
      try {
        var ctx = cloneCanvases[i].getContext('2d');
        if (ctx) ctx.drawImage(origCanvases[i], 0, 0);
      } catch (e) {}
    }
    clone.style.background = '#121212';
    clone.style.zIndex = '2147483641';
    clone.style.transform = 'translate3d(' + (currentDragX + dir * width).toFixed(1) + 'px, 0, 0)';
    if (document.body) {
      document.body.appendChild(clone);
      dragAdjGhost = clone;
      dragAdjDir = dir;
    }
    return dragAdjGhost;
  }

  function resetDeckTransform(deck, animate) {
    var fromX = currentDragX;
    var adj = dragAdjGhost;
    var adjDir = dragAdjDir;
    dragAdjGhost = null;
    dragAdjDir = 0;
    currentDragX = 0;
    var width = Math.max(window.innerWidth || 800, 320);

    if (deck) {
      deck.style.transition = 'none';
      if (animate && typeof deck.animate === 'function' && Math.abs(fromX) > 1) {
        deck.style.transform = '';
        var easing = 'cubic-bezier(0.22, 1, 0.36, 1)';
        var syncTime = (document.timeline && typeof document.timeline.currentTime === 'number')
          ? document.timeline.currentTime
          : null;
        var backAnim = deck.animate(
          [
            { transform: 'translate3d(' + fromX.toFixed(1) + 'px, 0, 0)' },
            { transform: 'translate3d(0, 0, 0)' }
          ],
          { duration: 190, easing: easing }
        );
        if (syncTime !== null) backAnim.startTime = syncTime;

        if (adj && typeof adj.animate === 'function') {
          adj.style.transform = '';
          var adjAnim = adj.animate(
            [
              { transform: 'translate3d(' + (fromX + adjDir * width).toFixed(1) + 'px, 0, 0)' },
              { transform: 'translate3d(' + (adjDir * width) + 'px, 0, 0)' }
            ],
            { duration: 190, easing: easing, fill: 'forwards' }
          );
          if (syncTime !== null) adjAnim.startTime = syncTime;
          adjAnim.onfinish = function () { if (adj.parentNode) adj.parentNode.removeChild(adj); };
          adjAnim.oncancel = function () { if (adj.parentNode) adj.parentNode.removeChild(adj); };
        } else if (adj && adj.parentNode) {
          adj.parentNode.removeChild(adj);
        }
      } else {
        deck.style.transform = '';
        if (adj && adj.parentNode) adj.parentNode.removeChild(adj);
      }
    } else if (adj && adj.parentNode) {
      adj.parentNode.removeChild(adj);
    }
  }

  function cloneDeckSnapshot(deck, startX) {
    try {
      var ghost = deck.cloneNode(true);
      // Copy any canvas contents if present
      var origCanvases = deck.querySelectorAll ? deck.querySelectorAll('canvas') : [];
      var cloneCanvases = ghost.querySelectorAll ? ghost.querySelectorAll('canvas') : [];
      for (var i = 0; i < origCanvases.length && i < cloneCanvases.length; i++) {
        try {
          var ctx = cloneCanvases[i].getContext('2d');
          if (ctx) ctx.drawImage(origCanvases[i], 0, 0);
        } catch (e) {}
      }
      ghost.removeAttribute('id');
      ghost.classList.remove('wc-deck');
      ghost.style.position = 'fixed';
      ghost.style.left = '0';
      ghost.style.top = '0';
      ghost.style.width = '100%';
      ghost.style.height = '100%';
      ghost.style.display = 'flex';
      ghost.style.alignItems = 'center';
      ghost.style.justifyContent = 'center';
      ghost.style.margin = '0';
      ghost.style.pointerEvents = 'none';
      ghost.style.zIndex = '2147483640';
      ghost.style.willChange = 'transform';
      ghost.style.backfaceVisibility = 'hidden';
      ghost.style.contain = 'strict';
      ghost.style.transition = 'none';
      ghost.style.transform = 'translate3d(' + startX.toFixed(1) + 'px, 0, 0)';
      return ghost;
    } catch (e) {
      return null;
    }
  }

  function performAnimatedNavigation(payload, direction) {
    if (state.isTransitioning) return false;
    var deck = getDeckEl();
    if (!deck) {
      clearDragAdjGhost();
      currentDragX = 0;
      return sendNavigationRaw(payload);
    }

    state.isTransitioning = true;
    // dir = +1 means moving to next page (outgoing slides LEFT, incoming slides from RIGHT)
    var dir = direction >= 0 ? 1 : -1;
    var width = Math.max(window.innerWidth || 800, 320);
    var startX = currentDragX;
    currentDragX = 0;

    // Save fresh snapshot of outgoing page before swapping
    saveCurrentPageSnapshot();

    // Reuse already-mounted adjacent ghost if it matches the swipe direction (zero-frame handoff!)
    var inGhost = (dragAdjGhost && dragAdjDir === dir) ? dragAdjGhost : null;
    if (inGhost) {
      dragAdjGhost = null;
      dragAdjDir = 0;
    } else {
      clearDragAdjGhost();
    }

    // Snapshot outgoing deck at its current drag position so there is NEVER a black gap
    var ghost = cloneDeckSnapshot(deck, startX);
    if (ghost && document.body) {
      ghost.style.background = '#121212';
      document.body.appendChild(ghost);
    }

    // Clear drag transform on real deck and swap to the new page underneath
    deck.style.transition = 'none';
    deck.style.transform = '';

    var cleanupDone = false;
    if (document.body) document.body.classList.add('md-animating');
    var unlockTimer = setTimeout(finishCleanup, 650);
    function finishCleanup() {
      if (cleanupDone) return;
      cleanupDone = true;
      clearTimeout(unlockTimer);
      if (document.body) document.body.classList.remove('md-animating');
      if (ghost && ghost.parentNode) ghost.parentNode.removeChild(ghost);
      if (inGhost && inGhost.parentNode) inGhost.parentNode.removeChild(inGhost);
      state.isTransitioning = false;
      setTimeout(saveCurrentPageSnapshot, 220);
    }

    var ok = sendNavigationRaw(payload);
    if (!ok) {
      finishCleanup();
      return false;
    }

    var targetDeck = getDeckEl() || deck;
    var inStartX = startX + dir * width;
    var outEndX = -dir * width;
    var remain = Math.max(0.32, Math.min(1, Math.abs(inStartX) / width));
    var duration = Math.round(215 * remain);
    var easing = 'cubic-bezier(0.16, 1, 0.3, 1)';

    // Fast path: inGhost is already mounted & painted next to ghost -> ZERO frame wait!
    if (inGhost && typeof inGhost.animate === 'function') {
      pinVisibleImages(targetDeck);
      var syncTimeFast = (document.timeline && typeof document.timeline.currentTime === 'number')
        ? document.timeline.currentTime
        : null;

      inGhost.style.transform = '';
      var fastInAnim = inGhost.animate(
        [
          { transform: 'translate3d(' + inStartX.toFixed(1) + 'px, 0, 0)' },
          { transform: 'translate3d(0, 0, 0)' }
        ],
        { duration: duration, easing: easing, fill: 'forwards' }
      );
      if (syncTimeFast !== null) fastInAnim.startTime = syncTimeFast;

      if (ghost && typeof ghost.animate === 'function') {
        ghost.style.transform = '';
        var fastOutAnim = ghost.animate(
          [
            { transform: 'translate3d(' + startX.toFixed(1) + 'px, 0, 0)' },
            { transform: 'translate3d(' + outEndX + 'px, 0, 0)' }
          ],
          { duration: duration, easing: easing, fill: 'forwards' }
        );
        if (syncTimeFast !== null) fastOutAnim.startTime = syncTimeFast;
      }
      fastInAnim.onfinish = finishCleanup;
      fastInAnim.oncancel = finishCleanup;
      return true;
    }

    // Fallback for first-ever visit to an uncached page
    targetDeck.style.transition = 'none';
    targetDeck.style.transform = 'translate3d(' + inStartX.toFixed(1) + 'px, 0, 0)';
    pinVisibleImages(targetDeck);

    requestAnimationFrame(function () {
      if (typeof targetDeck.animate === 'function') {
        targetDeck.style.transform = '';
        var syncTime = (document.timeline && typeof document.timeline.currentTime === 'number')
          ? document.timeline.currentTime
          : null;

        var inAnim = targetDeck.animate(
          [
            { transform: 'translate3d(' + inStartX.toFixed(1) + 'px, 0, 0)' },
            { transform: 'translate3d(0, 0, 0)' }
          ],
          { duration: duration, easing: easing }
        );
        if (syncTime !== null) inAnim.startTime = syncTime;

        if (ghost && typeof ghost.animate === 'function') {
          ghost.style.transform = '';
          var outAnim = ghost.animate(
            [
              { transform: 'translate3d(' + startX.toFixed(1) + 'px, 0, 0)' },
              { transform: 'translate3d(' + outEndX + 'px, 0, 0)' }
            ],
            { duration: duration, easing: easing, fill: 'forwards' }
          );
          if (syncTime !== null) outAnim.startTime = syncTime;
        }
        inAnim.onfinish = finishCleanup;
        inAnim.oncancel = finishCleanup;
      } else {
        targetDeck.style.transition = 'transform ' + duration + 'ms ' + easing;
        targetDeck.style.transform = 'translate3d(0, 0, 0)';
        if (ghost) {
          ghost.style.transition = 'transform ' + duration + 'ms ' + easing;
          ghost.style.transform = 'translate3d(' + outEndX + 'px, 0, 0)';
        }
        setTimeout(function () {
          targetDeck.style.transition = '';
          targetDeck.style.transform = '';
          finishCleanup();
        }, duration + 16);
      }
    });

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
    return !!el.closest('input, textarea, select, [contenteditable="true"], [role="slider"], .widget-dial, .widget-dial-thumb, .widget-list');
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

  var dragRafId = 0;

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
      if (Math.abs(dy) > 24 && Math.abs(dy) > Math.abs(dx) * 1.15) {
        gesture.lockedOut = true;
        return;
      }
      // Require deliberate horizontal travel (34px) so quick thumb taps never cancel as drags
      if (Math.abs(dx) > 34 && Math.abs(dx) > Math.abs(dy) * 1.6) {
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
      if (!atBoundary) {
        ensureDragAdjGhost(dragDelta, gesture.fingers, width);
      } else {
        clearDragAdjGhost();
      }
      if (!dragRafId) {
        var targetDeck = gesture.deck;
        dragRafId = requestAnimationFrame(function () {
          dragRafId = 0;
          if (gesture && gesture.dragging && targetDeck) {
            targetDeck.style.transition = 'none';
            targetDeck.style.transform = 'translate3d(' + currentDragX.toFixed(1) + 'px, 0, 0)';
            if (dragAdjGhost) {
              dragAdjGhost.style.transition = 'none';
              dragAdjGhost.style.transform = 'translate3d(' + (currentDragX + dragAdjDir * width).toFixed(1) + 'px, 0, 0)';
            }
          }
        });
      }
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

  safeLog('bridge v2.11 installed (windowed list + tile containment + ViewPager slide)');
})();
