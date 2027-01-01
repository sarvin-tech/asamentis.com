/* MPGS checkout script detector. Works in Node and the browser (UMD). */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.MPGSDetect = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  var HCO_LEGACY_MAX = 62;           // Hosted Checkout v62 and earlier: legacy, being switched off
  var API_DECOM_MAX = 48;            // API v48 and earlier: decommissioned 31 March 2027
  var RE_HCO_V = /(https?:)?\/\/([a-z0-9.-]+)\/checkout\/version\/(\d{1,3})\/checkout\.js/gi;
  var RE_HCO_NEW = /(https?:)?\/\/([a-z0-9.-]+)\/static\/checkout\/checkout\.min\.js/gi;
  var RE_HS = /(https?:)?\/\/([a-z0-9.-]+)\/form\/version\/(\d{1,3})\/merchant\/([A-Za-z0-9_.-]+)\/session\.js/gi;
  var RE_LIGHTBOX = /Checkout\s*\.\s*showLightbox\s*\(/;
  var RE_PAYPAGE = /Checkout\s*\.\s*showPaymentPage\s*\(/;
  var RE_EMBED = /Checkout\s*\.\s*showEmbeddedPage\s*\(/;

  function hostKind(host) {
    host = host.toLowerCase();
    if (/(^|\.)mtf\.gateway\.mastercard\.com$/.test(host) || /^test-gateway\.mastercard\.com$/.test(host) || /(^|[.-])test[.-]/.test(host) || /(^|\.)mtf\./.test(host)) return 'test';
    if (/(^|\.)gateway\.mastercard\.com$/.test(host)) return 'mastercard';
    return 'other';
  }
  function maskMerchant(m) {
    if (!m) return m;
    if (m.length <= 4) return '****';
    return m.slice(0, 2) + '*'.repeat(Math.max(2, m.length - 4)) + m.slice(-2);
  }
  function cleanUrl(proto, rest) { return (proto ? proto : 'https:') + '//' + rest; }

  function detect(text) {
    text = String(text || '');
    var findings = [], seen = {}, m;
    function add(f) { var k = f.kind + '|' + f.scriptUrl; if (seen[k]) return; seen[k] = 1; findings.push(f); }
    RE_HCO_V.lastIndex = 0;
    while ((m = RE_HCO_V.exec(text))) {
      var v = parseInt(m[3], 10), url = cleanUrl(m[1], m[0].replace(/^(https?:)?\/\//i, ''));
      var f = { kind: 'hosted-checkout', version: v, host: m[2].toLowerCase(), hostKind: hostKind(m[2]), scriptUrl: url };
      if (v <= HCO_LEGACY_MAX) { f.status = 'affected'; f.reasons = ['hco-legacy']; if (v <= API_DECOM_MAX) f.reasons.push('api-decommission'); }
      else { f.status = 'check'; f.reasons = ['versioned-hco-script']; }
      add(f);
    }
    RE_HCO_NEW.lastIndex = 0;
    while ((m = RE_HCO_NEW.exec(text))) {
      add({ kind: 'hosted-checkout', version: null, host: m[2].toLowerCase(), hostKind: hostKind(m[2]),
        scriptUrl: cleanUrl(m[1], m[0].replace(/^(https?:)?\/\//i, '')), status: 'current-library', reasons: ['server-version-unknown'] });
    }
    RE_HS.lastIndex = 0;
    while ((m = RE_HS.exec(text))) {
      var hv = parseInt(m[3], 10);
      var raw = m[0].replace(/^(https?:)?\/\//i, '');
      var masked = raw.replace('/merchant/' + m[4] + '/', '/merchant/' + maskMerchant(m[4]) + '/');
      var hf = { kind: 'hosted-session', version: hv, host: m[2].toLowerCase(), hostKind: hostKind(m[2]),
        scriptUrl: cleanUrl(m[1], masked), reasons: ['session-creation', 'session-id-format'] };
      if (hv <= API_DECOM_MAX) { hf.status = 'affected'; hf.reasons.unshift('api-decommission'); } else hf.status = 'check';
      add(hf);
    }
    var usage = { lightbox: RE_LIGHTBOX.test(text), paymentPage: RE_PAYPAGE.test(text), embedded: RE_EMBED.test(text) };
    var rank = { none: 0, 'current-library': 1, check: 2, affected: 3 }, worst = 'none';
    findings.forEach(function (f) { if (rank[f.status] > rank[worst]) worst = f.status; });
    return { findings: findings, usage: usage, overall: worst };
  }

  // Find same-site script srcs worth scanning (for the server-side checker)
  function scriptSrcs(html) {
    var out = [], re = /<script\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi, m;
    while ((m = re.exec(String(html || '')))) out.push(m[1]);
    return out;
  }

  var REASONS = {
    'hco-legacy': 'Legacy Hosted Checkout (version 62 or earlier). Mastercard says it is switching this off "in the coming months"; merchants must move to Hosted Checkout version 100. The old Lightbox pop-up only exists in these versions.',
    'api-decommission': 'API version 48 or earlier. Mastercard decommissions v48, v47, v43, v40, v38, v37, v35 and earlier on 31 March 2027; merchants must migrate to version 100 before that date.',
    'versioned-hco-script': 'Hosted Checkout version 63 or later, loaded from a versioned script URL. Not in the legacy range, but the server call that creates the checkout session has its own API version: check that it is not v48 or earlier.',
    'server-version-unknown': 'Current Hosted Checkout library. The API version of the server call (INITIATE_CHECKOUT) is not visible from outside; check that it is not v48 or earlier.',
    'session-creation': 'Hosted Session: Mastercard is removing automatic session creation in all API versions, including version 100. If the page calls PaymentSession.configure() without a session created on the server first, it will break.',
    'session-id-format': 'Hosted Session: payment session IDs may now contain special characters and be 31 to 35 characters long. Any code that checks the format, prefix or length of the session ID must accept this.'
  };

  return { detect: detect, scriptSrcs: scriptSrcs, hostKind: hostKind, maskMerchant: maskMerchant, REASONS: REASONS, HCO_LEGACY_MAX: HCO_LEGACY_MAX, API_DECOM_MAX: API_DECOM_MAX };
});
