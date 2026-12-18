import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { BlankConversionError, extractInvoiceText, MIN_BLANK_PDF_BYTES, normalizePdfText, normalizeSubject, pdfText, pdfTextSource } from '../src/invoices/extract';
import { extractFinancePdf, extractFinanceText, regexFinanceFacts } from '../src/invoices/financeExtraction';
import type { LlmExtraction } from '../src/invoices/llm';
import { missingEvidence, validateFields } from '../src/invoices/model';
import { sheetValues, validateHeaders } from '../src/invoices/providers';
import { restoredRecord } from '../src/export/portableValidate';
import type { Invoice } from '../src/invoices/model';
// Real OCR takes seconds where the Lambda runs and over a minute on a slow self-hosted runner.
// This file checks what the OCR reads, so it gives the worker room.
process.env.PDF_OCR_TIMEOUT_MS = '180000';
export const headers=['Date sent','Date paid','Provider','What','Price, $','Price, EUR','Statement','Count','Comment','Entry Type','Type','Period','Category'];
const emptyReaderFacts:LlmExtraction={docType:'invoice',direction:'expense',counterparty:null,invoiceNumber:null,date:null,currency:null,net:null,vat:null,gross:null,vatRate:null,reverseCharge:false,paymentChannel:null,description:null,confidence:'low',uncertainFields:[]};
const emptyReader=async()=>({fields:{...emptyReaderFacts,uncertainFields:[]},model:'synthetic-reader',latencyMs:1,usage:{inputTokens:0,outputTokens:0}});
function pdf(text:string) {
  const stream='BT /F1 10 Tf 30 750 Td '+text.split('\n').map((line,i)=>(i?'0 -15 Td ':'')+`(${line.replace(/[()\\]/g,'\\$&')}) Tj`).join('\n')+' ET';
  const objects=['<< /Type /Catalog /Pages 2 0 R >>','<< /Type /Pages /Kids [3 0 R] /Count 1 >>','<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>','<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',`<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`];
  let out='%PDF-1.4\n';const offsets=[0];for(const [i,obj] of objects.entries()){offsets.push(Buffer.byteLength(out));out+=`${i+1} 0 obj\n${obj}\nendobj\n`;}
  const xref=Buffer.byteLength(out);out+='xref\n0 6\n0000000000 65535 f \n'+offsets.slice(1).map(x=>`${String(x).padStart(10,'0')} 00000 n \n`).join('')+`trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(out);
}
const aws='Amazon Web Services\nVAT Invoice Number: EUINDE00-1234567\nAccount ID: 000000000001\nVAT Invoice Date: October 1, 2026\nTOTAL AMOUNT USD 120.50\nbilling period September 1 - September 30, 2026';
test('issuer in a legal footer supplies provider without guessing refund amounts',()=>{
  const parsed=extractInvoiceText('Your plans were canceled.\nUnused amounts are being refunded.\n© 2026 Example Cloud LLC');
  assert.equal(parsed.fields.counterparty,'Example Cloud LLC');
  assert.equal(parsed.fields.amount,undefined);
  assert.equal(parsed.fields.paymentEvidence,undefined);
});
test('German invoice date and legal issuer before a footer address are extracted',()=>{
  const parsed=extractInvoiceText('Rechnung\nRechnungsdatum: 13.10.2026\nExample Handel GmbH & Co. KG - Musterstraße 2 - 12345 Berlin\nSitz: Berlin - Registergericht Berlin');
  assert.equal(parsed.fields.counterparty,'Example Handel GmbH & Co. KG');
  assert.equal(parsed.fields.transactionDate,'2026-10-13');
  assert.equal(extractInvoiceText('Rechnungsdatum: 31.02.2026').fields.transactionDate,undefined);
});
test('Contabo outline PDF uses local OCR for proforma number, date, gross total and customer VAT', async () => {
  const bytes = readFileSync(new URL('./fixtures/contabo/outline-invoice.pdf', import.meta.url));
  const load = new Function('return import("pdfjs-dist/legacy/build/pdf.mjs")') as () => Promise<typeof import('pdfjs-dist')>;
  const task = (await load()).getDocument({ data: new Uint8Array(bytes), verbosity: 0 });
  try {
    const page = await (await task.promise).getPage(1);
    const content = await page.getTextContent();
    assert.equal(content.items.map(item => 'str' in item ? item.str : '').join('').trim(), 'VAT-ID: DE123456789');
  } finally { await task.destroy(); }
  const parsed = extractInvoiceText(await pdfText(bytes));
  assert.equal(parsed.extraction.method, 'deterministic-contabo');
  assert.equal(parsed.fields.counterparty, 'Contabo');
  assert.equal(parsed.fields.amount, '70.44');
  assert.equal(parsed.fields.currency, 'EUR');
  assert.equal(parsed.fields.transactionDate, '2026-10-21');
  assert.equal(parsed.fields.invoiceNumber, '900001000P261021');
  assert.equal(parsed.fields.vatId, 'DE123456789');
  assert.ok(parsed.extraction.evidence.some(item => item.includes('customer VAT-ID')));
  assert.equal(parsed.fields.amountEur, undefined);
  assert.equal(parsed.fields.paymentEvidence, undefined);
});
test('Contabo gross total wins over net, tax and line amounts; partial anchors stay unfilled', () => {
  const text = 'VAT-ID: DE123456789\nContabo GmbH\nProforma-Rechnung: 900001000P261021\nDatum: 21.10.2026\nZwischensumme 70,44 €\nGesamt netto 59,19 €\n19.0% Umsatzsteuer 11,25 €\nGesamt brutto 70,44 €\nUSt-IdNr: DE267602842';
  const parsed = extractInvoiceText(text);
  assert.equal(parsed.fields.amount, '70.44');
  assert.equal(parsed.fields.vatId, 'DE123456789');
  assert.equal(extractInvoiceText(text.replace('Gesamt brutto 70,44 €', '')).fields.amount, undefined);
  assert.equal(extractInvoiceText(text.replace('Gesamt brutto 70,44 €', 'Gesamt brutto 7044 €')).fields.amount, undefined);
  assert.equal(extractInvoiceText(text.replace('Gesamt brutto 70,44 €', 'Gesamt brutto 1700,44 EUR')).fields.amount, '1700.44');
  assert.equal(extractInvoiceText(text.replace('21.10.2026', '31.02.2026')).fields.transactionDate, undefined);
});
test('body prose and a customer VAT footer do not become company names',()=>{
  const parsed=extractInvoiceText('Thank you for choosing our service\nVAT/GST Number DE000000000\nContact support for help');
  assert.equal(parsed.fields.counterparty,undefined);
  assert.equal(extractInvoiceText('Statement\nBill to\nCustomer Example LLC\nExample Street 1').fields.counterparty,undefined);
});
test('Stripe issuer skips page counters and recipient company-name fields',()=>{
  const parsed=extractInvoiceText('Page 1 of 2\nInvoice\nInvoice number EXAMPLE-0001\nDate of issue October 3, 2026\nDate due October 3, 2026\nVAT/GST Number DE000000000\nCompany name Synthetic Customer\nExample Cloud, Inc. @example\n100 Example Street\nBill to\nCustomer Example LLC\n$5.00 USD due October 3, 2026');
  assert.equal(parsed.fields.counterparty,'Example Cloud, Inc.');
  assert.equal(parsed.fields.transactionDate,'2026-10-03');
});
test('real sanitized PDF text extraction and AWS evidence leave actual EUR absent',async()=>{const parsed=extractInvoiceText(await pdfText(pdf(aws)));assert.equal(parsed.extraction.method,'deterministic-aws');assert.equal(parsed.fields.amount,'120.50');assert.equal(parsed.fields.transactionDate,'2026-10-01');assert.equal(parsed.fields.accountContext,'000000000001');assert.equal(parsed.fields.amountEur,undefined);assert.ok(missingEvidence(parsed.fields).includes('paymentEvidence'));});
test('Stripe receipt never treats EUR tax-display as bank payment',()=>{const p=extractInvoiceText('Receipt\nInvoice number ABCDEF00 \u0000 0001\nDate paid October 1, 2026\nExample Software\n$25.00 paid on October 1, 2026\nBill to\nSynthetic account\nVAT (€4.31)');assert.equal(p.extraction.method,'deterministic-stripe');assert.equal(p.fields.counterparty,'Example Software');assert.equal(p.fields.amountEur,undefined);assert.equal(p.fields.paidDate,'2026-10-01');});
test('issuer lines that are VAT/GST identifiers are skipped for the vendor and the email subject supplies the description',()=>{
  const p=extractInvoiceText('Receipt\nInvoice number ABCDEF10 \u0000 0002\nDate of issue October 14, 2026\nVAT/GST Number DE343190995\nOpenAI\n$25.00 paid on October 14, 2026\nBill to\nSynthetic account\nVAT (€4.31)',{subject:'Fwd: Your ChatGPT Plus subscription receipt',sender:'forwarder@example.net'});
  assert.equal(p.extraction.method,'deterministic-stripe');
  assert.equal(p.fields.counterparty,'OpenAI');
  assert.equal(p.fields.description,'ChatGPT Plus subscription');
  assert.equal(p.fields.invoiceNumber,'ABCDEF10-0002');
  assert.equal(p.fields.transactionDate,'2026-10-14');
  assert.equal(p.fields.amountEur,undefined);
  assert.ok(p.extraction.evidence.some(item=>item.includes('email subject')));
  assert.ok(!p.extraction.issues.some(issue=>issue.includes('email, not the document')));
});
test('generic European invoice: bare invoice number, D Month YYYY date, comma-decimal EUR total',()=>{
  const p=extractInvoiceText('Hetzner Online GmbH\nInvoice 20261-00457\nInvoice date 1 August 2026\nDedicated server CX42\nNet amount: 38.40 €\nTotal: 45,70 €');
  assert.equal(p.extraction.method,'deterministic-text');
  assert.equal(p.fields.counterparty,'Hetzner Online GmbH');
  assert.equal(p.fields.invoiceNumber,'20261-00457');
  assert.equal(p.fields.transactionDate,'2026-08-01');
  assert.equal(p.fields.amount,'45.70');
  assert.equal(p.fields.currency,'EUR');
  assert.equal(p.fields.description,'Dedicated server');
});
test('opaque document with a recognizable forwarded subject still names the provider',()=>{
  const p=extractInvoiceText('Scanned document image\npage 1 of 2',{subject:'Fwd: Amazon Web Services Invoice Available [Account: 1234]',sender:'operator@example.net'});
  assert.equal(p.extraction.method,'email-hints');
  assert.equal(p.fields.counterparty,'Amazon Web Services');
  assert.equal(p.fields.description,'Cloud services');
  assert.ok(p.extraction.issues.some(issue=>issue.includes('email, not the document')));
  assert.ok(missingEvidence(p.fields).includes('amount'));
});
test('labeled ISO date and statement payment evidence stay operator-owned',()=>{
  const p=extractInvoiceText('Synthetic Studio\nDate: 2026-09-02\nTotal due: $18.00\nPaid on 2026-09-03');
  assert.equal(p.fields.transactionDate,'2026-09-02');
  assert.equal(p.fields.paidDate,'2026-09-03');
  assert.equal(p.fields.amount,'18.00');
  assert.equal(p.fields.currency,'USD');
  assert.equal(p.fields.paymentEvidence,undefined);
});
test('subject normalization strips forwards, account brackets and availability suffixes',()=>{
  assert.equal(normalizeSubject('Fwd: FWD: Amazon Web Services Invoice Available [Account: 1234]'),'Amazon Web Services');
  assert.equal(normalizeSubject('Re: Your Receipt from Oct 2, 2026'),'Your Receipt from Oct 2, 2026');
  assert.equal(normalizeSubject(undefined),'');
});
test('unsupported or scanned PDF stays manual; malformed bytes rejected',async()=>{assert.equal(extractInvoiceText('').extraction.method,'manual');await assert.rejects(pdfText(Buffer.from('not pdf')));assert.equal(extractInvoiceText('Totally unrelated prose without anchors').fields.amount,undefined);});
test('review validation supports clearing values but disallows invented currency/date',()=>{assert.deepEqual(validateFields({amount:null,amountEur:null,quantity:null}),[]);assert.deepEqual(validateFields({transactionDate:'2026-02-30',currency:'ABC'}),['transactionDate','currency']);});
test('dynamic 13-column mapping EUR leaves USD blank and negative numbers',()=>{const invoice={id:'a'.repeat(64),fields:{transactionDate:'2026-10-01',paidDate:'2026-10-02',counterparty:'Example',description:'Service',currency:'EUR',amount:'10.25',amountEur:'10.25',paymentEvidence:'Operator actual payment'},source:{artifactId:'source-doc'}} as Invoice;const cells=sheetValues(invoice,headers);assert.equal(cells[4],'');assert.equal(cells[5],'-10.25');assert.equal(cells[9],'expense');assert.ok(cells[6].includes(invoice.id));assert.throws(()=>validateHeaders(['Provider']));});
test('restore clears in-flight lease and requires explicit reconciliation, retaining verified outcomes',()=>{const record={id:'restore',leaseOwner:'stale',leaseUntil:999999,status:'confirmed',destinations:{sheets:{state:'verified'}}};const restored=restoredRecord('invoice_records',record);assert.equal(restored.leaseOwner,undefined);assert.equal(restored.restoredNeedsReconciliation,true);assert.deepEqual(restored.destinations,record.destinations);});

test('EUR invoice and actual payment retain independent values with equivalent decimal formats',()=>{
  const fields={transactionDate:'2026-10-01',paidDate:'2026-10-02',counterparty:'Synthetic issuer',description:'Service',currency:'EUR',amount:'10.00',amountEur:'10',paymentEvidence:'Operator actual bank payment',invoiceNumber:'SYNTHETIC-1',accountContext:'Synthetic account',archiveRequired:true};
  assert.deepEqual(missingEvidence(fields),[]);
  assert.deepEqual(missingEvidence({...fields,amount:'1000000000.01',amountEur:'1000000000.01'}),[]);
  assert.deepEqual(missingEvidence({...fields,amountEur:'11',paymentEvidence:'Operator actual bank value includes separately reviewed fee'}),[]);
  assert.ok(missingEvidence({...fields,amountEur:'11',paymentEvidence:''}).includes('paymentEvidence'));
});

// Gold cases: synthetic twins of real documents (tests/fixtures/extraction-gold).
const gold=(id:string)=>JSON.parse(readFileSync(new URL(`./fixtures/extraction-gold/${id}.json`,import.meta.url),'utf8'));
test('credit note: refunded amount (not the adjusted total), full number, document description, contra-expense, card',async()=>{
  const g=gold('credit-note-refund-adjusted-total');
  const check=(parsed:ReturnType<typeof extractInvoiceText>)=>{
    assert.equal(parsed.extraction.documentType,g.expected.docType);
    assert.equal(parsed.extraction.direction,g.expected.direction);
    assert.equal(parsed.extraction.paymentChannel,g.expected.paymentChannel);
    assert.equal(parsed.extraction.needsReview,undefined);
    assert.equal(parsed.fields.subtype,'Refund');
    assert.equal(parsed.fields.amount,g.expected.amount);
    assert.equal(parsed.fields.currency,g.expected.currency);
    assert.equal(parsed.fields.invoiceNumber,g.expected.invoiceNumber);
    assert.equal(parsed.fields.counterparty,g.expected.counterparty);
    assert.equal(parsed.fields.transactionDate,g.expected.date);
    assert.match(parsed.fields.description||'',/^Credit note: Unused time/);
    for(const trap of g.traps) assert.notEqual((parsed.fields as Record<string,unknown>)[trap.field] ?? (parsed.extraction as Record<string,unknown>)[trap.field],trap.value,trap.why);
  };
  // The text layer as pdfjs returns it, hyphens as U+0000.
  check(extractInvoiceText(g.text,{subject:g.emailSubject}));
  // A real PDF of the same layout through pdfText.
  check(extractInvoiceText(await pdfText(pdf(normalizePdfText(g.text))),{subject:g.emailSubject}));
});
test('credit note with conflicting refunded amounts leaves the amount empty and asks for review',()=>{
  const parsed=extractInvoiceText('Credit note\nCredit note number EX-0001-CN-01\nDate issued October 30, 2026\nExample Supplier GmbH\n$120.00 refunded on October 30, 2026\nCredited total $100.00\nAdjusted invoice total $20.00\n',{subject:'refund'});
  assert.equal(parsed.extraction.documentType,'credit_note');
  assert.equal(parsed.fields.amount,undefined);
  assert.equal(parsed.extraction.needsReview,true);
  assert.deepEqual(parsed.extraction.candidates?.sort(),['100.00','120.00']);
  assert.match(parsed.extraction.issues.join(' '),/conflicting refunded amounts \(120\.00, 100\.00\)/);
  assert.notEqual(parsed.fields.description,'refund');
});
test('prose about a credit note on a replacement invoice is not a credit note; hyphenated numbers stay whole',()=>{
  const parsed=extractInvoiceText('Invoice\nInvoice number 202605/31\nDate 01.06.2026\nThis invoice replaces invoice 202604/24, which was cancelled by the corresponding credit note.\nTotal 1,550.00 EUR\n');
  assert.equal(parsed.extraction.documentType,'invoice');
  assert.equal(parsed.fields.subtype,undefined);
  assert.equal(extractInvoiceText('Receipt\nReceipt number ABCD \u0000 1234 \u0000 0001\nTotal $5.00').fields.invoiceNumber,'ABCD-1234-0001');
  assert.equal(extractInvoiceText('Invoice\nInvoice number F-0003-2026\nTotal 10.00 EUR').fields.invoiceNumber,'F-0003-2026');
});
test('customer credit note issued by DataTalks.Club keeps income direction without supplier Refund subtype',()=>{
  const text='DataTalks.Club\nMusterstraße 1\n10115 Berlin\nExample Agency\nCredit note No. 202604/24-CN\nCredit note date 24.04.2026\nVAT (%)\n1 0 -1.550,00 €\nTotal taxable -1.550,00 € -1.550,00 €\nCreated with Finom.co';
  const parsed=extractInvoiceText(text);
  assert.equal(parsed.extraction.documentType,'credit_note');
  assert.equal(parsed.extraction.direction,'income');
  assert.equal(parsed.fields.subtype,undefined);
  assert.equal(parsed.fields.counterparty,'Example Agency');
  assert.equal(parsed.fields.invoiceNumber,'202604/24-CN');
  assert.equal(parsed.fields.amount,'1550.00');
  assert.equal(parsed.fields.currency,'EUR');
});

test('dot leaders do not hide invoice dates or labeled totals from Finance extraction',async()=>{
  const text='X Subscription\nInvoice number CF5469A422\nInvoice date ..... Oct 16, 2026\nTotal in EUR ....... € 2100.00';
  const parsed=extractInvoiceText(text);
  assert.equal(parsed.fields.amount,'2100.00');assert.equal(parsed.fields.currency,'EUR');assert.equal(parsed.fields.transactionDate,'2026-10-16');
  const facts=regexFinanceFacts(text);
  assert.equal(facts.gross,'2100.00');assert.equal(facts.currency,'EUR');assert.equal(facts.date,'2026-10-16');
  const finance=await extractFinanceText(text,{llm:emptyReader});
  assert.equal(finance.fields.amount,'2100.00');assert.equal(finance.fields.currency,'EUR');assert.equal(finance.fields.transactionDate,'2026-10-16');
});

test('PDF text-reader exceptions remain visible in Finance extraction issues',async()=>{
  const result=await extractFinancePdf(pdf('Synthetic invoice\nInvoice number SYNTHETIC-1'),{
    textReader:async()=>{throw new Error('synthetic-pdfjs-reader-error');},
    llm:emptyReader,
  });
  assert.ok(result.extraction.issues.includes('PDF text extraction failed: synthetic-pdfjs-reader-error'));
  assert.equal(result.extraction.needsReview,true);
});

test('date paid fills the invoice date only when no issue date is present',async()=>{
  const text='Example Service GmbH\nReceipt number EX-2026-10\nDate paid ..... Oct 16, 2026\nTotal EUR 12.00';
  const parsed=extractInvoiceText(text);
  assert.equal(parsed.fields.paidDate,'2026-10-16');assert.equal(parsed.fields.transactionDate,'2026-10-16');
  assert.ok(parsed.extraction.evidence.includes('date paid used as the invoice date fallback'));
  assert.equal(extractInvoiceText(text.replace('Date paid ..... Oct 16, 2026','Invoice date: Oct 15, 2026\nDate paid: Oct 16, 2026')).fields.transactionDate,'2026-10-15');
  assert.equal((await extractFinanceText(text,{llm:emptyReader})).fields.transactionDate,'2026-10-16');
});

test('German Gesamtsumme and Rechnungsbetrag labels identify the gross total',async()=>{
  const total=extractInvoiceText('Example Handel GmbH\nRechnungsdatum: 16.10.2026\nGesamtsumme: 70,44 €');
  assert.equal(total.fields.amount,'70.44');assert.equal(total.fields.currency,'EUR');
  const invoice=extractInvoiceText('Example Handel GmbH\nRechnungsbetrag EUR 2.100,00');
  assert.equal(invoice.fields.amount,'2100.00');assert.equal(invoice.fields.currency,'EUR');
  const finance=await extractFinanceText('Example Handel GmbH\nRechnungsbetrag EUR 2.100,00',{llm:emptyReader});
  assert.equal(finance.fields.amount,'2100.00');assert.equal(finance.fields.currency,'EUR');
});

test('one distinct currency amount can be an unlabeled total; Mailchimp receipt keeps its amount and paid date',async()=>{
  const generic=extractInvoiceText('Example Service GmbH\nSubscription EUR 726.59');
  assert.equal(generic.fields.amount,'726.59');assert.equal(generic.fields.currency,'EUR');
  const ambiguous=extractInvoiceText('Example Service GmbH\nSubscription EUR 726.59\nVAT EUR 4.31');
  assert.equal(ambiguous.fields.amount,undefined);
  const mailchimp='Mailchimp Receipt\nReceipt MC19758543\nThe Rocket Science Group, LLC\nPremium plan €726.59\nDate Paid: October 16, 2026\nTax was not applied to this purchase. The reverse charge mechanism applies';
  const parsed=await extractFinanceText(mailchimp,{llm:async()=>{throw new Error('template should skip reader');}});
  assert.equal(parsed.fields.amount,'726.59');assert.equal(parsed.fields.currency,'EUR');assert.equal(parsed.fields.transactionDate,'2026-10-16');
});

test('redacted empty-PDF fixture is flagged as a blank conversion, including when padded above 1 KB',async()=>{
  const blank=readFileSync(new URL('./fixtures/invoices/blank-conversion.pdf',import.meta.url));
  assert.ok(blank.length<MIN_BLANK_PDF_BYTES);
  await assert.rejects(extractFinancePdf(blank),BlankConversionError);
  const padded=Buffer.concat([blank,Buffer.alloc(MIN_BLANK_PDF_BYTES+1-blank.length,32)]);
  await assert.rejects(pdfText(padded),BlankConversionError);
});

test('trailing sentence punctuation on totals and single currency amounts does not drop the amount',()=>{
  const period=extractInvoiceText('Example Service GmbH\nInvoice date: 2026-10-16\nTotal: $119.00.');
  assert.equal(period.fields.amount,'119.00');
  assert.equal(period.fields.currency,'USD');
  const comma=extractInvoiceText('Example Service GmbH\nInvoice date: 2026-10-16\nTotal: $1,234.56, paid');
  assert.equal(comma.fields.amount,'1234.56');
  assert.equal(comma.fields.currency,'USD');
  const single=extractInvoiceText('Example Service GmbH\nSubscription €726.59.');
  assert.equal(single.fields.amount,'726.59');
  assert.equal(single.fields.currency,'EUR');
});

test('small renderable PDF under 1 KB preserves its real extraction error instead of BlankConversionError',async()=>{
  const stream='0 0 m 10 10 l S';
  const objects=[
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 3 0 R 3 0 R 3 0 R] /Count 4 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Contents 4 0 R >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
  ];
  let out='%PDF-1.4\n';const offsets=[0];
  for(const [i,obj] of objects.entries()){offsets.push(Buffer.byteLength(out));out+=`${i+1} 0 obj\n${obj}\nendobj\n`;}
  const xref=Buffer.byteLength(out);
  out+='xref\n0 5\n0000000000 65535 f \n'+offsets.slice(1).map(x=>`${String(x).padStart(10,'0')} 00000 n \n`).join('')+`trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  const smallRenderable=Buffer.from(out);
  assert.ok(smallRenderable.length<MIN_BLANK_PDF_BYTES);
  await assert.rejects(pdfText(smallRenderable),/pdf-ocr-page-limit/);
  const finance=await extractFinancePdf(smallRenderable,{llm:emptyReader});
  assert.ok(finance.extraction.issues.includes('PDF text extraction failed: pdf-ocr-page-limit'));
});

