/* Aviqo AI: cookie banner + consent checkbox on forms. Add <script src="/cookie-consent.js"></script> in <head>. */
(function(){
  var KEY='aviqo_cookie_consent';
  function get(){ try{ return localStorage.getItem(KEY); }catch(e){ return null; } }
  function set(v){ try{ localStorage.setItem(KEY,v); }catch(e){} }
  // ads stay non-personalised unless the visitor accepts all
  (window.adsbygoogle=window.adsbygoogle||[]).requestNonPersonalizedAds = get()==='all' ? 0 : 1;

  var css='.avcb{position:fixed;left:16px;right:16px;bottom:16px;z-index:9999;max-width:720px;margin:auto;background:#fff;color:#0c0c0c;border:1.5px solid #0c0c0c;border-radius:18px;padding:18px;box-shadow:0 18px 50px rgba(0,0,0,.28);font:14px/1.5 Inter,sans-serif;display:flex;flex-wrap:wrap;gap:12px;align-items:center}'+
    '.avcb p{flex:1 1 300px;margin:0}.avcb a,.avck a{color:inherit;text-decoration:underline}.avcb button{padding:10px 16px;border-radius:99px;border:1.5px solid #0c0c0c;background:#fff;color:#0c0c0c;font:600 13px Inter,sans-serif;cursor:pointer}.avcb button.all{background:#0c0c0c;color:#fff}'+
    '.avck{display:flex;gap:9px;align-items:flex-start;margin:10px 0 14px;font:13px/1.45 Inter,sans-serif;text-align:left;cursor:pointer}.avck input{width:17px!important;height:17px;flex:none;margin:1px 0 0;padding:0;accent-color:#2563eb}.avck.bad{color:#d6336c}'+
    '.avoff{opacity:.45;pointer-events:none}';

  function banner(){
    var old=document.querySelector('.avcb'); if(old) old.remove();
    var b=document.createElement('div'); b.className='avcb'; b.setAttribute('role','dialog'); b.setAttribute('aria-label','Cookie consent');
    b.innerHTML='<p>🍪 We use essential cookies and local storage to keep you signed in. With your permission, Google may also use cookies to show personalised ads. <a href="/privacy.html#s4">Learn more</a></p>'+
      '<button type="button" data-v="necessary">Only necessary</button><button type="button" class="all" data-v="all">Accept all</button>';
    b.addEventListener('click',function(e){
      var v=e.target.getAttribute('data-v'); if(!v) return;
      var before=get(); set(v); b.remove();
      if(before && before!==v) location.reload();
    });
    document.body.appendChild(b);
  }
  window.aviqoCookieSettings=banner;

  // each entry: where the form is, its submit button, and where the checkbox goes (before that element)
  var FORMS=[
    {root:'#contact', btn:'#go', before:'#go'},
    {root:'#rfm', btn:'#rs', before:'#rs', extra:' My review, name and photo may be shown publicly.'},
    {root:'.su-more', box:true, btn:'#suGo, .su-pv', before:'#googleBtnContainer', off:'#googleBtnContainer'},
    {root:'#suSubmit', box:true, btn:'#suSubmit, #suGithub', before:'#suGoogleBtn', off:'#suGoogleBtn'}
  ];
  var added=[];
  function makeBox(extra){
    var l=document.createElement('label'); l.className='avck';
    l.innerHTML='<input type="checkbox"><span>I agree to the <a href="/terms.html" target="_blank" rel="noopener">Terms &amp; Conditions</a> and <a href="/privacy.html" target="_blank" rel="noopener">Privacy Policy</a>.'+(extra||'')+'</span>';
    return l;
  }
  function add(form, before, btn, extra, off){
    var l=makeBox(extra), c=l.firstChild, offEl=off&&document.querySelector(off);
    before.parentNode.insertBefore(l,before);
    if(offEl){ offEl.classList.add('avoff'); }
    c.addEventListener('change',function(){ l.classList.remove('bad'); if(offEl) offEl.classList.toggle('avoff',!c.checked); });
    added.push({form:form, btn:btn, label:l, box:c});
  }
  function init(){
    var s=document.createElement('style'); s.textContent=css; document.head.appendChild(s);
    var done=[];
    FORMS.forEach(function(f){
      var root=document.querySelector(f.root), before=document.querySelector(f.before);
      if(!root||!before) return;
      var form=f.box ? root.parentElement : root;
      add(form,before,f.btn,f.extra,f.off); done.push(form);
    });
    // any other <form> on any page
    document.querySelectorAll('form:not([data-no-consent])').forEach(function(form){
      if(done.some(function(d){ return d===form||d.contains(form)||form.contains(d); })) return;
      var btn=form.querySelector('[type="submit"], button:not([type])'); if(!btn) return;
      add(form,btn,null,'');
    });
    if(!get()) banner();
  }
  function blocked(entry,e){
    if(entry.box.checked) return;
    e.preventDefault(); e.stopImmediatePropagation();
    entry.label.classList.add('bad'); entry.box.focus();
  }
  document.addEventListener('click',function(e){
    if(e.target.closest('[data-cookie-settings]')){ e.preventDefault(); banner(); return; }
    added.forEach(function(a){
      var hit=e.target.closest(a.btn || '[type="submit"], button:not([type])');
      if(hit && (a.btn || a.form.contains(hit))) blocked(a,e);
    });
  },true);
  document.addEventListener('submit',function(e){ added.forEach(function(a){ if(a.form===e.target) blocked(a,e); }); },true);
  document.addEventListener('keydown',function(e){
    if(e.key!=='Enter'||e.target.tagName!=='INPUT'||e.target.type==='checkbox') return;
    added.forEach(function(a){ if(a.form.contains(e.target)) blocked(a,e); });
  },true);
  if(document.readyState==='loading') document.addEventListener('DOMContentLoaded',init); else init();
})();
