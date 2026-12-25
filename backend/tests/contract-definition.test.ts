import { describe, it } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { getDocument, OPS } from 'pdfjs-dist/legacy/build/pdf.mjs';
import {
  compileDefinition, definitionElements, issueValues, parseDefinition, proofValues, signerDetails,
  type AgreementValues, type ContractDefinition,
} from '../src/sponsorContracts/contractDefinition';
import { renderDefinitionPdf, signatureInkTransform } from '../src/sponsorContracts/contractPdf';
import { legacyDefinition } from '../src/sponsorContracts/legacyDefinition';
import { parseContractTemplate, templateDefinition, templateYaml } from '../src/sponsorContracts/templates';
import { extractPdfAgreementBlocks } from '../src/documents/pdfAgreementBlocks';

const fixture = (name: string) => readFileSync(new URL('../../docs/contract-definitions/' + name + '.yaml', import.meta.url), 'utf8');
const define = (yamlText: string): ContractDefinition => {
  const parsed = parseDefinition(yamlText);
  assert.equal(typeof parsed, 'object', String(parsed));
  return parsed as ContractDefinition;
};

const STUDENT = define(fixture('product-shipping-student-v4'));
const ROBIN = define(fixture('honorarvertrag-vertretungsdozent'));
const FREELANCER = define(fixture('freelancer-agreement'));

const textOf = async (bytes: Uint8Array) => JSON.stringify(await extractPdfAgreementBlocks(bytes));

