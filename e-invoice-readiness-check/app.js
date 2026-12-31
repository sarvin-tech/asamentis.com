/* User interface for the e-invoice readiness check. Runs locally; makes no network requests and stores nothing. */
(function () {
  'use strict';
  var C = window.EInvoiceCheck;
  var SAMPLES = window.EInvoiceSamples || [];
  var $ = function (id) { return document.getElementById(id); };

  var input = $('ec-input'), fw = $('ec-framework'), sample = $('ec-sample'), file = $('ec-file');
  var runBtn = $('ec-run'), clearBtn = $('ec-clear'), msg = $('ec-message'), out = $('ec-report'), fileName = $('ec-file-name');
  if (!C || !input) return;

  var FW_LABEL = { KSA: 'ZATCA Phase 2, Kingdom of Saudi Arabia', UAE: 'PINT AE 1.0.5, United Arab Emirates', SK: 'Peppol BIS Billing 3.0, Slovakia (eFaktura)' };
  var STATUS_LABEL = { pass: 'Pass', fail: 'Fail', warn: 'Warning', na: 'Not applicable' };
  var last = null, issuesOnly = false;

  SAMPLES.forEach(function (s) {
    var o = document.createElement('option');
    o.value = s.id; o.textContent = s.label;
    sample.appendChild(o);
  });

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined && text !== null) e.textContent = text;
    return e;
  }
  function setMessage(text, kind) {
    msg.textContent = text || '';
    msg.className = 'ec-message' + (kind ? ' ec-message--' + kind : '');
    msg.hidden = !text;
  }
  function today() {
    var d = new Date();
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }
  function parseXml(text) {
    try {
      var doc = new DOMParser().parseFromString(text, 'application/xml');
      var err = doc.getElementsByTagNameNS('*', 'parsererror');
      if (err.length || !doc.documentElement || doc.documentElement.localName === 'parsererror') {
        return { error: cleanParserError(err[0] ? err[0].textContent : '') };
      }
      return doc;
    } catch (e) { return { error: String(e && e.message || e) }; }
  }

  function cleanParserError(raw) {
    var t = String(raw || '').replace(/\s+/g, ' ').trim();
    var m = /line (\d+) at column (\d+):\s*(.+?)(?:\s*Below is a rendering.*)?$/i.exec(t);
    if (m) return 'error on line ' + m[1] + ', column ' + m[2] + ': ' + m[3].replace(/\.$/, '').slice(0, 160) + '.';
    var f = /XML Parsing Error:\s*(.+?)\s*Location:.*?Line Number (\d+), Column (\d+)/i.exec(t);
    if (f) return 'error on line ' + f[2] + ', column ' + f[3] + ': ' + f[1].replace(/\.$/, '').slice(0, 160) + '.';
    t = t.replace(/^This page contains the following errors:\s*/i, '').replace(/\s*Below is a rendering.*$/i, '');
    return (t || 'parser error').slice(0, 200);
  }

  sample.addEventListener('change', function () {
    var s = SAMPLES.filter(function (x) { return x.id === sample.value; })[0];
    if (!s) return;
    input.value = s.text;
    fw.value = 'auto';
    fileName.textContent = '';
    setMessage('Sample loaded: ' + s.label + '. Select Run check.', 'info');
    out.hidden = true; out.textContent = '';
  });

  file.addEventListener('change', function () {
    var f = file.files && file.files[0];
    if (!f) return;
    if (f.size > 2 * 1024 * 1024) { setMessage('The file is larger than 2 MB. Check one invoice at a time.', 'error'); file.value = ''; return; }
    var r = new FileReader();
    r.onload = function () {
      input.value = String(r.result || '');
      fileName.textContent = f.name;
      sample.value = '';
      setMessage('File read locally: ' + f.name + '. Select Run check.', 'info');
      out.hidden = true; out.textContent = '';
      file.value = '';
    };
    r.onerror = function () { setMessage('The file could not be read.', 'error'); };
    r.readAsText(f);
  });

  clearBtn.addEventListener('click', function () {
    input.value = ''; sample.value = ''; fw.value = 'auto'; fileName.textContent = '';
    setMessage('', null); out.hidden = true; out.textContent = ''; last = null;
    input.focus();
  });

  runBtn.addEventListener('click', run);
  input.addEventListener('keydown', function (e) {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); run(); }
  });

  function run() {
    var res;
    try {
      res = C.analyze(input.value, { parseXml: parseXml, today: today(), jurisdiction: fw.value });
    } catch (e) {
      res = { error: 'internal', message: 'The document could not be checked. Make sure it is a single UBL 2.1 invoice or a JSON object in the documented format.' };
    }
    if (res.error) {
      out.hidden = true; out.textContent = '';
      setMessage(res.message, 'error');
      return;
    }
    setMessage('', null);
    last = res; last.checkedAt = new Date();
    issuesOnly = false;
    render();
    out.hidden = false;
    out.focus({ preventScroll: true });
    out.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function render() {
    var r = last;
    out.textContent = '';
    var head = el('div', 'ec-rh');
    var top = el('div', 'ec-rh__top');
    var titles = el('div');
    titles.appendChild(el('p', 'ec-eyebrow', 'Readiness report'));
    titles.appendChild(el('h2', 'ec-rh__title', r.jurisdiction === 'KSA' ? 'ZATCA Phase 2 basic field check' : (r.jurisdiction === 'SK' ? 'Slovakia eFaktura basic field check' : 'UAE PINT AE basic field check')));
    top.appendChild(titles);
    var verdict = el('p', 'ec-verdict ec-verdict--' + r.verdict);
    verdict.textContent = r.verdict === 'fail' ? 'Not ready: ' + r.counts.fail + ' check' + (r.counts.fail === 1 ? '' : 's') + ' failed'
      : r.verdict === 'warn' ? 'Review: ' + r.counts.warn + ' warning' + (r.counts.warn === 1 ? '' : 's')
      : 'No issues found in the checked fields';
    top.appendChild(verdict);
    head.appendChild(top);

    var meta = el('dl', 'ec-meta');
    function m(k, v) { var d = el('div'); d.appendChild(el('dt', null, k)); d.appendChild(el('dd', null, v)); meta.appendChild(d); }
    m('Framework', FW_LABEL[r.jurisdiction]);
    m('Document', (r.documentId || 'No invoice number') + (r.typeCode ? ' (type ' + r.typeCode + ')' : ''));
    m('Input', r.input === 'json' ? 'JSON (documented format)' : 'UBL 2.1 XML');
    m('Checked', r.checkedAt.toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) + ', in this browser');
    head.appendChild(meta);

    var counts = el('div', 'ec-counts');
    [['pass', 'Passed'], ['fail', 'Failed'], ['warn', 'Warnings'], ['na', 'Not applicable']].forEach(function (c) {
      var b = el('div', 'ec-count ec-count--' + c[0]);
      b.appendChild(el('span', 'ec-count__n', String(r.counts[c[0]] || 0)));
      b.appendChild(document.createTextNode(' '));
      b.appendChild(el('span', 'ec-count__l', c[1]));
      counts.appendChild(b);
    });
    head.appendChild(counts);

    var bar = el('div', 'ec-toolbar');
    var seg = el('div', 'ec-seg');
    seg.setAttribute('role', 'group'); seg.setAttribute('aria-label', 'Rows to show');
    var bAll = el('button', 'ec-seg__btn', 'All checks'); bAll.type = 'button';
    var bIss = el('button', 'ec-seg__btn', 'Issues only'); bIss.type = 'button';
    bAll.setAttribute('aria-pressed', String(!issuesOnly)); bIss.setAttribute('aria-pressed', String(issuesOnly));
    bAll.addEventListener('click', function () { issuesOnly = false; render(); });
    bIss.addEventListener('click', function () { issuesOnly = true; render(); });
    seg.appendChild(bAll); seg.appendChild(bIss);
    bar.appendChild(seg);
    var actions = el('div', 'ec-toolbar__actions');
    var pBtn = el('button', 'ec-btn ec-btn--ghost', 'Print or save as PDF'); pBtn.type = 'button';
    pBtn.addEventListener('click', function () { window.print(); });
    var cBtn = el('button', 'ec-btn ec-btn--ghost', 'Download CSV'); cBtn.type = 'button';
    cBtn.addEventListener('click', downloadCsv);
    actions.appendChild(pBtn); actions.appendChild(cBtn);
    bar.appendChild(actions);
    head.appendChild(bar);
    out.appendChild(head);

    var sections = [];
    r.rows.forEach(function (row) { if (sections.indexOf(row.section) < 0) sections.push(row.section); });
    var shown = 0;
    sections.forEach(function (sec) {
      var rows = r.rows.filter(function (x) { return x.section === sec && (!issuesOnly || x.status === 'fail' || x.status === 'warn'); });
      if (!rows.length) return;
      shown += rows.length;
      var block = el('section', 'ec-sec');
      var h = el('h3', 'ec-sec__title', sec);
      var secAll = r.rows.filter(function (x) { return x.section === sec; });
      var nf = secAll.filter(function (x) { return x.status === 'fail'; }).length;
      h.appendChild(el('span', 'ec-sec__count', nf ? nf + ' failed' : secAll.length + ' checked'));
      block.appendChild(h);
      var wrap = el('div', 'ec-table-wrap');
      var tbl = el('table', 'ec-table');
      var thead = el('thead'); var tr = el('tr');
      ['Field', 'Term', 'Rule', 'Status', 'Finding'].forEach(function (t, i) {
        var th = el('th', 'ec-col-' + i, t); th.scope = 'col'; tr.appendChild(th);
      });
      thead.appendChild(tr); tbl.appendChild(thead);
      var tb = el('tbody');
      rows.forEach(function (x) {
        var tr2 = el('tr', 'ec-row--' + x.status);
        tr2.appendChild(el('td', 'ec-col-0', x.field));
        tr2.appendChild(el('td', 'ec-col-1 ec-code', x.term));
        tr2.appendChild(el('td', 'ec-col-2 ec-code', x.rule));
        var st = el('td', 'ec-col-3');
        st.appendChild(el('span', 'ec-status ec-status--' + x.status, STATUS_LABEL[x.status]));
        tr2.appendChild(st);
        tr2.appendChild(el('td', 'ec-col-4', x.detail));
        tb.appendChild(tr2);
      });
      tbl.appendChild(tb);
      wrap.appendChild(tbl);
      block.appendChild(wrap);
      out.appendChild(block);
    });
    if (!shown) out.appendChild(el('p', 'ec-empty', 'No failed checks or warnings.'));
    var foot = el('p', 'ec-disclaimer', 'Basic check, not a certification. It covers selected mandatory fields and arithmetic from the official sources listed on this page. It does not validate the XML schema, run the full official rule sets, verify signatures or hashes, or submit anything to ZATCA, an Accredited Service Provider or the Peppol network.');
    out.appendChild(foot);
  }

  function csvCell(v) { v = String(v == null ? '' : v); return /[",\n;]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; }
  function downloadCsv() {
    if (!last) return;
    var lines = [['Section', 'Field', 'Term', 'Rule', 'Status', 'Finding'].join(',')];
    last.rows.forEach(function (x) { lines.push([x.section, x.field, x.term, x.rule, STATUS_LABEL[x.status], x.detail].map(csvCell).join(',')); });
    var blob = new Blob(['\uFEFF' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'einvoice-readiness-' + (last.jurisdiction || '').toLowerCase() + '-' + String(last.documentId || 'document').replace(/[^A-Za-z0-9-]+/g, '-').slice(0, 40) + '.csv';
    document.body.appendChild(a); a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  }
})();
