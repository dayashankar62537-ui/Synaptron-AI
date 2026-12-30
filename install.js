/* Aviqo AI: "Install chat" popup. Installs on Windows, Mac, Android and Chromebook; shows steps on iPhone/iPad. */
(function () {
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(function () {});
  var standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  if (standalone) return;
  var KEY = 'aviqo_installed', evt = window.__avEvt || null, shown = false, waiters = [];
  function hidden() { if (/[?&]installtest=1/.test(location.search)) return false; try { return localStorage.getItem(KEY) === '1'; } catch (e) { return false; } }
  function markInstalled() { try { localStorage.setItem(KEY, '1'); } catch (e) {} }
  var ios = /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  var css = document.createElement('style');
  css.textContent =
    '#avInstall{position:fixed;top:calc(86px + env(safe-area-inset-top,0px));right:18px;z-index:9000;width:min(350px,calc(100vw - 32px));padding:18px;border-radius:20px;background:#fff;color:#0a0a0f;border:1px solid rgba(0,0,0,.14);box-shadow:0 24px 60px -20px rgba(0,0,0,.35);font:14px/1.5 Inter,system-ui,sans-serif;opacity:0;transform:translateY(-16px) scale(.97);pointer-events:none;transition:opacity .4s ease,transform .5s cubic-bezier(.2,.8,.2,1),background .3s,color .3s;}' +
    '#avInstall.on{opacity:1;transform:none;pointer-events:auto;}#avInstall .r{display:flex;gap:12px;align-items:center;padding-right:18px;}#avInstall img{width:46px;height:46px;border-radius:12px;flex:none;}' +
    '#avInstall b{display:block;font-size:15.5px;}#avInstall span.d{color:#5b5f72;font-size:13px;}#avInstall .a{display:flex;gap:10px;margin-top:14px;}' +
    '#avInstall button{flex:1;padding:11px 14px;border-radius:12px;font:600 14px Inter,system-ui,sans-serif;cursor:pointer;border:1px solid rgba(0,0,0,.25);background:transparent;color:#0a0a0f;}' +
    '#avInstall button.go{background:#0a0a0f;color:#fff;border-color:#0a0a0f;}#avInstall .x{position:absolute;top:8px;right:10px;width:28px;height:28px;flex:none;padding:0;border:0;font-size:16px;color:#6b7085;}' +
    '#avInstall .ios{display:none;margin-top:12px;padding:12px;border-radius:12px;background:rgba(0,0,0,.06);font-size:13px;}#avInstall.help .ios{display:block;}' +
    'body.dark-theme #avInstall,html[data-theme=dark] #avInstall{background:#0b0b10;color:#fff;border-color:rgba(255,255,255,.22);box-shadow:0 24px 60px -18px rgba(0,0,0,.8);}' +
    'body.dark-theme #avInstall span.d,html[data-theme=dark] #avInstall span.d{color:#b4b4c0;}' +
    'body.dark-theme #avInstall button,html[data-theme=dark] #avInstall button{color:#fff;border-color:rgba(255,255,255,.3);}' +
    'body.dark-theme #avInstall button.go,html[data-theme=dark] #avInstall button.go{background:#fff;color:#000;border-color:#fff;}' +
    'body.dark-theme #avInstall .x,html[data-theme=dark] #avInstall .x{color:#b4b4c0;}' +
    'body.dark-theme #avInstall .ios,html[data-theme=dark] #avInstall .ios{background:rgba(255,255,255,.09);}' +
    '@media (max-width:600px){#avInstall{right:16px;left:16px;width:auto;top:calc(76px + env(safe-area-inset-top,0px));}}' +
    '@media (prefers-reduced-motion:reduce){#avInstall{transition:none;}}';
  document.head.appendChild(css);
  var ua = navigator.userAgent;
  function helpText() {
    var b = function (t) { return '<b style="display:inline">' + t + '</b>'; };
    if (/android/i.test(ua) && !/firefox/i.test(ua)) {
      var u = 'intent://' + location.host + location.pathname + location.search + '#Intent;scheme=https;package=com.android.chrome;S.browser_fallback_url=' + encodeURIComponent(location.href) + ';end';
      return 'This window cannot install apps (it is an in-app browser). Open Aviqo AI in Chrome, then tap Install.<a href="' + u + '" style="display:block;margin-top:10px;padding:11px;border-radius:12px;background:#0a0a0f;color:#fff;text-align:center;font-weight:600;text-decoration:none;">Open in Chrome</a>';
    }
    if (ios) return 'In Safari, tap ' + b('Share') + ', then ' + b('Add to Home Screen') + '.';
    if (/firefox/i.test(ua) && /android/i.test(ua)) return 'Tap the browser menu, then ' + b('Install') + '.';
    if (/firefox/i.test(ua)) return 'Firefox on computers cannot install web apps. Open this page in Chrome or Edge, then press Install.';
    if (/safari/i.test(ua) && !/chrome|chromium|edg/i.test(ua)) return 'In Safari, open the ' + b('File') + ' menu and choose ' + b('Add to Dock') + '.';
    return 'Click the install icon at the right end of the address bar, or open the browser menu and choose ' + b('Install Aviqo AI') + '. If you already installed it, open it from your Start menu, desktop or home screen.';
  }
  function build() {
    var d = document.createElement('div');
    d.id = 'avInstall'; d.setAttribute('role', 'dialog'); d.setAttribute('aria-label', 'Install Aviqo AI chat');
    d.innerHTML = '<button class="x" aria-label="Close">&#10005;</button><div class="r"><img src="data:image/png;base64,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" alt="" width="46" height="46"><div><b>Install Aviqo AI Chat</b><span class="d">Open the chat in one tap from your ' + (ios ? 'home screen' : 'device') + '. Free, no app store.</span></div></div>' +
      '<div class="a"><button class="go">Install</button><button class="no">Not now</button></div>' +
      '<div class="ios"></div>';
    document.body.appendChild(d);
    d.querySelector('.x').onclick = d.querySelector('.no').onclick = function () { d.classList.remove('on'); };
    d.querySelector('.go').onclick = function () {
      var run = function () {
        evt.prompt();
        evt.userChoice.then(function (c) { d.classList.remove('on'); if (c.outcome === 'accepted') markInstalled(); evt = null; window.__avEvt = null; });
      };
      var chromium = !ios && /chrome|chromium|edg|samsungbrowser/i.test(ua) && !/firefox/i.test(ua);
      if (evt) { run(); }
      else if (chromium && !d.dataset.waited) {
        d.dataset.waited = '1';
        var go = d.querySelector('.go'); go.textContent = 'Preparing...';
        var t0 = Date.now(), iv = setInterval(function () {
          if (evt) { clearInterval(iv); go.textContent = 'Install'; run(); }
          else if (Date.now() - t0 > 2500) { clearInterval(iv); go.textContent = 'Install'; d.querySelector('.ios').innerHTML = helpText(); d.classList.add('help'); }
        }, 120);
      } else { d.querySelector('.ios').innerHTML = helpText(); d.classList.add('help'); }
    };
    return d;
  }
  function show() {
    if (shown || hidden()) return; shown = true;
    var d = build(); setTimeout(function () { d.classList.add('on'); }, 60);
  }
  addEventListener('beforeinstallprompt', function (e) { e.preventDefault(); evt = e; window.__avEvt = e; });
  addEventListener('appinstalled', function () { var d = document.getElementById('avInstall'); if (d) d.classList.remove('on'); markInstalled(); });
  // Show the popup straight away; the button explains the steps if the browser has no one-tap install.
  function go() { setTimeout(show, 250); }
  function start() {
    if (navigator.getInstalledRelatedApps) {
      navigator.getInstalledRelatedApps().then(function (a) { if (a && a.length) markInstalled(); else go(); }, go);
    } else go();
  }
  if (document.body) start(); else addEventListener('DOMContentLoaded', start);
})();