describe('contract definition (YAML)', () => {
  it('parses the three reference definitions and compiles every section', () => {
    assert.equal(ROBIN.layout, 'columns');
    assert.deepEqual(ROBIN.languages, ['de', 'en']);
    assert.equal(ROBIN.prevailing, 'de');
    assert.equal(STUDENT.layout, 'single');
    assert.equal(FREELANCER.layout, 'single');
    const robin = compileDefinition(ROBIN);
    // 11 paired sections, the intro row, plus the signature row.
    assert.equal(robin.blocks.filter((block) => block.type === 'row').length, 11 + 1 + 1);
    assert.ok(robin.blocks.every((block) => block.type === 'row'));
  });

  it('rejects only what is not YAML or not a mapping; shape is never validated', () => {
    assert.equal(typeof parseDefinition('title: [unclosed'), 'string');
    assert.equal(typeof parseDefinition('- just\n- a list'), 'string');
    assert.equal(typeof parseDefinition(''), 'string');
    assert.equal(typeof parseDefinition('title: Bare'), 'object');
    assert.equal(typeof parseDefinition('sections: nonsense\nelements: 3\nparties: []'), 'object');
    assert.equal(typeof parseContractTemplate('t', { yaml: 'title: Bare' }, 'tester'), 'object');
    assert.equal(typeof parseContractTemplate('t', { text: 'old format', tuitionByOption: {} }, 'tester'), 'string');
  });

  it('declares elements explicitly: type, who fills it, items with their data', () => {
    const elements = definitionElements(STUDENT);
    const byId = Object.fromEntries(elements.map((element) => [element.id, element]));
    assert.equal(byId.deadline.filledBy, 'sender');
    assert.equal(byId.deadline.type, 'date');
    assert.equal(byId.address.filledBy, 'signer');
    assert.equal(byId.option.type, 'dropdown');
    assert.deepEqual(byId.option.items?.map((item) => [item.value, item.data?.tuition]), [
      ['Option 1', 'US$1,599'], ['Option 2', 'US$799'], ['Option 3', 'US$100'],
    ]);
    const robin = Object.fromEntries(definitionElements(ROBIN).map((element) => [element.id, element]));
    // Inputs declared inside the parties: address and tax number are the signer's.
    assert.equal(robin['signer.address'].filledBy, 'signer');
    assert.equal(robin['signer.tax_id'].filledBy, 'signer');
  });

  it('works with no options, no tuition and no fixed field set', () => {
    const bare = define('title: Bare\nparties:\n  countersigner: {name: A B, email: a@example.test}\nsections:\n  - body: Hello.');
    assert.deepEqual(issueValues({ name: 'Jo', email: 'jo@example.test' }, bare), { name: 'Jo', email: 'jo@example.test' });
  });

  it('checks no value at issue time: what is given is taken, what is missing stays blank', () => {
    const input = { name: 'Jamie Example', email: 'Jamie@Example.test', deadline: '2027-01-05' };
    assert.deepEqual(issueValues(input, STUDENT), {
      name: 'Jamie Example', email: 'jamie@example.test', address: '', deadline: '2027-01-05', company: '', option: '',
    });
    assert.equal(issueValues({ ...input, option: 'Option 2' }, STUDENT)['option.tuition'], 'US$799', 'item data follows the choice');
    assert.equal(issueValues({ ...input, option: 'Option 9' }, STUDENT).option, 'Option 9');
    assert.equal(issueValues({ ...input, deadline: 'after the kickoff' }, STUDENT).deadline, 'after the kickoff');
    assert.equal(issueValues({ ...input, email: 'alexey@datatalks.club' }, STUDENT).email, 'alexey@datatalks.club');
    assert.deepEqual(issueValues({}, STUDENT), { name: '', email: '', address: '', deadline: '', company: '', option: '' });
  });

  it('checks no value of the signer either; a sender-filled element keeps the sender value', () => {
    const prefilled = issueValues({ name: 'Jamie Example', email: 'jamie@example.test', deadline: '2027-01-05' }, STUDENT);
    const submitted = { name: 'Jamie Example', address: '', company: 'none', option: 'Option 1', deadline: '2030-01-01' };
    const details = signerDetails(submitted, STUDENT, 'jamie@example.test', prefilled);
    assert.equal(details.deadline, '2027-01-05', 'a submitted deadline never wins');
    assert.equal(details['option.tuition'], 'US$1,599', 'tuition follows the chosen item');
    assert.equal(details.address, '');
    assert.equal(signerDetails(undefined, STUDENT, 'jamie@example.test', prefilled).email, 'jamie@example.test');
  });

  it('takes any element id, and places a signature element where it is referenced', async () => {
    const def = define([
      'title: T', 'elements:', '  - {id: tax-number, type: text, filled_by: sender}',
      '  - {id: mein_kürzel, type: signature, filled_by: signer}', '  - {id: approval, type: signature, filled_by: sender}',
      'sections:', '  - body: |-', '      Tax: {{tax-number}}', '      Initials: {{mein_kürzel}}', '      Approved: {{approval}}',
    ].join('\n'));
    const segments = compileDefinition(def).blocks.flatMap((block: any) => block.segments || []);
    assert.deepEqual(segments.filter((segment: any) => !('text' in segment)), [{ element: 'tax-number' }, { signature: 'signer' }, { signature: 'countersigner' }]);
    const text = await textOf(await renderDefinitionPdf(def, issueValues({ 'tax-number': '12/345' }, def), {
      signer: { name: 'Jo Signer' }, countersigner: { name: 'Al Sender' },
    }));
    assert.match(text, /12\/345/);
    assert.match(text, /\/s\/ Jo Signer/);
    assert.match(text, /\/s\/ Al Sender/);
  });

  it('lets the signer complete a free-text tax number', () => {
    const prefilled = issueValues({ name: 'Robin Weiss', email: 'mail@robin-weiss.de' }, ROBIN);
    assert.deepEqual(prefilled, { name: 'Robin Weiss', email: 'mail@robin-weiss.de', 'signer.address': '', 'signer.tax_id': '' });
    const given = { name: 'Robin Weiss', 'signer.address': 'Musterweg 1, Berlin', 'signer.tax_id': '12/345/67890' };
    assert.equal(signerDetails(given, ROBIN, 'mail@robin-weiss.de', prefilled)['signer.tax_id'], '12/345/67890');
  });

  it('renders parties from their structure with language-specific labels', async () => {
    const blocks = compileDefinition(ROBIN).blocks;
    const parties = blocks[1] as any;
    const flat = (cell: any[]) => cell.map((block) => (block.segments || []).map((segment: any) => segment.text ?? '').join('')).join('\n');
    assert.match(flat(parties.cells[0]), /Auftraggeber: Alexey Grigorev, Einzelunternehmen/);
    assert.match(flat(parties.cells[0]), /Anschrift: Schonensche Str\. 13, 10439 Berlin, Deutschland/);
    assert.match(flat(parties.cells[0]), /USt-IdNr\.: DE343190995/);
    assert.match(flat(parties.cells[1]), /Client: Alexey Grigorev, sole proprietorship/);
    assert.match(flat(parties.cells[1]), /Address: Schonensche Str\. 13, 10439 Berlin, Germany/);
    assert.match(flat(parties.cells[1]), /VAT ID: DE343190995/);
    // The signer's own party carries element references, not text.
    assert.ok(parties.cells[0].some((block: any) => block.segments?.some((segment: any) => segment.element === 'signer.tax_id')));
  });

  it('renders sub-blocks and dropdown references (the freelancer reference case)', async () => {
    const values = { ...proofValues(FREELANCER), payment_days: '30 days', 'signer.address.street': 'Weg 1', 'signer.address.zip': '1010', 'signer.address.city': 'Wien', 'signer.address.country': 'Austria', name: 'Vee Example' };
    const text = await textOf(await renderDefinitionPdf(FREELANCER, values));
    assert.match(text, /within 30 days of receipt/);
    assert.match(text, /Programme A/);
    assert.match(text, /Review submitted homework/);
    assert.match(text, /Weg 1, 1010 Wien, Austria/);
  });

  it('converts a pre-YAML student template and renders it like the YAML conversion', async () => {
    const legacy = legacyDefinition('T', [
      'Agreement', '', 'Student Details', '', 'Full legal name: [field:name]', 'Address: [field:address]', 'Option: [dropdown:option]',
      'Tuition: [field:tuition]', 'Deadline: [field:deadline]', '', '1. Scope', '', 'Text.', '', 'Signature: [signature:student]', 'Date: [date:instructor]',
    ].join('\n'), [{ option: 'Option 1', tuition: 'US$100' }], { name: 'Esign Tester', email: 'staff@example.test' });
    const elements = Object.fromEntries(definitionElements(legacy).map((element) => [element.id, element]));
    assert.equal(elements.deadline.filledBy, 'sender');
    assert.equal(elements.address.filledBy, 'signer');
    assert.deepEqual(elements.option.items, [{ value: 'Option 1', data: { tuition: 'US$100' } }]);
    const values: AgreementValues = { name: 'Jamie', email: 'j@example.test', address: 'Street 1', deadline: '2027-01-05', option: 'Option 1', 'option.tuition': 'US$100' };
    const text = await textOf(await renderDefinitionPdf(legacy, values, { signer: { name: 'Jamie', date: '2026-12-19' }, countersigner: { name: 'Esign Tester', date: '2026-12-20' } }));
    assert.match(text, /Tuition: US\$100/);
    assert.match(text, /\/s\/ Jamie/);
    assert.match(text, /2026-12-20/);
    const template = { id: 'old', title: 'T', text: 'Old\n\nName: [field:name]', tuitionByOption: {}, countersigner: { name: 'A', email: 'a@example.test' }, createdAt: '', createdBy: '' };
    assert.match(templateYaml(template), /\{\{name\}\}/);
    assert.equal(templateDefinition(template).sections.length, 1);
  });

  it('renders values, signatures and dates from the signing roles', async () => {
    const values = { ...proofValues(STUDENT), name: 'Jamie Example', address: '1 Sample Street', option: 'Option 2', 'option.tuition': 'US$799', company: 'none' };
    const unsigned = await textOf(await renderDefinitionPdf(STUDENT, values));
    assert.match(unsigned, /Jamie Example/);
    assert.match(unsigned, /Option 2/);
    assert.doesNotMatch(unsigned, /\{\{/);
    const signed = await textOf(await renderDefinitionPdf(STUDENT, values, {
      signer: { name: 'Jamie Example', date: '2026-12-19' }, countersigner: { name: 'Alexey Grigorev', date: '2026-12-20' },
    }));
    assert.match(signed, /\/s\/ Jamie Example/);
    assert.match(signed, /2026-12-19/);
    assert.match(signed, /2026-12-20/);
    const inked = await renderDefinitionPdf(STUDENT, values, {
      signer: { ink: [[[18, 60], [42, 4], [85, 68], [120, 25]]], date: '2026-12-19' },
    });
    assert.ok(inked.length > 1000);
  });

  it('renders an unknown reference literally so a typo stays visible', async () => {
    const def = define('title: T\nsections:\n  - body: "Choice: {{plan}}"');
    assert.match(await textOf(await renderDefinitionPdf(def, { name: 'N', email: 'n@example.test' })), /\{\{plan\}\}/);
  });

  it('scales drawn ink to the signature box by its own bounding box', () => {
    const flourish: [number, number][][] = [
      [[60, 170], [150, 30], [240, 150], [330, 60], [430, 140], [540, 90]],
      [[70, 185], [300, 178], [520, 188]],
    ];
    const transform = signatureInkTransform(flourish);
    assert.ok(Math.abs(transform.height - 42) < 0.01, 'height ' + transform.height);
    assert.ok(transform.width >= 120 && transform.width <= 222, 'width ' + transform.width);
    const small = signatureInkTransform([[[200, 90], [260, 40], [300, 95]]]);
    assert.ok(Math.abs(small.height - 42) < 0.01, 'height ' + small.height);
  });

  it('keeps each generated signature block together on one page', async () => {
    const filler = Array.from({ length: 34 }, () => 'Filler clause text.').join('\n');
    const def = define([
      'title: T', 'parties:', '  countersigner: {name: Alexey Grigorev, email: alexey@datatalks.club}',
      '  signer: {name: {element: name}}', 'sections:', '  - body: |-', ...filler.split('\n').map((line) => '      ' + line),
      'signatures: [countersigner, signer]',
    ].join('\n'));
    const bytes = await renderDefinitionPdf(def, { name: 'Jamie Example', email: 'j@example.test' }, {
      signer: { name: 'Jamie Example', date: '2026-12-19' }, countersigner: { name: 'Alexey Grigorev', date: '2026-12-20' },
    });
    const pdf = await getDocument({ data: new Uint8Array(bytes), useSystemFonts: true }).promise;
    const pages: string[] = [];
    for (let index = 1; index <= pdf.numPages; index += 1) {
      const content = await (await pdf.getPage(index)).getTextContent();
      pages.push(content.items.map((item: any) => item.str).join('').replace(/\s/g, ''));
    }
    await pdf.destroy();
    const pageOf = (needle: string) => pages.findIndex((page) => page.includes(needle.replace(/\s/g, ''))) + 1;
    assert.equal(pageOf('Name: Alexey Grigorev'), pageOf('Date: 2026-12-20'));
    assert.equal(pageOf('Name: Jamie Example'), pageOf('Date: 2026-12-19'));
  });

  it('renders the bilingual definition as two aligned columns with one value entry per field', async () => {
    const values = { name: 'Robin Weiss', email: 'mail@robin-weiss.de', 'signer.address': 'Musterweg 1, Berlin', 'signer.tax_id': '12/345/67890' };
    const bytes = await renderDefinitionPdf(ROBIN, values);
    const pdf = await getDocument({ data: new Uint8Array(bytes), useSystemFonts: true }).promise;
    const items = (await (await pdf.getPage(1)).getTextContent()).items as any[];
    const lastPage = (await (await pdf.getPage(pdf.numPages)).getTextContent()).items as any[];
    await pdf.destroy();
    const find = (word: string) => items.find((item) => item.str === word);
    const de = find('Vertragsparteien');
    const en = find('Parties');
    assert.ok(de && en);
    assert.ok(en.transform[4] > de.transform[4] + 200, 'English column sits right of German');
    assert.ok(Math.abs(en.transform[5] - de.transform[5]) < 0.5, 'headings share a baseline');
    assert.ok(Math.abs(find('Selbständigkeit').transform[5] - find('Self-employed').transform[5]) < 0.5, 'paired headings of a later row share a baseline');
    assert.ok(find('Der') && find('The') && items.some((item) => item.str === '1.' || item.str.startsWith('1.')), 'paragraphs are paired in the same rows');
    assert.equal(items.filter((item) => item.str === 'Musterweg').length, 2, 'the address shows in both columns');
    assert.equal(items.filter((item) => item.str === '12/345/67890').length, 2, 'the tax number shows in both columns');
    const text = (items.map((item) => item.str).join(' ') + lastPage.map((item) => item.str).join(' ')).replace(/\s+/g, ' ');
    assert.match(text, /75 EUR pro Zeitstunde/);
    assert.match(text, /EUR 75 per clock hour/);
    assert.match(text, /56,25 EUR/);
    assert.match(text, /56\.25/);
  });

  it('draws a blank line for every element nobody has filled yet', async () => {
    const rules = async (def: ContractDefinition, values: AgreementValues) => {
      const pdf = await getDocument({ data: new Uint8Array(await renderDefinitionPdf(def, values)), useSystemFonts: true }).promise;
      let strokes = 0;
      for (let index = 1; index <= pdf.numPages; index += 1) {
        const { fnArray } = await (await pdf.getPage(index)).getOperatorList();
        strokes += fnArray.filter((fn: number) => fn === OPS.constructPath).length;
      }
      await pdf.destroy();
      return strokes;
    };
    const blank = { name: 'Robin', email: 'r@example.test' };
    const filled = { ...blank, 'signer.address': 'Musterweg 1', 'signer.tax_id': '12/345' };
    // Address and tax number, once per language column.
    assert.equal(await rules(ROBIN, blank) - await rules(ROBIN, filled), 4);
  });

  it('never splits a paired row across pages', async () => {
    const filler = Array.from({ length: 12 }, (_, index) => 'Clause ' + index + ' of the paired agreement text that wraps over a few lines in its column.').join(' ');
    const sections = Array.from({ length: 6 }, (_, index) => `  - heading: {de: R${index}, en: E${index}}\n    body: {de: "${filler}", en: "${filler}"}`);
    const def = define('title: T\nlanguages: [de, en]\nlayout: columns\nsections:\n' + sections.join('\n'));
    const bytes = await renderDefinitionPdf(def, { name: 'N', email: 'n@example.test' });
    const pdf = await getDocument({ data: new Uint8Array(bytes), useSystemFonts: true }).promise;
    assert.ok(pdf.numPages >= 2);
    const pages: string[] = [];
    for (let index = 1; index <= pdf.numPages; index += 1) {
      pages.push((await (await pdf.getPage(index)).getTextContent()).items.map((item: any) => item.str).join(' '));
    }
    await pdf.destroy();
    for (let index = 0; index < 6; index += 1) {
      const german = pages.findIndex((page) => page.includes('R' + index + ' '));
      assert.equal(german, pages.findIndex((page) => page.includes('E' + index + ' ')), 'row ' + index + ' stays on one page');
    }
  });
});
