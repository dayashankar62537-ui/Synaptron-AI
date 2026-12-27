/* Aviqo AI: shows approved user reviews from Supabase. Put <div id="avReviews"></div> where you want them. */
(function(){
  var SB='https://iiktxvssnwaonzbdikta.supabase.co', KEY='sb_publishable_VJdIQ1D3_AxmoboLq8eH7A_tOcHEgE3';
  var host=document.getElementById('avReviews'); if(!host) return;
  function el(tag,cls,text){ var e=document.createElement(tag); if(cls) e.className=cls; if(text!=null) e.textContent=text; return e; }
  function stars(n){ n=Math.max(1,Math.min(5,Math.round(n))); return '★★★★★'.slice(0,n)+'☆☆☆☆☆'.slice(0,5-n); }
  fetch(SB+'/rest/v1/reviews?select=name,rating,feedback&approved=eq.true&order=created_at.desc&limit=1000',{headers:{apikey:KEY}})
  .then(function(r){ if(!r.ok) throw 0; return r.json(); })
  .catch(function(){ return []; })
  .then(function(list){
    var css=el('style',null,'.avr{margin:0 auto 70px;max-width:1180px;text-align:center}.avr h2{margin:10px auto 20px;max-width:460px}.avr-eye{font:600 12px Inter,sans-serif;letter-spacing:.14em;text-transform:uppercase}.avr-pill{display:inline-flex;flex-wrap:wrap;justify-content:center;max-width:100%;margin-bottom:30px;border-radius:99px;background:#fff;color:#0c0c0c;border:1px solid rgba(0,0,0,.1);box-shadow:0 20px 40px -24px rgba(0,0,0,.45);padding:18px 14px}.avr-pill div{padding:0 22px}.avr-pill div+div{border-left:1px solid rgba(0,0,0,.12)}.avr-pill b{display:block;font:700 36px/1.2 "Space Grotesk",sans-serif}.avr-pill span{font-size:13px;color:#5f5f66}.avr-sum{color:#5f5f66;margin-bottom:24px}.avr-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:16px;text-align:left}.avr-card{padding:24px;border-radius:20px;background:#fff;color:#0c0c0c;border:1.5px solid rgba(0,0,0,.18);box-shadow:0 16px 36px -26px rgba(0,0,0,.5)}.avr-card i{font-style:normal;color:#f5a623;letter-spacing:3px}.avr-card p{margin:10px 0;color:#5f5f66;overflow-wrap:anywhere}.avr a{display:inline-block;margin-top:22px;text-decoration:underline}');
    var box=el('section','avr');
    box.appendChild(el('div','avr-eye','● Testimonials'));
    box.appendChild(el('h2',null,list.length?'Trusted by people who use Aviqo AI':'What our users say'));
    var avg=list.length ? list.reduce(function(s,x){ return s+Number(x.rating||0); },0)/list.length : 0;
    var stats=[['10,000+','Users']];
    if(list.length) stats.push([String(list.length),list.length===1?'User review':'User reviews'],[avg.toFixed(1),'Average rating '+stars(avg)]);
    var pill=el('div','avr-pill');
    stats.forEach(function(v){ var d=el('div'); d.appendChild(el('b',null,v[0])); d.appendChild(el('span',null,v[1])); pill.appendChild(d); });
    box.appendChild(pill);
    if(list.length){
      var grid=el('div','avr-grid');
      list.slice(0,6).forEach(function(x){
        var c=el('article','avr-card'); c.appendChild(el('i',null,stars(x.rating))); c.appendChild(el('p',null,x.feedback||'')); c.appendChild(el('b',null,x.name||'Aviqo user')); grid.appendChild(c);
      });
      box.appendChild(grid);
    } else box.appendChild(el('p','avr-sum','Used Aviqo AI? Be the first to leave a review.'));
    var a=el('a',null,'Write a review →'); a.href='support.html#review'; box.appendChild(a);
    host.appendChild(css); host.appendChild(box);
  });
})();
