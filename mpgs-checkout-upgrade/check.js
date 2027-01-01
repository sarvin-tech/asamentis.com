(function(){
  'use strict';
  var API='https://mpgs-check.vercel.app/api/check';
  var D=window.MPGSDetect; if(!D) return;
  var $=function(id){return document.getElementById(id)};
  var tabs=[$('mc-tab-url'),$('mc-tab-src')], panes=[$('mc-pane-url'),$('mc-pane-src')], out=$('mc-out');
  tabs.forEach(function(t,i){t.addEventListener('click',function(){tabs.forEach(function(x,j){x.setAttribute('aria-selected',String(i===j));panes[j].hidden=i!==j;});out.innerHTML='';});});
  function esc(s){return String(s).replace(/[&<>"']/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c];});}
  var VERDICT={
    affected:'Affected: this checkout uses a version that Mastercard is retiring. It needs an upgrade to version 100.',
    check:'Check needed: not in the retiring range, but one of the October 2026 changes may still apply (see below).',
    'current-library':'Current Hosted Checkout library found. Only the server-side API version is left to confirm.',
    none:'No Mastercard Gateway checkout script found on this page.'
  };
  function render(r,source){
    var v=r.overall||'none', h='<p class="mc-verdict is-'+esc(v)+'" role="status">'+esc(VERDICT[v]||v)+'</p>';
    (r.findings||[]).forEach(function(f){
      h+='<div class="mc-find"><div><strong>'+(f.kind==='hosted-session'?'Hosted Session':'Hosted Checkout')+(f.version?' · version '+f.version:' · unversioned library')+'</strong></div>';
      h+='<div><code>'+esc(f.scriptUrl)+'</code></div>';
      if(f.hostKind==='test') h+='<p class="mc-meta">This is a test (MTF) gateway host. A live page should not load it.</p>';
      if(f.foundIn) h+='<p class="mc-meta">Found inside '+esc(f.foundIn)+'</p>';
      h+='<ul>'+(f.reasons||[]).map(function(k){return '<li>'+esc(D.REASONS[k]||k)+'</li>';}).join('')+'</ul></div>';
    });
    if(r.usage&&r.usage.lightbox) h+='<p class="mc-meta">The page calls <code>Checkout.showLightbox()</code>, the pop-up mode that only exists up to version 62.</p>';
    if(v==='none') h+='<p class="mc-hint">Most shops load the payment script only on the last step of checkout. Open that step in your browser, choose View Source, and paste it in the second tab, or enter the payment page URL.</p>';
    if(source) h+='<p class="mc-meta">'+esc(source)+'</p>';
    out.innerHTML=h;
  }
  $('mc-form-url').addEventListener('submit',function(e){
    e.preventDefault(); var u=$('mc-url').value.trim(); if(!u) return; var b=$('mc-go-url'); b.disabled=true; out.innerHTML='<p class="mc-hint">Reading the page&hellip;</p>';
    fetch(API+'?url='+encodeURIComponent(u)).then(function(r){return r.json().then(function(j){return {s:r.status,j:j};});}).then(function(x){
      if(x.j.error){ var m={'blocked-host':'That address cannot be checked.','bad-url':'Please enter a full web address, for example https://shop.example.com/checkout','bad-port':'Only standard web ports are supported.','rate-limited':'Too many checks in a minute. Please wait a little.','timeout':'The page took too long to answer.','fetch-failed':'The page could not be read. It may block automated visits: use the paste option instead.'};
        out.innerHTML='<p class="mc-verdict is-error" role="status">'+esc(m[x.j.error]||'The page could not be read.')+'</p>'; return; }
      render(x.j,'Checked '+x.j.url+' ('+x.j.scanned+' file'+(x.j.scanned===1?'':'s')+' read). The page is read once and nothing is stored.');
    }).catch(function(){ out.innerHTML='<p class="mc-verdict is-error" role="status">The checker could not be reached. Use the paste option, which runs in your browser.</p>'; })
    .then(function(){ b.disabled=false; });
  });
  $('mc-form-src').addEventListener('submit',function(e){
    e.preventDefault(); var t=$('mc-src').value; if(!t.trim()) return;
    render(D.detect(t),'Checked in your browser. Nothing was sent anywhere.');
  });
})();