// A photographed or scanned invoice has no text layer; OCR of creased paper
// misreads digits and names. The words below stand for such a reading: the
// date's dots are lost and the product name is garbled.
const garbledScan='Exarnple Tradlng Eloklronlc\nNewer Struts-e 849 50737 Koh\nRechnungsnr.7001                 Datum 181122026\nPas. Anzahl Artlkel Motto\n1 1 Exarnple X82000 ATE Drlve 549.006\n2 1 Versand 6.19 6\nSummo Nam 555.19 C';
const scanFacts:LlmExtraction={...emptyReaderFacts,counterparty:'Example Trading Electronic OHG',invoiceNumber:'7001',date:'2026-12-16',currency:'EUR',net:'555.19',gross:'555.19',description:'Portable SSD 4TB - 1x',confidence:'high'};
test('a scan recognized by OCR is given to the reader as the PDF itself, and its values stand',async()=>{
  const bytes=pdf('Synthetic scan');
  const seen:Array<{text:string;pdf?:Buffer;forcePdf?:boolean}>=[];
  const result=await extractFinancePdf(bytes,{
    hints:{subject:'Example'},
    textReader:async()=>({text:garbledScan,ocr:true}),
    llm:async(input)=>{seen.push(input);return {fields:{...scanFacts,uncertainFields:[]},model:'synthetic-reader',latencyMs:1,usage:{inputTokens:0,outputTokens:0}};},
  });
  assert.equal(seen.length,1);
  assert.equal(seen[0].forcePdf,true,'the reader must look at the page, not at the OCR text');
  assert.equal(seen[0].pdf,bytes);
  // The OCR text alone would date this invoice 18 Nov: the printed date is 16 Dec.
  assert.equal(result.fields.transactionDate,'2026-12-16');
  assert.equal(result.fields.counterparty,'Example Trading Electronic OHG');
  // The OCR text never prints "Portable SSD": it cannot veto what the page shows.
  assert.equal(result.fields.description,'Portable SSD 4TB - 1x');
  assert.ok(!result.extraction.issues.includes('uncertain:description'));
});

test('a printed text layer still goes to the reader as text',async()=>{
  const bytes=pdf('Synthetic text');
  const seen:Array<{forcePdf?:boolean}>=[];
  await extractFinancePdf(bytes,{textReader:async()=>({text:garbledScan,ocr:false}),llm:async(input)=>{seen.push(input);return emptyReader();}});
  assert.equal(seen[0].forcePdf,false);
});

test('reading a PDF reports whether OCR supplied the text, and the same bytes are recognized once',async()=>{
  const printed=await pdfTextSource(pdf('Synthetic invoice\nInvoice number SYNTHETIC-7\nInvoice date 2026-10-01\nTotal EUR 10.00\n'+'Line item '.repeat(12)));
  assert.equal(printed.ocr,false);
  const outline=readFileSync(new URL('./fixtures/contabo/outline-invoice.pdf', import.meta.url));
  const first=await pdfTextSource(outline);
  assert.equal(first.ocr,true);
  assert.equal(await pdfText(outline),first.text);
  // The intake reads one attachment as a possible statement and then as an
  // invoice: the second reading must not run OCR again.
  assert.equal(await pdfTextSource(Buffer.from(outline)),first);
});

