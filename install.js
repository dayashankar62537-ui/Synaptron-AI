/* Aviqo AI: "Install chat" popup. Installs on Windows, Mac, Android and Chromebook; shows steps on iPhone/iPad. */
(function () {
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(function () {});
  var standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  if (standalone) return;
  var KEY = 'aviqo_install_hide', evt = null, shown = false;
  function hidden() { if (/[?&]installtest=1/.test(location.search)) return false; try { return Date.now() < Number(localStorage.getItem(KEY) || 0); } catch (e) { return false; } }
  function hideFor(days) { try { localStorage.setItem(KEY, String(Date.now() + days * 864e5)); } catch (e) {} }
  var ios = /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  var css = document.createElement('style');
  css.textContent = '#avInstall{position:fixed;left:16px;bottom:calc(16px + env(safe-area-inset-bottom,0px));z-index:9000;width:min(340px,calc(100vw - 32px));padding:18px;border-radius:20px;background:#000;color:#fff;border:1px solid rgba(255,255,255,.22);box-shadow:0 24px 60px -18px rgba(0,0,0,.65);font:14px/1.5 Inter,system-ui,sans-serif;transform:translateX(-120%);transition:transform .55s cubic-bezier(.2,.8,.2,1);}' +
    '#avInstall.on{transform:none;}#avInstall .r{display:flex;gap:12px;align-items:center;}#avInstall img{width:46px;height:46px;border-radius:12px;border:1px solid rgba(255,255,255,.25);}' +
    '#avInstall b{display:block;font-size:15.5px;}#avInstall span.d{color:#b4b4c0;font-size:13px;}#avInstall .a{display:flex;gap:10px;margin-top:14px;}' +
    '#avInstall button{flex:1;padding:11px 14px;border-radius:12px;font:600 14px Inter,system-ui,sans-serif;cursor:pointer;border:1px solid rgba(255,255,255,.3);background:transparent;color:#fff;}' +
    '#avInstall button.go{background:#fff;color:#000;border-color:#fff;}#avInstall .x{position:absolute;top:8px;right:10px;width:28px;height:28px;flex:none;padding:0;border:0;font-size:16px;color:#b4b4c0;}' +
    '#avInstall .ios{display:none;margin-top:12px;padding:12px;border-radius:12px;background:rgba(255,255,255,.08);font-size:13px;}#avInstall.help .ios{display:block;}' +
    '@media (prefers-reduced-motion:reduce){#avInstall{transition:none;}}';
  document.head.appendChild(css);
  var ua = navigator.userAgent;
  function helpText() {
    var b = function (t) { return '<b style="display:inline">' + t + '</b>'; };
    if (ios) return 'In Safari, tap ' + b('Share') + ', then ' + b('Add to Home Screen') + '.';
    if (/firefox/i.test(ua) && /android/i.test(ua)) return 'Tap the browser menu, then ' + b('Install') + '.';
    if (/firefox/i.test(ua)) return 'Firefox on computers cannot install web apps. Open this page in Chrome or Edge, then press Install.';
    if (/safari/i.test(ua) && !/chrome|chromium|edg/i.test(ua)) return 'In Safari, open the ' + b('File') + ' menu and choose ' + b('Add to Dock') + '.';
    return 'Click the install icon at the right end of the address bar, or open the browser menu and choose ' + b('Install Aviqo AI') + '.';
  }
  function build() {
    var d = document.createElement('div');
    d.id = 'avInstall'; d.setAttribute('role', 'dialog'); d.setAttribute('aria-label', 'Install Aviqo AI chat');
    d.innerHTML = '<button class="x" aria-label="Close">&#10005;</button><div class="r"><img src="/icon-192.png" alt="" width="46" height="46"><div><b>Install Aviqo AI Chat</b><span class="d">Open the chat in one tap from your ' + (ios ? 'home screen' : 'device') + '. Free, no app store.</span></div></div>' +
      '<div class="a"><button class="go">Install</button><button class="no">Not now</button></div>' +
      '<div class="ios"></div>';
    document.body.appendChild(d);
    d.querySelector('.x').onclick = d.querySelector('.no').onclick = function () { d.classList.remove('on'); hideFor(7); };
    d.querySelector('.go').onclick = function () {
      if (evt) {
        evt.prompt();
        evt.userChoice.then(function (c) { d.classList.remove('on'); if (c.outcome !== 'accepted') hideFor(3); evt = null; });
      } else { d.querySelector('.ios').innerHTML = helpText(); d.classList.add('help'); }
    };
    return d;
  }
  function show() {
    if (shown || hidden()) return; shown = true;
    var d = build(); setTimeout(function () { d.classList.add('on'); }, 60);
  }
  addEventListener('beforeinstallprompt', function (e) { e.preventDefault(); evt = e; setTimeout(show, 3500); });
  addEventListener('appinstalled', function () { var d = document.getElementById('avInstall'); if (d) d.classList.remove('on'); hideFor(3650); });
  setTimeout(show, 4000); // always show the popup; the button explains the steps if the browser has no one-tap install
})();
