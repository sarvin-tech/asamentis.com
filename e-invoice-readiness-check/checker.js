/*
 * E-invoice readiness check (basic field check).
 * Runs entirely in the browser. No network requests, no storage.
 * Rules are taken from:
 *  - ZATCA Electronic Invoice XML Implementation Standard v1.2 (2023-05-19)
 *  - ZATCA Electronic Invoice Data Dictionary v1.2 (2023-05-19)
 *  - ZATCA E-invoicing Detailed Technical Guidelines (QR code, section 6)
 *  - UAE Ministry of Finance, UAE Electronic Invoice Mandatory Fields v1.1 (28 Oct 2026)
 *  - OpenPeppol PINT AE 1.0.5 (shared PINT rules and AE specific rules)
 *  - EN 16931 and OpenPeppol BIS Billing 3.0 rules; Slovak conventions for eFaktura
 *    (Act 385/2025 as amended, Financial Administration notice of 8 Dec 2026)
 */
(function (root) {
  'use strict';

  var VERSION = '1.1.0';

  /* ---------- small helpers ---------- */

  function s(v) {
    if (v === null || v === undefined) return '';
    if (typeof v === 'number' && isFinite(v)) return String(v);
    if (typeof v === 'string') return v.trim();
    return '';
  }
  function arr(v) { return Array.isArray(v) ? v : []; }
  function obj(v) { return v && typeof v === 'object' && !Array.isArray(v) ? v : {}; }
  function has(v) { return s(v) !== ''; }

  function num(v) {
    var t = s(v);
    if (!/^[-+]?\d+(\.\d+)?$/.test(t)) return NaN;
    return parseFloat(t);
  }
  function round2(x) {
    var sign = x < 0 ? -1 : 1;
    return sign * Math.round((Math.abs(x) + 1e-9) * 100) / 100;
  }
  function fmt(x) { return isFinite(x) ? round2(x).toFixed(2) : 'n/a'; }

  function isValidDate(t) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(t)) return false;
    var y = +t.slice(0, 4), m = +t.slice(5, 7), d = +t.slice(8, 10);
    if (m < 1 || m > 12 || d < 1) return false;
    var dim = [31, (y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0)) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    return d <= dim[m - 1];
  }
  function isValidTime(t) {
    var m = /^(\d{2}):(\d{2}):(\d{2})Z?$/.exec(t);
    return !!m && +m[1] < 24 && +m[2] < 60 && +m[3] < 60;
  }

  var B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  function b64decode(str) {
    var t = s(str).replace(/\s+/g, '');
    if (t === '' || t.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(t)) return null;
    var out = [];
    for (var i = 0; i < t.length; i += 4) {
      var a = B64.indexOf(t[i]), b = B64.indexOf(t[i + 1]);
      var c = t[i + 2] === '=' ? -1 : B64.indexOf(t[i + 2]);
      var d = t[i + 3] === '=' ? -1 : B64.indexOf(t[i + 3]);
      if (a < 0 || b < 0 || (t[i + 2] !== '=' && c < 0) || (t[i + 3] !== '=' && d < 0)) return null;
      var n = (a << 18) | (b << 12) | ((c < 0 ? 0 : c) << 6) | (d < 0 ? 0 : d);
      out.push((n >> 16) & 255);
      if (c >= 0) out.push((n >> 8) & 255);
      if (d >= 0) out.push(n & 255);
    }
    return out;
  }
  function utf8(bytes) {
    try {
      if (typeof TextDecoder !== 'undefined') return new TextDecoder('utf-8', { fatal: true }).decode(new Uint8Array(bytes));
    } catch (e) { return null; }
    var str = '';
    for (var i = 0; i < bytes.length; i++) str += String.fromCharCode(bytes[i]);
    try { return decodeURIComponent(escape(str)); } catch (e2) { return null; }
  }
  function parseTlv(bytes) {
    var tags = {}, i = 0;
    while (i < bytes.length) {
      if (i + 2 > bytes.length) return null;
      var tag = bytes[i], len = bytes[i + 1];
      if (tag < 1 || i + 2 + len > bytes.length) return null;
      tags[tag] = bytes.slice(i + 2, i + 2 + len);
      i += 2 + len;
    }
    return tags;
  }

  /* ---------- XML to model ---------- */

  function kids(el, name) {
    var out = [];
    if (!el || !el.childNodes) return out;
    for (var i = 0; i < el.childNodes.length; i++) {
      var c = el.childNodes[i];
      if (c.nodeType === 1 && (c.localName || c.nodeName.replace(/^.*:/, '')) === name) out.push(c);
    }
    return out;
  }
  function all(el, path) {
    var cur = el ? [el] : [];
    var parts = path.split('/');
    for (var p = 0; p < parts.length; p++) {
      var next = [];
      for (var i = 0; i < cur.length; i++) next = next.concat(kids(cur[i], parts[p]));
      cur = next;
    }
    return cur;
  }
  function one(el, path) { var r = all(el, path); return r.length ? r[0] : null; }
  function tx(el, path) {
    var n = path ? one(el, path) : el;
    return n ? s(n.textContent) : '';
  }
  function at(el, path, name) {
    var n = path ? one(el, path) : el;
    return n && n.getAttribute ? s(n.getAttribute(name)) : '';
  }
  function hasDesc(el, name) {
    if (!el || !el.childNodes) return false;
    for (var i = 0; i < el.childNodes.length; i++) {
      var c = el.childNodes[i];
      if (c.nodeType !== 1) continue;
      if ((c.localName || c.nodeName.replace(/^.*:/, '')) === name) return true;
      if (hasDesc(c, name)) return true;
    }
    return false;
  }

  function party(p) {
    if (!p) return { present: false, address: {}, partyIds: [], taxSchemes: [] };
    var taxSchemes = all(p, 'PartyTaxScheme').map(function (ts) {
      return { companyId: tx(ts, 'CompanyID'), scheme: tx(ts, 'TaxScheme/ID') };
    });
    var a = one(p, 'PostalAddress');
    return {
      present: true,
      name: tx(p, 'PartyLegalEntity/RegistrationName'),
      tradeName: tx(p, 'PartyName/Name'),
      endpointId: tx(p, 'EndpointID'),
      endpointScheme: at(p, 'EndpointID', 'schemeID'),
      partyIds: all(p, 'PartyIdentification/ID').map(function (n) { return { value: s(n.textContent), scheme: at(n, null, 'schemeID') }; }),
      taxSchemes: taxSchemes,
      legalId: tx(p, 'PartyLegalEntity/CompanyID'),
      legalIdType: at(p, 'PartyLegalEntity/CompanyID', 'schemeAgencyID'),
      legalIdAuthority: at(p, 'PartyLegalEntity/CompanyID', 'schemeAgencyName'),
      address: a ? {
        present: true,
        street: tx(a, 'StreetName'),
        building: tx(a, 'BuildingNumber'),
        postal: tx(a, 'PostalZone'),
        city: tx(a, 'CityName'),
        district: tx(a, 'CitySubdivisionName'),
        subdivision: tx(a, 'CountrySubentity'),
        country: tx(a, 'Country/IdentificationCode')
      } : { present: false }
    };
  }

  function modelFromXml(doc) {
    var r = doc.documentElement;
    var rootName = r.localName || r.nodeName.replace(/^.*:/, '');
    var isCN = rootName === 'CreditNote';
    var adr = all(r, 'AdditionalDocumentReference').map(function (d) {
      return { id: tx(d, 'ID'), uuid: tx(d, 'UUID'), embedded: tx(d, 'Attachment/EmbeddedDocumentBinaryObject') };
    });
    function findRef(id) { for (var i = 0; i < adr.length; i++) if (adr[i].id === id) return adr[i]; return null; }
    var ext = one(r, 'UBLExtensions');
    var lm = one(r, 'LegalMonetaryTotal');
    var lines = all(r, isCN ? 'CreditNoteLine' : 'InvoiceLine').map(function (l) {
      var price = one(l, 'Price');
      var qtyName = isCN ? 'CreditedQuantity' : 'InvoicedQuantity';
      return {
        id: tx(l, 'ID'),
        quantity: tx(l, qtyName),
        unitCode: at(l, qtyName, 'unitCode'),
        netAmount: tx(l, 'LineExtensionAmount'),
        itemName: tx(l, 'Item/Name'),
        itemDescription: tx(l, 'Item/Description'),
        netPrice: tx(price, 'PriceAmount'),
        baseQuantity: tx(price, 'BaseQuantity'),
        grossPrice: tx(price, 'AllowanceCharge/BaseAmount'),
        priceDiscount: tx(price, 'AllowanceCharge/Amount'),
        taxCategory: tx(l, 'Item/ClassifiedTaxCategory/ID'),
        taxPercent: tx(l, 'Item/ClassifiedTaxCategory/Percent'),
        lineTaxAmount: tx(l, 'TaxTotal/TaxAmount'),
        lineAmountWithTax: tx(l, 'TaxTotal/RoundingAmount'),
        lineAmountAED: tx(l, 'ItemPriceExtension/Amount'),
        lineTaxAED: tx(l, 'ItemPriceExtension/TaxTotal/TaxAmount'),
        allowances: all(l, 'AllowanceCharge').map(function (ac) {
          return { charge: tx(ac, 'ChargeIndicator').toLowerCase() === 'true', amount: tx(ac, 'Amount') };
        })
      };
    });
    return {
      format: 'ubl-xml',
      root: rootName,
      rootNamespace: s(r.namespaceURI),
      customizationId: tx(r, 'CustomizationID'),
      profileId: tx(r, 'ProfileID'),
      profileExecutionId: tx(r, 'ProfileExecutionID'),
      id: tx(r, 'ID'),
      uuid: tx(r, 'UUID'),
      issueDate: tx(r, 'IssueDate'),
      issueTime: tx(r, 'IssueTime'),
      dueDate: isCN ? (tx(r, 'PaymentMeans/PaymentDueDate') || tx(r, 'DueDate')) : tx(r, 'DueDate'),
      typeCode: tx(r, isCN ? 'CreditNoteTypeCode' : 'InvoiceTypeCode'),
      typeName: at(r, isCN ? 'CreditNoteTypeCode' : 'InvoiceTypeCode', 'name'),
      currency: tx(r, 'DocumentCurrencyCode'),
      taxCurrency: tx(r, 'TaxCurrencyCode'),
      exchangeRate: tx(r, 'TaxExchangeRate/CalculationRate'),
      creditNoteReasonCode: tx(r, 'DiscrepancyResponse/ResponseCode'),
      paymentMeansCodes: all(r, 'PaymentMeans/PaymentMeansCode').map(function (n) { return s(n.textContent); }),
      instructionNotes: all(r, 'PaymentMeans/InstructionNote').map(function (n) { return s(n.textContent); }),
      billingReferences: all(r, 'BillingReference/InvoiceDocumentReference/ID').map(function (n) { return s(n.textContent); }),
      supplyDate: tx(r, 'Delivery/ActualDeliveryDate'),
      buyerReference: tx(r, 'BuyerReference'),
      orderReference: tx(r, 'OrderReference/ID'),
      paymentTerms: tx(r, 'PaymentTerms/Note'),
      icv: findRef('ICV') ? findRef('ICV').uuid : '',
      pih: findRef('PIH') ? findRef('PIH').embedded : '',
      qr: findRef('QR') ? findRef('QR').embedded : '',
      hasIcvRef: !!findRef('ICV'),
      hasPihRef: !!findRef('PIH'),
      hasQrRef: !!findRef('QR'),
      signatureExtension: !!ext && hasDesc(ext, 'UBLDocumentSignatures'),
      signatureElement: kids(r, 'Signature').length > 0,
      seller: party(one(r, 'AccountingSupplierParty/Party')),
      buyer: party(one(r, 'AccountingCustomerParty/Party')),
      totals: {
        lineExtension: tx(lm, 'LineExtensionAmount'),
        taxExclusive: tx(lm, 'TaxExclusiveAmount'),
        taxInclusive: tx(lm, 'TaxInclusiveAmount'),
        allowanceTotal: tx(lm, 'AllowanceTotalAmount'),
        chargeTotal: tx(lm, 'ChargeTotalAmount'),
        prepaid: tx(lm, 'PrepaidAmount'),
        rounding: tx(lm, 'PayableRoundingAmount'),
        payable: tx(lm, 'PayableAmount')
      },
      taxTotals: all(r, 'TaxTotal').map(function (t) {
        return {
          amount: tx(t, 'TaxAmount'),
          currency: at(t, 'TaxAmount', 'currencyID'),
          subtotals: all(t, 'TaxSubtotal').map(function (st) {
            return {
              taxableAmount: tx(st, 'TaxableAmount'),
              taxAmount: tx(st, 'TaxAmount'),
              category: tx(st, 'TaxCategory/ID'),
              percent: tx(st, 'TaxCategory/Percent'),
              exemptionCode: tx(st, 'TaxCategory/TaxExemptionReasonCode'),
              exemptionReason: tx(st, 'TaxCategory/TaxExemptionReason')
            };
          })
        };
      }),
      documentAllowances: kids(r, 'AllowanceCharge').map(function (ac) {
        return { charge: tx(ac, 'ChargeIndicator').toLowerCase() === 'true', amount: tx(ac, 'Amount') };
      }),
      lines: lines
    };
  }

  /* ---------- JSON to model ---------- */

  function partyFromJson(p) {
    p = obj(p);
    var a = obj(p.address);
    var present = Object.keys(p).length > 0;
    return {
      present: present,
      name: s(p.name), tradeName: s(p.tradeName),
      endpointId: s(p.endpointId), endpointScheme: s(p.endpointScheme),
      partyIds: arr(p.partyIds).map(function (x) { x = obj(x); return { value: s(x.value), scheme: s(x.scheme) }; }),
      taxSchemes: arr(p.taxSchemes).map(function (x) { x = obj(x); return { companyId: s(x.companyId), scheme: s(x.scheme) }; }),
      legalId: s(p.legalId), legalIdType: s(p.legalIdType), legalIdAuthority: s(p.legalIdAuthority),
      address: Object.keys(a).length ? {
        present: true, street: s(a.street), building: s(a.building), postal: s(a.postal), city: s(a.city),
        district: s(a.district), subdivision: s(a.subdivision), country: s(a.country)
      } : { present: false }
    };
  }

  function modelFromJson(j) {
    j = obj(j);
    var t = obj(j.totals);
    return {
      format: 'json',
      root: s(j.root) || 'Invoice',
      rootNamespace: '',
      jurisdiction: s(j.jurisdiction).toUpperCase(),
      customizationId: s(j.customizationId), profileId: s(j.profileId), profileExecutionId: s(j.profileExecutionId),
      id: s(j.id), uuid: s(j.uuid), issueDate: s(j.issueDate), issueTime: s(j.issueTime), dueDate: s(j.dueDate),
      typeCode: s(j.typeCode), typeName: s(j.typeName), currency: s(j.currency), taxCurrency: s(j.taxCurrency),
      exchangeRate: s(j.exchangeRate), creditNoteReasonCode: s(j.creditNoteReasonCode),
      paymentMeansCodes: arr(j.paymentMeansCodes).map(s).filter(has),
      instructionNotes: arr(j.instructionNotes).map(s).filter(has),
      billingReferences: arr(j.billingReferences).map(s).filter(has),
      supplyDate: s(j.supplyDate),
      buyerReference: s(j.buyerReference), orderReference: s(j.orderReference), paymentTerms: s(j.paymentTerms),
      icv: s(j.icv), pih: s(j.pih), qr: s(j.qr),
      hasIcvRef: has(j.icv), hasPihRef: has(j.pih), hasQrRef: has(j.qr),
      signatureExtension: j.signatureExtension === true,
      signatureElement: j.signatureElement === true,
      seller: partyFromJson(j.seller),
      buyer: partyFromJson(j.buyer),
      totals: {
        lineExtension: s(t.lineExtension), taxExclusive: s(t.taxExclusive), taxInclusive: s(t.taxInclusive),
        allowanceTotal: s(t.allowanceTotal), chargeTotal: s(t.chargeTotal), prepaid: s(t.prepaid),
        rounding: s(t.rounding), payable: s(t.payable)
      },
      taxTotals: arr(j.taxTotals).map(function (x) {
        x = obj(x);
        return {
          amount: s(x.amount), currency: s(x.currency),
          subtotals: arr(x.subtotals).map(function (st) {
            st = obj(st);
            return {
              taxableAmount: s(st.taxableAmount), taxAmount: s(st.taxAmount), category: s(st.category),
              percent: s(st.percent), exemptionCode: s(st.exemptionCode), exemptionReason: s(st.exemptionReason)
            };
          })
        };
      }),
      documentAllowances: arr(j.documentAllowances).map(function (x) { x = obj(x); return { charge: x.charge === true, amount: s(x.amount) }; }),
      lines: arr(j.lines).map(function (l) {
        l = obj(l);
        return {
          id: s(l.id), quantity: s(l.quantity), unitCode: s(l.unitCode), netAmount: s(l.netAmount),
          itemName: s(l.itemName), itemDescription: s(l.itemDescription), netPrice: s(l.netPrice),
          baseQuantity: s(l.baseQuantity), grossPrice: s(l.grossPrice), priceDiscount: s(l.priceDiscount),
          taxCategory: s(l.taxCategory), taxPercent: s(l.taxPercent), lineTaxAmount: s(l.lineTaxAmount),
          lineAmountWithTax: s(l.lineAmountWithTax), lineAmountAED: s(l.lineAmountAED), lineTaxAED: s(l.lineTaxAED),
          allowances: arr(l.allowances).map(function (x) { x = obj(x); return { charge: x.charge === true, amount: s(x.amount) }; })
        };
      })
    };
  }

  /* ---------- report builder ---------- */

  function Report(jurisdiction) {
    this.jurisdiction = jurisdiction;
    this.rows = [];
  }
  Report.prototype.add = function (section, field, term, rule, status, detail) {
    this.rows.push({ section: section, field: field, term: term, rule: rule, status: status, detail: detail });
  };
  Report.prototype.req = function (section, field, term, rule, value, okDetail, missingDetail) {
    if (has(value)) this.add(section, field, term, rule, 'pass', okDetail || ('Present: ' + clip(value)));
    else this.add(section, field, term, rule, 'fail', missingDetail || 'Missing. This field is mandatory.');
  };
  Report.prototype.finish = function () {
    var c = { pass: 0, fail: 0, warn: 0, na: 0 };
    this.rows.forEach(function (r) { c[r.status] = (c[r.status] || 0) + 1; });
    return { jurisdiction: this.jurisdiction, rows: this.rows, counts: c, verdict: c.fail > 0 ? 'fail' : (c.warn > 0 ? 'warn' : 'pass') };
  };
  function clip(v) { v = s(v); return v.length > 60 ? v.slice(0, 57) + '...' : v; }

  function cmpAmount(rep, section, field, term, rule, actual, expected, label) {
    var a = num(actual);
    if (!isFinite(a) || !isFinite(expected)) {
      rep.add(section, field, term, rule, 'na', 'Not evaluated: one or more amounts are missing or not numeric.');
      return;
    }
    var diff = Math.abs(round2(a) - round2(expected));
    if (diff < 0.005) rep.add(section, field, term, rule, 'pass', 'Stated ' + fmt(a) + ' = ' + label + ' ' + fmt(expected) + '.');
    else if (diff <= 0.0100001) rep.add(section, field, term, rule, 'warn', 'Stated ' + fmt(a) + ', ' + label + ' ' + fmt(expected) + ' (difference 0.01). Check the rounding method.');
    else rep.add(section, field, term, rule, 'fail', 'Stated ' + fmt(a) + ', but ' + label + ' is ' + fmt(expected) + '.');
  }

  function sum(list, key) {
    var t = 0;
    for (var i = 0; i < list.length; i++) { var v = num(list[i][key]); if (!isFinite(v)) return NaN; t += v; }
    return t;
  }
  function allowSums(m) {
    var a = 0, c = 0, ok = true;
    m.documentAllowances.forEach(function (x) { var v = num(x.amount); if (!isFinite(v)) ok = false; else if (x.charge) c += v; else a += v; });
    return ok ? { allowances: a, charges: c } : null;
  }

  function lineCheck(rep, section, field, term, rule, lines, test, failText) {
    if (!lines.length) { rep.add(section, field, term, rule, 'na', 'No invoice lines found.'); return; }
    var bad = [];
    lines.forEach(function (l, i) { var r = test(l, i); if (r !== true && r !== null) bad.push('Line ' + (l.id || (i + 1)) + ': ' + (r || failText)); });
    var applicable = lines.filter(function (l, i) { return test(l, i) !== null; }).length;
    if (!applicable) rep.add(section, field, term, rule, 'na', 'Not applicable to the lines in this document.');
    else if (!bad.length) rep.add(section, field, term, rule, 'pass', 'All ' + applicable + ' applicable line(s) comply.');
    else rep.add(section, field, term, rule, 'fail', bad.join('; ') + '.');
  }

  function mainTaxTotal(m) {
    for (var i = 0; i < m.taxTotals.length; i++) if (m.taxTotals[i].subtotals.length) return m.taxTotals[i];
    return m.taxTotals[0] || null;
  }
  function subtotals(m) {
    var t = [];
    m.taxTotals.forEach(function (x) { t = t.concat(x.subtotals); });
    return t;
  }

  /* ---------- ZATCA (KSA) Phase 2 ---------- */

  function checkKSA(m, opts) {
    var rep = new Report('KSA');
    var D = 'Document', C = 'Chaining, QR and stamp', S = 'Seller', B = 'Buyer', T = 'Totals', V = 'VAT breakdown', L = 'Invoice lines';
    var sub = m.typeName.slice(0, 2);
    var std = sub === '01', simp = sub === '02';
    var isExport = m.typeName.charAt(4) === '1';
    var selfBilled = m.typeName.charAt(6) === '1';
    var summary = m.typeName.charAt(5) === '1';
    var note = m.typeCode === '381' || m.typeCode === '383';

    // Document
    if (m.profileId === 'reporting:1.0') rep.add(D, 'Business process type', 'BT-23', 'BR-KSA-EN16931-01', 'pass', 'reporting:1.0');
    else rep.add(D, 'Business process type', 'BT-23', 'BR-KSA-EN16931-01', 'fail', has(m.profileId) ? 'Found "' + clip(m.profileId) + '"; must be "reporting:1.0".' : 'Missing; must be "reporting:1.0".');
    rep.req(D, 'Invoice number', 'BT-1', 'BR-02', m.id);
    if (!has(m.uuid)) rep.add(D, 'Invoice UUID', 'KSA-1', 'BR-KSA-03', 'fail', 'Missing. A UUID generated by the issuing solution is mandatory.');
    else if (!/^[A-Za-z0-9-]+$/.test(m.uuid)) rep.add(D, 'Invoice UUID', 'KSA-1', 'BR-KSA-03', 'fail', 'Contains characters other than letters, digits and dashes.');
    else rep.add(D, 'Invoice UUID', 'KSA-1', 'BR-KSA-03', 'pass', 'Present: ' + clip(m.uuid));
    if (!has(m.issueDate)) rep.add(D, 'Issue date', 'BT-2', 'BR-03, BR-KSA-F-01', 'fail', 'Missing.');
    else if (!isValidDate(m.issueDate)) rep.add(D, 'Issue date', 'BT-2', 'BR-03, BR-KSA-F-01', 'fail', '"' + clip(m.issueDate) + '" is not a valid YYYY-MM-DD date.');
    else if (opts.today && m.issueDate > opts.today) rep.add(D, 'Issue date', 'BT-2', 'BR-KSA-04', 'fail', m.issueDate + ' is later than today (' + opts.today + ').');
    else rep.add(D, 'Issue date', 'BT-2', 'BR-03, BR-KSA-04', 'pass', m.issueDate);
    if (!has(m.issueTime)) rep.add(D, 'Issue time', 'KSA-25', 'BR-KSA-70', 'fail', 'Missing. Format hh:mm:ss (AST) or hh:mm:ssZ (UTC).');
    else if (!isValidTime(m.issueTime)) rep.add(D, 'Issue time', 'KSA-25', 'BR-KSA-70', 'fail', '"' + clip(m.issueTime) + '" is not hh:mm:ss or hh:mm:ssZ.');
    else rep.add(D, 'Issue time', 'KSA-25', 'BR-KSA-70', 'pass', m.issueTime);
    if (!has(m.typeCode)) rep.add(D, 'Invoice type code', 'BT-3', 'BR-04, BR-KSA-05', 'fail', 'Missing.');
    else if (['388', '386', '383', '381'].indexOf(m.typeCode) < 0) rep.add(D, 'Invoice type code', 'BT-3', 'BR-KSA-05', 'fail', '"' + clip(m.typeCode) + '" is not one of 388, 386, 383, 381.');
    else rep.add(D, 'Invoice type code', 'BT-3', 'BR-KSA-05', 'pass', m.typeCode + ({ '388': ' (tax invoice)', '386': ' (prepayment invoice)', '383': ' (debit note)', '381': ' (credit note)' })[m.typeCode]);
    if (!/^0[12][01]{5}$/.test(m.typeName)) rep.add(D, 'Invoice transaction code', 'KSA-2', 'BR-KSA-06', 'fail', has(m.typeName) ? '"' + clip(m.typeName) + '" does not match NNPNESB (01 or 02 followed by five 0/1 flags).' : 'Missing (InvoiceTypeCode/@name). Structure NNPNESB, e.g. 0100000.');
    else rep.add(D, 'Invoice transaction code', 'KSA-2', 'BR-KSA-06', 'pass', m.typeName + (std ? ' (tax invoice)' : ' (simplified tax invoice)'));
    if (/^0[12][01]{5}$/.test(m.typeName)) {
      if (isExport && selfBilled) rep.add(D, 'Self-billing with export', 'KSA-2', 'BR-KSA-07', 'fail', 'Self-billing (position 7) is not allowed for export invoices (position 5).');
      else rep.add(D, 'Self-billing with export', 'KSA-2', 'BR-KSA-07', 'pass', 'Flags are consistent.');
      if (simp) {
        if (isExport || selfBilled) rep.add(D, 'Simplified invoice flags', 'KSA-2', 'BR-KSA-31', 'fail', 'Simplified invoices accept only third-party, nominal and summary flags.');
        else rep.add(D, 'Simplified invoice flags', 'KSA-2', 'BR-KSA-31', 'pass', 'Only permitted flags are set.');
      }
    }
    if (!/^[A-Z]{3}$/.test(m.currency)) rep.add(D, 'Invoice currency code', 'BT-5', 'BR-05, BR-KSA-CL-01', 'fail', has(m.currency) ? '"' + clip(m.currency) + '" is not an ISO 4217 alpha-3 code.' : 'Missing.');
    else rep.add(D, 'Invoice currency code', 'BT-5', 'BR-05', 'pass', m.currency);
    if (!has(m.taxCurrency)) rep.add(D, 'Tax currency code', 'BT-6', 'BR-KSA-68', 'fail', 'Missing. Must be present and equal to SAR.');
    else if (m.taxCurrency !== 'SAR') rep.add(D, 'Tax currency code', 'BT-6', 'BR-KSA-EN16931-02', 'fail', 'Found "' + clip(m.taxCurrency) + '"; must be SAR.');
    else rep.add(D, 'Tax currency code', 'BT-6', 'BR-KSA-68, BR-KSA-EN16931-02', 'pass', 'SAR');
    if (m.typeCode === '388' && std) {
      if (!has(m.supplyDate)) rep.add(D, 'Supply date', 'KSA-5', 'BR-KSA-15', 'fail', 'Missing. Required on standard tax invoices (388, subtype 01).');
      else if (!isValidDate(m.supplyDate)) rep.add(D, 'Supply date', 'KSA-5', 'BR-KSA-15, BR-KSA-F-01', 'fail', '"' + clip(m.supplyDate) + '" is not a valid YYYY-MM-DD date.');
      else rep.add(D, 'Supply date', 'KSA-5', 'BR-KSA-15', 'pass', m.supplyDate);
    } else rep.add(D, 'Supply date', 'KSA-5', 'BR-KSA-15', 'na', 'Required only for standard tax invoices (388, subtype 01).');
    if (note) {
      if (m.billingReferences.length) rep.add(D, 'Billing reference (original invoice)', 'BT-25', 'BR-KSA-56', 'pass', 'Present: ' + clip(m.billingReferences[0]));
      else rep.add(D, 'Billing reference (original invoice)', 'BT-25', 'BR-KSA-56', 'fail', 'Missing. Credit and debit notes must reference the original invoice.');
      if (m.instructionNotes.length) rep.add(D, 'Reason for issuing the note', 'KSA-10', 'BR-KSA-17', 'pass', 'Present.');
      else rep.add(D, 'Reason for issuing the note', 'KSA-10', 'BR-KSA-17', 'fail', 'Missing (PaymentMeans/InstructionNote).');
    } else {
      rep.add(D, 'Billing reference (original invoice)', 'BT-25', 'BR-KSA-56', 'na', 'Required only for credit and debit notes.');
    }

    // Chaining, QR and stamp
    if (!has(m.icv)) rep.add(C, 'Invoice counter value (ICV)', 'KSA-16', 'BR-KSA-33', 'fail', m.hasIcvRef ? 'The ICV reference exists but has no value in cbc:UUID.' : 'Missing. Add AdditionalDocumentReference with ID "ICV" and the counter in cbc:UUID.');
    else if (!/^\d+$/.test(m.icv)) rep.add(C, 'Invoice counter value (ICV)', 'KSA-16', 'BR-KSA-34', 'fail', '"' + clip(m.icv) + '" must contain digits only.');
    else rep.add(C, 'Invoice counter value (ICV)', 'KSA-16', 'BR-KSA-33, BR-KSA-34', 'pass', m.icv);
    if (!has(m.pih)) rep.add(C, 'Previous invoice hash (PIH)', 'KSA-13', 'BR-KSA-61', 'fail', 'Missing. Add AdditionalDocumentReference with ID "PIH". The first invoice uses the constant given by ZATCA (base64 SHA-256 of "0").');
    else {
      var ph = b64decode(m.pih);
      var phText = ph ? utf8(ph) : null;
      if (!ph) rep.add(C, 'Previous invoice hash (PIH)', 'KSA-13', 'BR-KSA-26', 'fail', 'Not valid base64.');
      else if (ph.length === 32 || (phText && /^[0-9a-f]{64}$/i.test(phText))) rep.add(C, 'Previous invoice hash (PIH)', 'KSA-13', 'BR-KSA-61, BR-KSA-26', 'pass', 'Present and base64-encoded SHA-256 shape. Chain continuity is not verified here.');
      else rep.add(C, 'Previous invoice hash (PIH)', 'KSA-13', 'BR-KSA-26', 'warn', 'Base64 is valid but does not decode to a SHA-256 value.');
    }
    if (!has(m.qr)) {
      rep.add(C, 'QR code', 'KSA-14', 'BR-KSA-27', 'fail', 'Missing. Add AdditionalDocumentReference with ID "QR" holding the base64 TLV QR payload.');
    } else {
      var qb = b64decode(m.qr);
      var tlv = qb ? parseTlv(qb) : null;
      if (!qb) rep.add(C, 'QR code', 'KSA-14', 'BR-KSA-27', 'fail', 'Not valid base64.');
      else if (!tlv) rep.add(C, 'QR code', 'KSA-14', 'BR-KSA-27; Detailed Technical Guidelines s.6', 'fail', 'Base64 is valid but the content is not a well-formed TLV sequence.');
      else {
        var miss = [];
        [1, 2, 3, 4, 5].forEach(function (k) { if (!tlv[k]) miss.push(k); });
        if (miss.length) rep.add(C, 'QR code: tags 1 to 5', 'KSA-14', 'Detailed Technical Guidelines s.6', 'fail', 'Missing TLV tag(s): ' + miss.join(', ') + '.');
        else rep.add(C, 'QR code: tags 1 to 5', 'KSA-14', 'Detailed Technical Guidelines s.6', 'pass', 'Seller name, VAT number, timestamp, total with VAT and VAT total are present.');
        var miss2 = [];
        [6, 7, 8].forEach(function (k) { if (!tlv[k]) miss2.push(k); });
        if (simp && !tlv[9]) miss2.push(9);
        if (miss2.length) rep.add(C, 'QR code: Phase 2 tags', 'KSA-14', 'Detailed Technical Guidelines s.6', 'fail', 'Missing TLV tag(s): ' + miss2.join(', ') + ' (hash, ECDSA signature, public key' + (simp ? ', CA signature for simplified invoices' : '') + ').');
        else rep.add(C, 'QR code: Phase 2 tags', 'KSA-14', 'Detailed Technical Guidelines s.6', 'pass', 'Tags 6 to 8' + (simp ? ' and 9' : '') + ' present. Cryptographic values are not verified here.');
        if (tlv[2] && tlv[4] && tlv[5]) {
          var qVat = utf8(tlv[2]) || '', qTot = num(utf8(tlv[4])), qTax = num(utf8(tlv[5]));
          var mt = mainTaxTotal(m);
          var probs = [];
          var sv = sellerVat(m);
          if (sv && qVat !== sv) probs.push('VAT number in QR (' + clip(qVat) + ') differs from BT-31 (' + sv + ')');
          if (isFinite(num(m.totals.taxInclusive)) && (!isFinite(qTot) || Math.abs(qTot - num(m.totals.taxInclusive)) > 0.005)) probs.push('total in QR (' + clip(utf8(tlv[4])) + ') differs from BT-112 (' + m.totals.taxInclusive + ')');
          if (mt && isFinite(num(mt.amount)) && (!isFinite(qTax) || Math.abs(qTax - num(mt.amount)) > 0.005)) probs.push('VAT total in QR (' + clip(utf8(tlv[5])) + ') differs from BT-110 (' + mt.amount + ')');
          if (probs.length) rep.add(C, 'QR code matches invoice', 'KSA-14', 'Detailed Technical Guidelines s.6', 'fail', probs.join('; ') + '.');
          else rep.add(C, 'QR code matches invoice', 'KSA-14', 'Detailed Technical Guidelines s.6', 'pass', 'VAT number, total with VAT and VAT total match the XML.');
        }
      }
    }
    if (m.signatureExtension) {
      if (m.signatureElement) rep.add(C, 'Cryptographic stamp', 'KSA-15', 'BR-KSA-60; Data Dictionary', 'pass', 'Signature block and cac:Signature present. Signature validity is not verified here.');
      else rep.add(C, 'Cryptographic stamp', 'KSA-15', 'BR-KSA-28, BR-KSA-29', 'warn', 'UBL signature extension present, but cac:Signature is missing.');
    } else {
      rep.add(C, 'Cryptographic stamp', 'KSA-15', simp ? 'BR-KSA-60' : 'Data Dictionary (mandatory)', 'fail', 'Missing UBLExtensions signature (UBLDocumentSignatures). ' + (simp ? 'Mandatory for simplified tax invoices and their notes.' : 'The Data Dictionary marks it mandatory for all document types.'));
    }

    // Seller
    var sp = m.seller;
    if (!sp.present) rep.add(S, 'Seller party', 'BG-4', 'BR-06', 'fail', 'AccountingSupplierParty is missing.');
    rep.req(S, 'Seller name', 'BT-27', 'BR-06', sp.name);
    var sv2 = sellerVat(m);
    if (!sv2) rep.add(S, 'Seller VAT registration number', 'BT-31', 'BR-KSA-39', 'fail', 'Missing (PartyTaxScheme/CompanyID with TaxScheme VAT).');
    else if (!/^3\d{13}3$/.test(sv2)) rep.add(S, 'Seller VAT registration number', 'BT-31', 'BR-KSA-40', 'fail', '"' + clip(sv2) + '" must be 15 digits, starting and ending with 3.');
    else rep.add(S, 'Seller VAT registration number', 'BT-31', 'BR-KSA-39, BR-KSA-40', 'pass', sv2);
    var sids = sp.partyIds;
    var okSchemes = ['CRN', 'MOM', 'MLS', '700', 'SAG', 'OTH'];
    if (sids.length !== 1) rep.add(S, 'Seller identification', 'BT-29', 'BR-KSA-08', 'fail', sids.length ? 'Must occur exactly once; found ' + sids.length + '.' : 'Missing (e.g. commercial registration with schemeID "CRN").');
    else if (okSchemes.indexOf(sids[0].scheme) < 0) rep.add(S, 'Seller identification', 'BT-29', 'BR-KSA-08', 'fail', 'schemeID "' + clip(sids[0].scheme) + '" is not one of CRN, MOM, MLS, 700, SAG, OTH.');
    else if (!/^[A-Za-z0-9]+$/.test(sids[0].value)) rep.add(S, 'Seller identification', 'BT-29', 'BR-KSA-08', 'fail', 'Must contain only letters and digits.');
    else rep.add(S, 'Seller identification', 'BT-29', 'BR-KSA-08', 'pass', sids[0].scheme + ' ' + clip(sids[0].value));
    var sa = sp.address || {};
    var saMiss = [];
    if (!has(sa.street)) saMiss.push('street (BT-35)');
    if (!has(sa.building)) saMiss.push('building number (KSA-17)');
    if (!has(sa.postal)) saMiss.push('postal code (BT-38)');
    if (!has(sa.city)) saMiss.push('city (BT-37)');
    if (!has(sa.district)) saMiss.push('district (KSA-3)');
    if (!has(sa.country)) saMiss.push('country code (BT-40)');
    if (saMiss.length) rep.add(S, 'Seller national address', 'BG-5', 'BR-KSA-09', 'fail', 'Missing: ' + saMiss.join(', ') + '.');
    else rep.add(S, 'Seller national address', 'BG-5', 'BR-KSA-09', 'pass', 'All required address parts present.');
    if (has(sa.building)) {
      if (/^\d{4}$/.test(sa.building)) rep.add(S, 'Seller building number', 'KSA-17', 'BR-KSA-37', 'pass', sa.building);
      else rep.add(S, 'Seller building number', 'KSA-17', 'BR-KSA-37', 'fail', '"' + clip(sa.building) + '" must be exactly 4 digits.');
    }
    if (has(sa.postal)) {
      if (/^\d{5}$/.test(sa.postal)) rep.add(S, 'Seller postal code', 'BT-38', 'BR-KSA-66', 'pass', sa.postal);
      else rep.add(S, 'Seller postal code', 'BT-38', 'BR-KSA-66', 'fail', '"' + clip(sa.postal) + '" must be exactly 5 digits.');
    }

    // Buyer
    var bp = m.buyer, ba = bp.address || {};
    var bvat = vatOf(bp);
    if (std || (simp && summary)) {
      rep.req(B, 'Buyer name', 'BT-44', std ? 'BR-KSA-42' : 'BR-KSA-71', bp.name, null, 'Missing. Required on ' + (std ? 'standard tax invoices and their notes.' : 'simplified summary invoices.'));
    } else rep.add(B, 'Buyer name', 'BT-44', 'BR-KSA-42', 'na', 'Not required on simplified tax invoices (subtype 02).');
    if (std) {
      var bMiss = [];
      if (!has(ba.street)) bMiss.push('street (BT-50)');
      if (!has(ba.city)) bMiss.push('city (BT-52)');
      if (!has(ba.country)) bMiss.push('country code (BT-55)');
      if (ba.country === 'SA') {
        if (!has(ba.building)) bMiss.push('building number (KSA-18)');
        if (!has(ba.postal)) bMiss.push('postal code (BT-53)');
        if (!has(ba.district)) bMiss.push('district (KSA-4)');
      }
      var bRule = ba.country === 'SA' ? 'BR-KSA-10, BR-KSA-63' : 'BR-KSA-10';
      if (bMiss.length) rep.add(B, 'Buyer address', 'BG-8', bRule, 'fail', 'Missing: ' + bMiss.join(', ') + '.');
      else rep.add(B, 'Buyer address', 'BG-8', bRule, 'pass', 'Required address parts present.');
      if (ba.country === 'SA' && has(ba.postal)) {
        if (/^\d{5}$/.test(ba.postal)) rep.add(B, 'Buyer postal code', 'BT-53', 'BR-KSA-67', 'pass', ba.postal);
        else rep.add(B, 'Buyer postal code', 'BT-53', 'BR-KSA-67', 'fail', '"' + clip(ba.postal) + '" must be exactly 5 digits.');
      }
    } else rep.add(B, 'Buyer address', 'BG-8', 'BR-KSA-10', 'na', 'Not required on simplified tax invoices (subtype 02).');
    if (isExport) {
      if (bvat) rep.add(B, 'Buyer VAT number', 'BT-48', 'BR-KSA-46', 'fail', 'Must not be present on an export invoice.');
      else rep.add(B, 'Buyer VAT number', 'BT-48', 'BR-KSA-46', 'pass', 'Not present, as required for exports.');
    } else if (bvat) {
      if (/^3\d{13}3$/.test(bvat)) rep.add(B, 'Buyer VAT number', 'BT-48', 'BR-KSA-44', 'pass', bvat);
      else rep.add(B, 'Buyer VAT number', 'BT-48', 'BR-KSA-44', 'fail', '"' + clip(bvat) + '" must be 15 digits, starting and ending with 3.');
    }
    if (std && !bvat) {
      var bid = bp.partyIds[0];
      var bSchemes = ['TIN', 'CRN', 'MOM', 'MLS', '700', 'SAG', 'NAT', 'GCC', 'IQA', 'PAS', 'OTH'];
      if (!bid || !has(bid.value)) rep.add(B, 'Other buyer ID', 'BT-46', 'BR-KSA-81', 'fail', 'Required when the buyer VAT number (BT-48) is not provided.');
      else if (bSchemes.indexOf(bid.scheme) < 0) rep.add(B, 'Other buyer ID', 'BT-46', 'BR-KSA-14', 'fail', 'schemeID "' + clip(bid.scheme) + '" is not in the permitted list.');
      else rep.add(B, 'Other buyer ID', 'BT-46', 'BR-KSA-81, BR-KSA-14', 'pass', bid.scheme + ' ' + clip(bid.value));
    }

    commonTotals(rep, m, T, V, 'BT', 'BR');

    // VAT categories (KSA)
    var subs = subtotals(m);
    if (subs.length) {
      var badCat = [], badEx = [];
      subs.forEach(function (st) {
        if (['S', 'Z', 'E', 'O'].indexOf(st.category) < 0) badCat.push('"' + (st.category || 'blank') + '"');
        if (['E', 'O', 'Z'].indexOf(st.category) >= 0 && !has(st.exemptionCode)) badEx.push(st.category);
      });
      if (badCat.length) rep.add(V, 'VAT category code', 'BT-118', 'BR-KSA-18', 'fail', 'Not one of S, Z, E, O: ' + badCat.join(', ') + '.');
      else rep.add(V, 'VAT category code', 'BT-118', 'BR-KSA-18', 'pass', subs.map(function (x) { return x.category; }).join(', '));
      var exApplies = subs.some(function (x) { return ['E', 'O', 'Z'].indexOf(x.category) >= 0; });
      if (!exApplies) rep.add(V, 'Exemption reason code', 'BT-121', 'BR-KSA-23, BR-KSA-24, BR-KSA-69', 'na', 'No exempt, zero-rated or out-of-scope categories.');
      else if (badEx.length) rep.add(V, 'Exemption reason code', 'BT-121', 'BR-KSA-23, BR-KSA-24, BR-KSA-69', 'fail', 'Missing for category ' + badEx.join(', ') + '.');
      else rep.add(V, 'Exemption reason code', 'BT-121', 'BR-KSA-23, BR-KSA-24, BR-KSA-69', 'pass', 'Present for every E, Z and O breakdown.');
    }

    // Lines
    var ls = m.lines;
    if (!ls.length) rep.add(L, 'Invoice lines', 'BG-25', 'BR-16', 'fail', 'The invoice must contain at least one line.');
    else rep.add(L, 'Invoice lines', 'BG-25', 'BR-16', 'pass', ls.length + ' line(s).');
    lineCheck(rep, L, 'Line identifier', 'BT-126', 'BR-21', ls, function (l) { return has(l.id) || 'identifier missing'; });
    lineCheck(rep, L, 'Invoiced quantity', 'BT-129', 'BR-22', ls, function (l) { return isFinite(num(l.quantity)) || 'quantity missing or not numeric'; });
    lineCheck(rep, L, 'Line net amount', 'BT-131', 'BR-24', ls, function (l) { return isFinite(num(l.netAmount)) || 'net amount missing or not numeric'; });
    lineCheck(rep, L, 'Item name', 'BT-153', 'BR-25', ls, function (l) { return has(l.itemName) || 'item name missing'; });
    lineCheck(rep, L, 'Item net price', 'BT-146', 'BR-26', ls, function (l) { return isFinite(num(l.netPrice)) || 'net price missing or not numeric'; });
    lineCheck(rep, L, 'Item VAT category and rate', 'BT-151, BT-152', 'BR-KSA-18; Data Dictionary', ls, function (l) {
      if (['S', 'Z', 'E', 'O'].indexOf(l.taxCategory) < 0) return 'VAT category "' + (l.taxCategory || 'blank') + '" is not S, Z, E or O';
      if (!isFinite(num(l.taxPercent))) return 'VAT rate missing';
      return true;
    });
    if (std) {
      lineCheck(rep, L, 'Line VAT amount', 'KSA-11', 'BR-KSA-52', ls, function (l) { return isFinite(num(l.lineTaxAmount)) || 'line VAT amount (TaxTotal/TaxAmount) missing'; });
      lineCheck(rep, L, 'Line amount with VAT', 'KSA-12', 'BR-KSA-53, BR-KSA-51', ls, function (l) {
        var w = num(l.lineAmountWithTax);
        if (!isFinite(w)) return 'line amount with VAT (TaxTotal/RoundingAmount) missing';
        var n = num(l.netAmount), t = num(l.lineTaxAmount);
        if (isFinite(n) && isFinite(t) && Math.abs(round2(n + t) - round2(w)) > 0.005) return 'stated ' + fmt(w) + ', expected ' + fmt(n + t) + ' (BT-131 + KSA-11)';
        return true;
      });
    } else {
      rep.add(L, 'Line VAT amount and amount with VAT', 'KSA-11, KSA-12', 'BR-KSA-52, BR-KSA-53', 'na', 'Mandatory only on standard tax invoices (subtype 01).');
    }
    lineCheck(rep, L, 'Line VAT arithmetic', 'KSA-11', 'Implementation Standard s.9.6', ls, function (l) {
      var n = num(l.netAmount), p = num(l.taxPercent), t = num(l.lineTaxAmount);
      if (!isFinite(n) || !isFinite(p) || !isFinite(t)) return null;
      return Math.abs(round2(n * p / 100) - round2(t)) <= 0.0100001 || ('line VAT ' + fmt(t) + ', expected ' + fmt(n * p / 100));
    });
    return rep.finish();
  }

  function vatOf(p) {
    var v = (p.taxSchemes || []).filter(function (x) { return x.scheme === 'VAT' && has(x.companyId); });
    return v.length ? v[0].companyId : '';
  }
  function sellerVat(m) { return vatOf(m.seller); }

  function commonTotals(rep, m, T, V, pfx, rp) {
    // pfx: 'BT' (KSA) or 'IBT' (PINT AE); rp: rule prefix 'BR' or 'ibr'
    var tt = m.totals;
    var mt = mainTaxTotal(m);
    var R = function (n) { return rp === 'BR' ? 'BR-' + n : 'ibr-' + (/^\d+$/.test(n) ? ('00' + n).slice(-3) : n.toLowerCase()); };
    if (rp !== 'BR') rep.req(T, 'Sum of line net amounts', 'IBT-106', 'ibr-012', tt.lineExtension);
    rep.req(T, 'Total without VAT', pfx + '-109', R('13'), tt.taxExclusive);
    if (mt && has(mt.amount)) rep.add(T, 'Total VAT amount', pfx + '-110', rp === 'BR' ? 'Data Dictionary (mandatory)' : 'ibr-co-14', 'pass', 'Present: ' + mt.amount);
    else rep.add(T, 'Total VAT amount', pfx + '-110', rp === 'BR' ? 'Data Dictionary (mandatory)' : 'ibr-co-14', 'fail', 'Missing (TaxTotal/TaxAmount).');
    rep.req(T, 'Total with VAT', pfx + '-112', R('14'), tt.taxInclusive);
    rep.req(T, 'Amount due for payment', pfx + '-115', R('15'), tt.payable);

    var lineSum = sum(m.lines, 'netAmount');
    if (has(tt.lineExtension)) cmpAmount(rep, T, 'Sum of lines = line net amounts', pfx + '-106', R('CO-10'), tt.lineExtension, lineSum, 'sum of line net amounts');
    var ac = allowSums(m);
    cmpAmount(rep, T, 'Total without VAT = lines - allowances + charges', pfx + '-109', R('CO-13'), tt.taxExclusive, ac ? lineSum - ac.allowances + ac.charges : NaN, 'computed');
    var subs = subtotals(m);
    cmpAmount(rep, T, 'Total VAT = sum of VAT breakdown', pfx + '-110', R('CO-14'), mt ? mt.amount : '', sum(subs, 'taxAmount'), 'sum of breakdown');
    cmpAmount(rep, T, 'Total with VAT = total without VAT + VAT', pfx + '-112', R('CO-15'), tt.taxInclusive, num(tt.taxExclusive) + num(mt ? mt.amount : ''), 'computed');
    var prepaid = has(tt.prepaid) ? num(tt.prepaid) : 0, rnd = has(tt.rounding) ? num(tt.rounding) : 0;
    cmpAmount(rep, T, 'Amount due = total with VAT - prepaid + rounding', pfx + '-115', R('CO-16'), tt.payable, num(tt.taxInclusive) - prepaid + rnd, 'computed');

    if (!subs.length) {
      rep.add(V, 'VAT breakdown', pfx === 'BT' ? 'BG-23' : 'IBG-23', rp === 'BR' ? 'BR-CO-18' : 'aligned-ibrp-045 to 048', 'fail', 'No TaxSubtotal found. At least one VAT breakdown is required.');
      return;
    }
    var miss = [];
    subs.forEach(function (st, i) {
      var k = 'Breakdown ' + (i + 1) + (st.category ? ' (' + st.category + ')' : '');
      if (!isFinite(num(st.taxableAmount))) miss.push(k + ': taxable amount');
      if (!isFinite(num(st.taxAmount))) miss.push(k + ': tax amount');
      if (!has(st.category)) miss.push(k + ': category code');
      if ((st.category === 'S' || st.category === 'Z') && !isFinite(num(st.percent))) miss.push(k + ': rate');
    });
    var g = pfx === 'BT' ? 'BT-116 to BT-119' : 'IBT-116 to IBT-119';
    if (miss.length) rep.add(V, 'VAT breakdown fields', g, rp === 'BR' ? 'Data Dictionary' : 'aligned-ibrp-045 to 048', 'fail', 'Missing: ' + miss.join('; ') + '.');
    else rep.add(V, 'VAT breakdown fields', g, rp === 'BR' ? 'Data Dictionary' : 'aligned-ibrp-045 to 048', 'pass', subs.length + ' breakdown(s), all fields present.');
    var arith = [];
    var anyS = false;
    subs.forEach(function (st, i) {
      var ta = num(st.taxableAmount), tx2 = num(st.taxAmount), p = num(st.percent);
      if (!isFinite(ta) || !isFinite(tx2)) return;
      if (st.category === 'S') {
        anyS = true;
        if (!isFinite(p)) return;
        var exp = round2(ta * p / 100);
        if (Math.abs(exp - round2(tx2)) > 0.005) arith.push('Breakdown ' + (i + 1) + ' (S ' + p + '%): stated ' + fmt(tx2) + ', expected ' + fmt(exp));
      } else if (['Z', 'E', 'O', 'AE'].indexOf(st.category) >= 0) {
        anyS = true;
        if (Math.abs(tx2) > 0.0001) arith.push('Breakdown ' + (i + 1) + ' (' + st.category + '): tax amount must be 0.00, stated ' + fmt(tx2));
      }
    });
    var ar = rp === 'BR' ? 'BR-CO-17' : 'aligned-ibrp-s-09, -z-09, -e-09, -o-09, -ae-09-ae';
    if (!anyS) rep.add(V, 'VAT breakdown arithmetic', pfx === 'BT' ? 'BT-117' : 'IBT-117', ar, 'na', 'No breakdown with a recognised category.');
    else if (arith.length) rep.add(V, 'VAT breakdown arithmetic', pfx === 'BT' ? 'BT-117' : 'IBT-117', ar, 'fail', arith.join('; ') + '.');
    else rep.add(V, 'VAT breakdown arithmetic', pfx === 'BT' ? 'BT-117' : 'IBT-117', ar, 'pass', 'Tax amount = taxable amount x rate, rounded to two decimals.');
  }

  /* ---------- UAE PINT AE ---------- */

  var EMIRATES = ['AUH', 'DXB', 'SHJ', 'UAQ', 'FUJ', 'AJM', 'RAK'];
  var LEGAL_TYPES = ['TL', 'EID', 'PAS', 'CD'];

  function checkUAE(m) {
    var rep = new Report('UAE');
    var D = 'Document', S = 'Seller', B = 'Buyer', T = 'Totals', V = 'VAT breakdown', L = 'Invoice lines';
    var isCN = m.root === 'CreditNote';
    var tc = m.typeCode;
    var creditType = tc === '381' || tc === '81';
    var outOfScope = tc === '480' || tc === '81';
    var pe = m.profileExecutionId;
    var peOk = /^[01]{8}$/.test(pe);
    var isExport = peOk && pe.charAt(7) === '1';
    var deemed = peOk && pe.charAt(1) === '1';

    // Document
    if (!has(m.customizationId)) rep.add(D, 'Specification identifier', 'IBT-024', 'ibr-001', 'fail', 'Missing.');
    else if (m.customizationId.indexOf('urn:peppol:pint:billing-1@ae-1') === 0 || m.customizationId.indexOf('urn:peppol:pint:selfbilling-1@ae-1') === 0) rep.add(D, 'Specification identifier', 'IBT-024', 'aligned-ibrp-001-ae', 'pass', m.customizationId);
    else rep.add(D, 'Specification identifier', 'IBT-024', 'aligned-ibrp-001-ae', 'fail', '"' + clip(m.customizationId) + '" must start with urn:peppol:pint:billing-1@ae-1 (or selfbilling-1@ae-1).');
    if (m.profileId === 'urn:peppol:bis:billing' || m.profileId === 'urn:peppol:bis:selfbilling') rep.add(D, 'Business process type', 'IBT-023', 'aligned-ibrp-002-ae', 'pass', m.profileId);
    else rep.add(D, 'Business process type', 'IBT-023', 'aligned-ibrp-002-ae', 'fail', has(m.profileId) ? '"' + clip(m.profileId) + '" must be urn:peppol:bis:billing or urn:peppol:bis:selfbilling.' : 'Missing.');
    rep.req(D, 'Invoice number', 'IBT-001', 'ibr-002', m.id);
    rep.req(D, 'Unique identifier (UUID)', 'BTAE-07', 'ibr-193-ae', m.uuid);
    if (!has(m.issueDate)) rep.add(D, 'Issue date', 'IBT-002', 'ibr-003', 'fail', 'Missing.');
    else if (!isValidDate(m.issueDate)) rep.add(D, 'Issue date', 'IBT-002', 'ibr-073', 'fail', '"' + clip(m.issueDate) + '" is not a valid YYYY-MM-DD date.');
    else rep.add(D, 'Issue date', 'IBT-002', 'ibr-003, ibr-073', 'pass', m.issueDate);
    var allowedTc = isCN ? ['381', '81'] : ['380', '480'];
    if (!has(tc)) rep.add(D, 'Invoice type code', 'IBT-003', 'ibr-004', 'fail', 'Missing.');
    else if (allowedTc.indexOf(tc) < 0) rep.add(D, 'Invoice type code', 'IBT-003', 'ibr-cl-01', 'fail', '"' + clip(tc) + '" is not allowed for a ' + (isCN ? 'credit note (381, 81).' : 'invoice (380, 480).'));
    else rep.add(D, 'Invoice type code', 'IBT-003', 'ibr-cl-01', 'pass', tc + ({ '380': ' (tax invoice)', '480': ' (out of scope of VAT)', '381': ' (credit note)', '81': ' (credit note related to goods or services)' })[tc]);
    if (!/^[A-Z]{3}$/.test(m.currency)) rep.add(D, 'Invoice currency code', 'IBT-005', 'ibr-005, ibr-cl-04', 'fail', has(m.currency) ? '"' + clip(m.currency) + '" is not an ISO 4217 alpha-3 code.' : 'Missing.');
    else rep.add(D, 'Invoice currency code', 'IBT-005', 'ibr-005', 'pass', m.currency);
    if (has(m.currency) && m.currency !== 'AED') {
      var p175 = [];
      if (m.taxCurrency !== 'AED') p175.push('tax accounting currency (IBT-006) must be AED');
      if (!has(m.exchangeRate)) p175.push('currency exchange rate (BTAE-04) is missing');
      var aedTotal = m.taxTotals.some(function (x) { return x.currency === 'AED' && has(x.amount); });
      if (!aedTotal) p175.push('total VAT in AED (IBT-111) is missing');
      if (p175.length) rep.add(D, 'Foreign currency handling', 'IBT-006, BTAE-04, IBT-111', 'ibr-159-ae, ibr-175-ae', 'fail', p175.join('; ') + '.');
      else rep.add(D, 'Foreign currency handling', 'IBT-006, BTAE-04, IBT-111', 'ibr-159-ae, ibr-175-ae', 'pass', 'AED tax currency, exchange rate and AED VAT total present.');
    }
    if (!has(pe)) rep.add(D, 'Invoice transaction type code', 'BTAE-02', 'ibr-154-ae', 'fail', 'Missing (cbc:ProfileExecutionID). Eight 0/1 flags, e.g. 00000000.');
    else if (!peOk) rep.add(D, 'Invoice transaction type code', 'BTAE-02', 'ibr-154-ae', 'fail', '"' + clip(pe) + '" must be exactly 8 characters of 0 and 1.');
    else rep.add(D, 'Invoice transaction type code', 'BTAE-02', 'ibr-154-ae', 'pass', pe);
    var payable = num(m.totals.payable);
    if (creditType || deemed || !(payable > 0)) rep.add(D, 'Payment due date', 'IBT-009', 'ibr-127-ae', 'na', 'Not required for credit notes, deemed supplies or a zero amount due.');
    else if (!has(m.dueDate)) rep.add(D, 'Payment due date', 'IBT-009', 'ibr-127-ae', 'fail', 'Missing. Required when the amount due is greater than zero.');
    else if (!isValidDate(m.dueDate)) rep.add(D, 'Payment due date', 'IBT-009', 'ibr-073', 'fail', '"' + clip(m.dueDate) + '" is not a valid YYYY-MM-DD date.');
    else rep.add(D, 'Payment due date', 'IBT-009', 'ibr-127-ae', 'pass', m.dueDate);
    if (creditType || deemed) rep.add(D, 'Payment means type code', 'IBT-081', 'ibr-191-ae', 'na', 'Not required for credit notes or deemed supplies.');
    else if (m.paymentMeansCodes.length) rep.add(D, 'Payment means type code', 'IBT-081', 'ibr-191-ae', 'pass', m.paymentMeansCodes.join(', '));
    else rep.add(D, 'Payment means type code', 'IBT-081', 'ibr-191-ae', 'fail', 'Missing.');
    if (tc === '381' || tc === '81') {
      var cnp = [];
      if (!has(m.creditNoteReasonCode)) cnp.push('credit note reason code (BTAE-03)');
      if (!m.billingReferences.length) cnp.push('preceding invoice reference (IBG-03)');
      if (cnp.length) rep.add(D, 'Credit note reason and reference', 'BTAE-03, IBG-03', 'ibr-055-ae', 'fail', 'Missing: ' + cnp.join(', ') + '.');
      else rep.add(D, 'Credit note reason and reference', 'BTAE-03, IBG-03', 'ibr-055-ae', 'pass', 'Reason ' + m.creditNoteReasonCode + ', reference ' + clip(m.billingReferences[0]) + '.');
    }

    // Seller
    var sp = m.seller, sa = sp.address || {};
    rep.req(S, 'Seller name', 'IBT-027', 'ibr-006', sp.name);
    if (!has(sp.endpointId)) rep.add(S, 'Seller electronic address', 'IBT-034', 'ibr-081', 'fail', 'Missing. This is the seller TIN with scheme 0235.');
    else if (!has(sp.endpointScheme)) rep.add(S, 'Seller electronic address', 'IBT-034-1', 'ibr-062', 'fail', 'schemeID missing; use 0235 for UAE businesses.');
    else if (sp.endpointScheme !== '0235') rep.add(S, 'Seller electronic identifier', 'IBT-034-1', 'MoF Mandatory Fields v1.1, field 12', 'fail', 'schemeID "' + clip(sp.endpointScheme) + '"; UAE businesses use the fixed value 0235.');
    else if (!/^\d{10}$/.test(sp.endpointId)) rep.add(S, 'Seller electronic address', 'IBT-034', 'MoF Mandatory Fields v1.1, field 11', 'fail', '"' + clip(sp.endpointId) + '" should be the 10-digit TIN.');
    else rep.add(S, 'Seller electronic address', 'IBT-034', 'ibr-081, MoF field 11-12', 'pass', '0235:' + sp.endpointId);
    if (sp.endpointScheme === '0235' || !has(sp.endpointScheme)) {
      if (!has(sp.legalId)) rep.add(S, 'Seller legal registration identifier', 'IBT-030', 'ibr-150-ae', 'fail', 'Missing (e.g. trade licence number).');
      else if (LEGAL_TYPES.indexOf(sp.legalIdType) < 0) rep.add(S, 'Seller legal registration identifier type', 'BTAE-15', 'ibr-181-ae, ibr-173-ae', 'fail', has(sp.legalIdType) ? '"' + clip(sp.legalIdType) + '" is not TL, EID, PAS or CD.' : 'Missing (schemeAgencyID: TL, EID, PAS or CD).');
      else if (sp.legalIdType === 'TL' && !has(sp.legalIdAuthority)) rep.add(S, 'Trade licence issuing authority', 'BTAE-12', 'ibr-172-ae', 'fail', 'Required when the identifier type is TL (schemeAgencyName).');
      else rep.add(S, 'Seller legal registration', 'IBT-030, BTAE-15', 'ibr-150-ae, ibr-181-ae', 'pass', sp.legalIdType + ' ' + clip(sp.legalId));
    }
    var strn = vatOf(sp);
    if (outOfScope && !strn) rep.add(S, 'Seller TRN', 'IBT-031', 'ibr-134-ae', 'na', 'Not required for out-of-scope invoices (480) or type 81 credit notes.');
    else if (!strn) rep.add(S, 'Seller TRN', 'IBT-031', 'ibr-134-ae', 'fail', 'Missing (PartyTaxScheme/CompanyID with TaxScheme VAT).');
    else if (sa.country === 'AE' && !/^1\d{12}03$/.test(strn)) rep.add(S, 'Seller TRN', 'IBT-031', 'ibr-132-ae', 'fail', '"' + clip(strn) + '" must be 15 digits, starting with 1 and ending with 03.');
    else rep.add(S, 'Seller TRN', 'IBT-031', 'ibr-134-ae, ibr-132-ae', 'pass', strn);
    var saMiss = [];
    if (!sa.present) saMiss.push('postal address (IBG-05)');
    else {
      if (!has(sa.street)) saMiss.push('address line 1 (IBT-035)');
      if (!has(sa.city)) saMiss.push('city (IBT-037)');
      if (!has(sa.subdivision)) saMiss.push('country subdivision (IBT-039)');
      if (!has(sa.country)) saMiss.push('country code (IBT-040)');
    }
    if (saMiss.length) rep.add(S, 'Seller postal address', 'IBG-05', 'ibr-143-ae, ibr-009', 'fail', 'Missing: ' + saMiss.join(', ') + '.');
    else rep.add(S, 'Seller postal address', 'IBG-05', 'ibr-143-ae, ibr-009', 'pass', 'Address line, city, subdivision and country present.');
    if (sa.country === 'AE' && has(sa.subdivision)) {
      if (EMIRATES.indexOf(sa.subdivision) >= 0) rep.add(S, 'Seller emirate code', 'IBT-039', 'ibr-128-ae', 'pass', sa.subdivision);
      else rep.add(S, 'Seller emirate code', 'IBT-039', 'ibr-128-ae', 'fail', '"' + clip(sa.subdivision) + '" must be one of ' + EMIRATES.join(', ') + '.');
    }

    // Buyer
    var bp = m.buyer, ba = bp.address || {};
    rep.req(B, 'Buyer name', 'IBT-044', 'ibr-007', bp.name);
    if (!has(bp.endpointId)) rep.add(B, 'Buyer electronic address', 'IBT-049', 'ibr-080', 'fail', 'Missing.');
    else if (!has(bp.endpointScheme)) rep.add(B, 'Buyer electronic address', 'IBT-049-1', 'ibr-063', 'fail', 'schemeID missing.');
    else rep.add(B, 'Buyer electronic address', 'IBT-049', 'ibr-080, ibr-063', 'pass', bp.endpointScheme + ':' + bp.endpointId);
    var btrn = vatOf(bp);
    if (btrn && ba.country === 'AE') {
      if (/^1\d{12}03$/.test(btrn)) rep.add(B, 'Buyer TRN', 'IBT-048', 'ibr-132-ae', 'pass', btrn);
      else rep.add(B, 'Buyer TRN', 'IBT-048', 'ibr-132-ae', 'fail', '"' + clip(btrn) + '" must be 15 digits, starting with 1 and ending with 03.');
    }
    var predefined = /^9\d{9}$/.test(bp.endpointId);
    if (bp.endpointScheme === '0235' && !isExport && !/^1\d{9}$/.test(bp.endpointId)) {
      if (bp.partyIds.length || btrn) rep.add(B, 'Buyer identifier or TRN', 'IBT-046, IBT-048', 'ibr-135-ae', 'pass', 'Present.');
      else rep.add(B, 'Buyer identifier or TRN', 'IBT-046, IBT-048', 'ibr-135-ae', 'fail', 'Required because the buyer electronic address is not a 1XXXXXXXXX TIN.');
    }
    if (bp.endpointScheme === '0235' && !/^[19]\d{9}$/.test(bp.endpointId)) {
      if (!has(bp.legalId)) rep.add(B, 'Buyer legal registration identifier', 'IBT-047', 'ibr-149-ae', 'fail', 'Required when the buyer electronic address is not 1XXXXXXXXX or 9XXXXXXXXX.');
      else rep.add(B, 'Buyer legal registration identifier', 'IBT-047', 'ibr-149-ae', 'pass', clip(bp.legalId));
    }
    if (has(bp.legalId) && bp.endpointScheme === '0235' && !predefined) {
      if (LEGAL_TYPES.indexOf(bp.legalIdType) < 0) rep.add(B, 'Buyer legal registration identifier type', 'BTAE-16', 'ibr-180-ae, ibr-183-ae', 'fail', has(bp.legalIdType) ? '"' + clip(bp.legalIdType) + '" is not TL, EID, PAS or CD.' : 'Missing (schemeAgencyID).');
      else rep.add(B, 'Buyer legal registration identifier type', 'BTAE-16', 'ibr-180-ae, ibr-183-ae', 'pass', bp.legalIdType);
    }
    var baMiss = [];
    if (!ba.present) baMiss.push('postal address (IBG-08)');
    else {
      if (!has(ba.street)) baMiss.push('address line 1 (IBT-050)');
      if (!has(ba.city)) baMiss.push('city (IBT-052)');
      if (!has(ba.subdivision)) baMiss.push('country subdivision (IBT-054)');
      if (!has(ba.country)) baMiss.push('country code (IBT-055)');
    }
    if (baMiss.length) rep.add(B, 'Buyer postal address', 'IBG-08', 'ibr-144-ae, ibr-010, ibr-011', 'fail', 'Missing: ' + baMiss.join(', ') + '.');
    else rep.add(B, 'Buyer postal address', 'IBG-08', 'ibr-144-ae, ibr-010, ibr-011', 'pass', 'Address line, city, subdivision and country present.');
    if (ba.country === 'AE' && has(ba.subdivision)) {
      if (EMIRATES.indexOf(ba.subdivision) >= 0) rep.add(B, 'Buyer emirate code', 'IBT-054', 'ibr-128-ae', 'pass', ba.subdivision);
      else rep.add(B, 'Buyer emirate code', 'IBT-054', 'ibr-128-ae', 'fail', '"' + clip(ba.subdivision) + '" must be one of ' + EMIRATES.join(', ') + '.');
    }

    commonTotals(rep, m, T, V, 'IBT', 'ibr');
    var subs = subtotals(m);
    if (subs.length) {
      var bad = subs.filter(function (x) { return ['S', 'E', 'O', 'AE', 'Z', 'N'].indexOf(x.category) < 0; }).map(function (x) { return '"' + (x.category || 'blank') + '"'; });
      if (bad.length) rep.add(V, 'Tax category code', 'IBT-118', 'ibr-139-ae', 'fail', 'Not in the aligned tax category list (S, E, O, AE, Z, N): ' + bad.join(', ') + '.');
      else rep.add(V, 'Tax category code', 'IBT-118', 'ibr-139-ae', 'pass', subs.map(function (x) { return x.category; }).join(', '));
    }

    // Lines
    var ls = m.lines;
    if (!ls.length) rep.add(L, 'Invoice lines', 'IBG-25', 'ibr-016', 'fail', 'At least one line is required.');
    else rep.add(L, 'Invoice lines', 'IBG-25', 'ibr-016', 'pass', ls.length + ' line(s).');
    lineCheck(rep, L, 'Line identifier', 'IBT-126', 'ibr-021', ls, function (l) { return has(l.id) || 'identifier missing'; });
    lineCheck(rep, L, 'Quantity and unit of measure', 'IBT-129, IBT-130', 'ibr-022, ibr-023', ls, function (l) {
      if (!isFinite(num(l.quantity))) return 'quantity missing or not numeric';
      return has(l.unitCode) || 'unitCode missing';
    });
    lineCheck(rep, L, 'Line net amount', 'IBT-131', 'ibr-024', ls, function (l) { return isFinite(num(l.netAmount)) || 'net amount missing or not numeric'; });
    lineCheck(rep, L, 'Item name and description', 'IBT-153, IBT-154', 'ibr-025, ibr-125-ae', ls, function (l) {
      if (!has(l.itemName)) return 'item name missing';
      return has(l.itemDescription) || 'item description missing';
    });
    lineCheck(rep, L, 'Net price, gross price and base quantity', 'IBT-146, IBT-148, IBT-149', 'ibr-026, ibr-126-ae', ls, function (l) {
      var miss = [];
      if (!isFinite(num(l.netPrice))) miss.push('net price');
      if (!isFinite(num(l.grossPrice))) miss.push('gross price');
      if (!isFinite(num(l.baseQuantity))) miss.push('base quantity');
      return miss.length ? miss.join(', ') + ' missing' : true;
    });
    lineCheck(rep, L, 'Net price = gross price - discount', 'IBT-146', 'aligned-ibrp-004', ls, function (l) {
      var g = num(l.grossPrice), n = num(l.netPrice), d = has(l.priceDiscount) ? num(l.priceDiscount) : 0;
      if (!isFinite(g) || !isFinite(n) || !isFinite(d)) return null;
      return Math.abs((g - d) - n) < 0.0001 || ('net ' + n + ', gross ' + g + ' minus discount ' + d);
    });
    lineCheck(rep, L, 'Item tax category and rate', 'IBT-151, IBT-152', 'ibr-145-ae, aligned-ibrp-s-05', ls, function (l) {
      if (!has(l.taxCategory)) return 'tax category missing';
      if (['S', 'E', 'O', 'AE', 'Z', 'N'].indexOf(l.taxCategory) < 0) return 'tax category "' + l.taxCategory + '" not in aligned list';
      if (l.taxCategory === 'S' && !(num(l.taxPercent) > 0)) return 'standard-rated line needs a rate greater than zero';
      return true;
    });
    lineCheck(rep, L, 'Line amounts in AED', 'BTAE-10, BTAE-08', 'ibr-194-ae, ibr-104-ae', ls, function (l) {
      if (!isFinite(num(l.lineAmountAED))) return 'invoice line amount in AED (BTAE-10) missing';
      if (l.taxCategory !== 'E' && !isFinite(num(l.lineTaxAED))) return 'VAT line amount in AED (BTAE-08) missing';
      return true;
    });
    lineCheck(rep, L, 'Line VAT in AED arithmetic', 'BTAE-08', 'PINT AE line VAT', ls, function (l) {
      if (l.taxCategory !== 'S' || (has(m.currency) && m.currency !== 'AED')) return null;
      var n = num(l.netAmount), p = num(l.taxPercent), t = num(l.lineTaxAED);
      if (!isFinite(n) || !isFinite(p) || !isFinite(t)) return null;
      return Math.abs(round2(n * p / 100) - round2(t)) <= 0.0100001 || ('VAT line amount ' + fmt(t) + ', expected ' + fmt(n * p / 100));
    });
    return rep.finish();
  }


  /* ---------- Slovakia eFaktura (Peppol BIS Billing 3.0) ---------- */

  var BIS3_CUSTOMIZATION = 'urn:cen.eu:en16931:2017#compliant#urn:fdc:peppol.eu:2017:poacc:billing:3.0';
  var BIS3_PROFILE = 'urn:fdc:peppol.eu:2017:poacc:billing:01:1.0';
  var SK_RATES = [23, 19, 5];

  function skParty(rep, sec, p, who, ruleName, ruleEp) {
    var a = p.address || {};
    rep.req(sec, who + ' name', who === 'Seller' ? 'BT-27' : 'BT-44', ruleName, p.name);
    var digits = '';
    if (!has(p.endpointId)) rep.add(sec, who + ' electronic address', who === 'Seller' ? 'BT-34' : 'BT-49', ruleEp, 'fail', 'Missing. A Slovak business is addressed as 0245:<DIČ digits>.');
    else if (!has(p.endpointScheme)) rep.add(sec, who + ' electronic address', who === 'Seller' ? 'BT-34-1' : 'BT-49-1', 'BR-62 / BR-63', 'fail', 'schemeID missing; use 0245 for a Slovak business.');
    else if (a.country === 'SK' && p.endpointScheme !== '0245') rep.add(sec, who + ' electronic address', who === 'Seller' ? 'BT-34-1' : 'BT-49-1', 'Slovak eFaktura convention', 'fail', 'schemeID "' + clip(p.endpointScheme) + '"; a Slovak business uses 0245 with the 10-digit DIČ.');
    else if (p.endpointScheme === '0245' && !/^\d{10}$/.test(p.endpointId)) rep.add(sec, who + ' electronic address', who === 'Seller' ? 'BT-34' : 'BT-49', 'Slovak eFaktura convention', 'fail', '"' + clip(p.endpointId) + '" should be the 10-digit DIČ without the SK prefix.');
    else { if (p.endpointScheme === '0245') digits = p.endpointId; rep.add(sec, who + ' electronic address', who === 'Seller' ? 'BT-34' : 'BT-49', ruleEp, 'pass', p.endpointScheme + ':' + p.endpointId); }
    var vat = vatOf(p);
    if (has(vat)) {
      if (a.country === 'SK' && !/^SK\d{10}$/.test(vat)) rep.add(sec, who + ' VAT identifier', who === 'Seller' ? 'BT-31' : 'BT-48', 'BR-CO-09', 'fail', '"' + clip(vat) + '" should be SK followed by 10 digits (IČ DPH).');
      else if (digits && vat.replace(/^SK/, '') !== digits) rep.add(sec, who + ' VAT identifier', who === 'Seller' ? 'BT-31' : 'BT-48', 'Slovak eFaktura convention', 'warn', vat + ' differs from the DIČ in the electronic address (' + digits + '). Usually IČ DPH = SK + DIČ; check the master data.');
      else rep.add(sec, who + ' VAT identifier', who === 'Seller' ? 'BT-31' : 'BT-48', 'BR-CO-09', 'pass', vat);
    } else if (who === 'Seller') rep.add(sec, 'Seller VAT identifier', 'BT-31', 'BR-S-02', 'warn', 'No VAT identifier. Required for standard-rated (S) supplies; a non-VAT payer uses category O.');
    if (a.country === 'SK') {
      if (!has(p.legalId)) rep.add(sec, who + ' IČO (legal registration ID)', who === 'Seller' ? 'BT-30' : 'BT-47', 'Slovak eFaktura convention', 'warn', 'No IČO in PartyLegalEntity/CompanyID. Postmen match the sender by DIČ and IČO; add it when the company has one.');
      else if (!/^\d{8}$/.test(p.legalId)) rep.add(sec, who + ' IČO (legal registration ID)', who === 'Seller' ? 'BT-30' : 'BT-47', 'Slovak eFaktura convention', 'warn', '"' + clip(p.legalId) + '" is not an 8-digit IČO.');
      else rep.add(sec, who + ' IČO (legal registration ID)', who === 'Seller' ? 'BT-30' : 'BT-47', 'Slovak eFaktura convention', 'pass', p.legalId);
    }
    if (!a.present || !has(a.country)) rep.add(sec, who + ' country code', who === 'Seller' ? 'BT-40' : 'BT-55', who === 'Seller' ? 'BR-09' : 'BR-11', 'fail', 'Missing.');
    else rep.add(sec, who + ' country code', who === 'Seller' ? 'BT-40' : 'BT-55', who === 'Seller' ? 'BR-09' : 'BR-11', 'pass', a.country + (has(a.city) ? ', ' + clip(a.city) : ''));
  }

  function checkSK(m) {
    var rep = new Report('SK');
    var D = 'Document', S = 'Seller', B = 'Buyer', T = 'Totals', V = 'VAT breakdown', L = 'Invoice lines';
    var isCN = m.root === 'CreditNote';
    var tc = m.typeCode;
    if (m.customizationId === BIS3_CUSTOMIZATION) rep.add(D, 'Specification identifier', 'BT-24', 'BR-01, PEPPOL-EN16931-R004', 'pass', m.customizationId);
    else rep.add(D, 'Specification identifier', 'BT-24', 'BR-01, PEPPOL-EN16931-R004', 'fail', has(m.customizationId) ? '"' + clip(m.customizationId) + '" must be exactly ' + BIS3_CUSTOMIZATION + '.' : 'Missing.');
    if (m.profileId === BIS3_PROFILE) rep.add(D, 'Business process type', 'BT-23', 'PEPPOL-EN16931-R001, R007', 'pass', m.profileId);
    else rep.add(D, 'Business process type', 'BT-23', 'PEPPOL-EN16931-R001, R007', 'fail', has(m.profileId) ? '"' + clip(m.profileId) + '" must be ' + BIS3_PROFILE + '.' : 'Missing.');
    rep.req(D, 'Invoice number', 'BT-1', 'BR-02', m.id);
    if (!has(m.issueDate)) rep.add(D, 'Issue date', 'BT-2', 'BR-03', 'fail', 'Missing.');
    else if (!isValidDate(m.issueDate)) rep.add(D, 'Issue date', 'BT-2', 'BR-03', 'fail', '"' + clip(m.issueDate) + '" is not a valid YYYY-MM-DD date.');
    else rep.add(D, 'Issue date', 'BT-2', 'BR-03', 'pass', m.issueDate);
    var okTc = isCN ? ['381'] : ['380', '383', '384', '386', '388', '389', '751'];
    if (!has(tc)) rep.add(D, 'Invoice type code', 'BT-3', 'BR-04', 'fail', 'Missing.');
    else if (okTc.indexOf(tc) < 0) rep.add(D, 'Invoice type code', 'BT-3', 'PEPPOL-EN16931-P0100/P0101', 'warn', '"' + clip(tc) + '" is unusual for Slovak practice (380 invoice, 381 credit note, 383 debit note, 384 corrected invoice, 388 tax document for a received payment).');
    else rep.add(D, 'Invoice type code', 'BT-3', 'BR-04', 'pass', tc);
    if (!/^[A-Z]{3}$/.test(m.currency)) rep.add(D, 'Invoice currency code', 'BT-5', 'BR-05', 'fail', has(m.currency) ? '"' + clip(m.currency) + '" is not an ISO 4217 code.' : 'Missing.');
    else if (m.currency !== 'EUR' && m.taxCurrency !== 'EUR') rep.add(D, 'Invoice currency code', 'BT-5, BT-6', 'Slovak VAT in EUR', 'warn', m.currency + ' invoice without VAT accounting currency EUR (BT-6) and the VAT total in EUR.');
    else rep.add(D, 'Invoice currency code', 'BT-5', 'BR-05', 'pass', m.currency);
    if (has(m.buyerReference) || has(m.orderReference)) rep.add(D, 'Buyer reference or order reference', 'BT-10 / BT-13', 'PEPPOL-EN16931-R003', 'pass', clip(m.buyerReference || m.orderReference));
    else rep.add(D, 'Buyer reference or order reference', 'BT-10 / BT-13', 'PEPPOL-EN16931-R003', 'fail', 'Missing. The Peppol network rejects an invoice with neither BuyerReference nor OrderReference.');
    var payable = num(m.totals.payable);
    if (!(payable > 0)) rep.add(D, 'Due date or payment terms', 'BT-9 / BT-20', 'BR-CO-25', 'na', 'Not required when the amount due is not positive.');
    else if (has(m.dueDate) || has(m.paymentTerms)) rep.add(D, 'Due date or payment terms', 'BT-9 / BT-20', 'BR-CO-25', 'pass', has(m.dueDate) ? m.dueDate : clip(m.paymentTerms));
    else rep.add(D, 'Due date or payment terms', 'BT-9 / BT-20', 'BR-CO-25', 'fail', 'Missing. A positive amount due needs a due date or payment terms.');
    if (isCN || tc === '381' || tc === '384') {
      if (m.billingReferences.length) rep.add(D, 'Preceding invoice reference', 'BT-25', 'Slovak practice (§ 71 Act 222/2004)', 'pass', clip(m.billingReferences[0]));
      else rep.add(D, 'Preceding invoice reference', 'BT-25', 'Slovak practice (§ 71 Act 222/2004)', 'warn', 'A correction document should name the invoice it corrects.');
    }
    skParty(rep, S, m.seller, 'Seller', 'BR-06', 'PEPPOL-EN16931-R020');
    skParty(rep, B, m.buyer, 'Buyer', 'BR-07', 'PEPPOL-EN16931-R010');
    commonTotals(rep, m, T, V, 'BT', 'BR');
    var ls = m.lines;
    if (!ls.length) rep.add(L, 'Invoice lines', 'BG-25', 'BR-16', 'fail', 'At least one invoice line is required.');
    lineCheck(rep, L, 'Line net amount', 'BT-131', 'BR-24', ls, function (l) { return isFinite(num(l.netAmount)) || 'net amount missing'; });
    lineCheck(rep, L, 'Item name', 'BT-153', 'BR-25', ls, function (l) { return has(l.itemName) || 'item name missing'; });
    lineCheck(rep, L, 'Item net price', 'BT-146', 'BR-26, BR-27', ls, function (l) { var p = num(l.netPrice); return !isFinite(p) ? 'net price missing' : (p < 0 ? 'net price must not be negative' : true); });
    lineCheck(rep, L, 'Item VAT category and rate', 'BT-151, BT-152', 'BR-CO-04, BR-S-05', ls, function (l) {
      if (!has(l.taxCategory)) return 'VAT category missing';
      if (['S', 'Z', 'E', 'AE', 'K', 'G', 'O', 'L', 'M'].indexOf(l.taxCategory) < 0) return 'VAT category "' + l.taxCategory + '" is not in UNCL5305';
      if (l.taxCategory === 'S' && !(num(l.taxPercent) > 0)) return 'standard-rated line needs a rate greater than zero';
      return true;
    });
    lineCheck(rep, L, 'Slovak VAT rate', 'BT-152', 'Act 222/2004 as amended (23 %, 19 %, 5 % from 2025)', ls, function (l) {
      if (l.taxCategory !== 'S') return null;
      return SK_RATES.indexOf(num(l.taxPercent)) >= 0 || ('rate ' + l.taxPercent + ' % is not a current Slovak rate (23, 19 or 5)');
    });
    lineCheck(rep, L, 'Line amount = quantity x price', 'BT-131', 'PEPPOL-EN16931-R120', ls, function (l) {
      var q = num(l.quantity), p = num(l.netPrice), n = num(l.netAmount), bq = has(l.baseQuantity) ? num(l.baseQuantity) : 1;
      if (!isFinite(q) || !isFinite(p) || !isFinite(n) || !(bq > 0)) return null;
      if (l.allowances && l.allowances.length) return null;
      return Math.abs(round2(q * p / bq) - round2(n)) <= 0.0100001 || ('stated ' + fmt(n) + ', quantity x price = ' + fmt(q * p / bq));
    });
    return rep.finish();
  }

  /* ---------- entry point ---------- */

  function detect(m) {
    if (m.jurisdiction === 'KSA' || m.jurisdiction === 'UAE' || m.jurisdiction === 'SK') return m.jurisdiction;
    if (/@ae-1/.test(m.customizationId)) return 'UAE';
    if (/^0[12]/.test(m.typeName) || m.profileId === 'reporting:1.0' || m.taxCurrency === 'SAR' || has(m.icv) || has(m.pih)) return 'KSA';
    var sc = (m.seller.address || {}).country;
    if (sc === 'SA') return 'KSA';
    if (sc === 'AE' || m.seller.endpointScheme === '0235') return 'UAE';
    if (sc === 'SK' || m.seller.endpointScheme === '0245') return 'SK';
    return '';
  }

  var MAX_BYTES = 2 * 1024 * 1024;

  function analyze(text, opts) {
    opts = opts || {};
    var input = typeof text === 'string' ? text.replace(/^\uFEFF/, '') : '';
    if (!input.trim()) return { error: 'empty', message: 'Paste an invoice or choose a file first.' };
    if (input.length > MAX_BYTES) return { error: 'too_large', message: 'The input is larger than 2 MB. Check one invoice at a time.' };
    var t = input.trim();
    var model;
    if (t.charAt(0) === '{' || t.charAt(0) === '[') {
      var j;
      try { j = JSON.parse(t); } catch (e) { return { error: 'json_parse', message: 'The JSON could not be parsed: ' + String(e && e.message || e).slice(0, 160) }; }
      if (!j || typeof j !== 'object' || Array.isArray(j)) return { error: 'json_shape', message: 'Expected one JSON object describing a single invoice. See the JSON format note.' };
      model = modelFromJson(j);
      if (!has(model.id) && !model.lines.length && !model.seller.present) return { error: 'json_shape', message: 'The JSON object does not contain recognised invoice fields (id, seller, lines and so on). See the JSON format note.' };
    } else if (t.charAt(0) === '<') {
      if (/<!DOCTYPE/i.test(t) || /<!ENTITY/i.test(t)) return { error: 'xml_doctype', message: 'DOCTYPE and ENTITY declarations are not accepted. Remove them and try again.' };
      var doc = opts.parseXml ? opts.parseXml(t) : null;
      if (!doc || doc.error) return { error: 'xml_parse', message: 'The XML is not well-formed' + (doc && doc.error ? ': ' + String(doc.error).slice(0, 200) : '.') };
      var rn = doc.documentElement ? (doc.documentElement.localName || doc.documentElement.nodeName.replace(/^.*:/, '')) : '';
      if (rn !== 'Invoice' && rn !== 'CreditNote') return { error: 'xml_root', message: 'The root element is <' + rn + '>. Expected a UBL 2.1 Invoice or CreditNote.' };
      model = modelFromXml(doc);
    } else {
      return { error: 'format', message: 'Unrecognised input. Paste UBL 2.1 XML (starting with <) or JSON (starting with {).' };
    }
    var j2 = opts.jurisdiction && opts.jurisdiction !== 'auto' ? opts.jurisdiction : detect(model);
    if (j2 !== 'KSA' && j2 !== 'UAE' && j2 !== 'SK') return { error: 'jurisdiction', message: 'Could not tell whether this is a ZATCA (KSA), PINT AE (UAE) or Slovak eFaktura (SK) document. Select the framework and run the check again.' };
    var res = j2 === 'KSA' ? checkKSA(model, opts) : (j2 === 'SK' ? checkSK(model, opts) : checkUAE(model, opts));
    if (model.format === 'ubl-xml') {
      var ns = model.rootNamespace;
      var want = 'urn:oasis:names:specification:ubl:schema:xsd:' + model.root + '-2';
      res.rows.unshift({
        section: 'Document', field: 'UBL root element and namespace', term: '-', rule: 'UBL 2.1',
        status: ns === want ? 'pass' : 'fail',
        detail: ns === want ? model.root + ' (' + want + ')' : 'Namespace "' + (ns || 'none') + '" should be ' + want + '.'
      });
      if (ns !== want) { res.counts.fail++; res.verdict = 'fail'; } else res.counts.pass++;
    }
    res.input = model.format;
    res.documentId = model.id;
    res.typeCode = model.typeCode;
    return res;
  }

  var api = { analyze: analyze, modelFromXml: modelFromXml, modelFromJson: modelFromJson, b64decode: b64decode, parseTlv: parseTlv, version: VERSION };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.EInvoiceCheck = api;
})(typeof window !== 'undefined' ? window : this);
