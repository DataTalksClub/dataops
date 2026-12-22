import { describe, it } from 'node:test';
import assert from 'node:assert';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import {
  lineSegments, markdownBlocks, markdownChoices, markdownDetails, markdownPrefill, markdownUsedFields, renderMarkdownPdf,
  signatureInkTransform, type AgreementValues,
} from '../src/sponsorContracts/markdownTemplate';
import { parseContractTemplate } from '../src/sponsorContracts/templates';
import { extractPdfAgreementBlocks } from '../src/documents/pdfAgreementBlocks';


const TEXT = [
  'Student Enrollment, Equity and Advisory Agreement',
  '',
  'Student Details',
  '',
  'Full legal name: [field:name]',
  'Full address: [field:address]',
  'Email: [field:email]',
  'Course project: [field:project]',
  'Selected Option: [dropdown:option]',
  'Upfront tuition: [field:tuition]',
  'Payment deadline: [field:deadline:fixed]',
  'Existing company: [field:company]',
  '',
  '1. Parties and Scope',
  '',
  '1.1. The Student enrolls in the Course.',
  '',
  '4.1. Definition: a company counts when it meets both conditions:',
  '',
  '1. Timing: the Student forms it during the Course.',
  '2. Connection to the Course: it builds on Course work.',
  '',
  '5.1. The Student keeps:',
  '',
  '- all pre-existing IP;',
  '- anything built before the Course.',
  '',
  '12. Signatures',
  '',
  'Student',
  '',
  'Full legal name: [field:name]',
  'Selected Option: [dropdown:option]',
  'Date: [date:student]',
  'Signature: [signature:student]',
  '',
  'Instructor',
  '',
  'Name: Alexey Grigorev',
  'Date: [date:instructor]',
  'Signature: [signature:instructor]',
].join('\n');

const TEMPLATE = {
  countersigner: { name: 'Alexey Grigorev', email: 'alexey@datatalks.club' },
  tuitionByOption: { '1': 'US$1,599', '2': 'US$799', '3': 'US$100' },
  text: TEXT,
};

const USED = markdownUsedFields(TEXT);

const VALUES: AgreementValues = {
  name: 'Jamie Example', address: '1 Sample Street, Berlin', email: 'jamie@example.test',
  project: 'Sample project', option: 'Option 2', tuition: 'US$799', deadline: '2027-01-05', company: 'none',
};

describe('markdown template markers', () => {
  it('splits a line into text and marker segments in order', () => {
    assert.deepEqual(lineSegments('Full legal name: [field:name]'), [
      { text: 'Full legal name: ' }, { field: 'name' },
    ]);
    assert.deepEqual(lineSegments('Date: [date:student]'), [{ text: 'Date: ' }, { date: 'student' }]);
    assert.deepEqual(lineSegments('Plain line'), [{ text: 'Plain line' }]);
  });

  it('keeps unknown or malformed marker-shaped tokens as literal text', () => {
    assert.deepEqual(lineSegments('Broken: [field:name'), [{ text: 'Broken: [field:name' }]);
    assert.deepEqual(lineSegments('Choice: [dropdown:plan]'), [{ text: 'Choice: [dropdown:plan]' }]);
    assert.deepEqual(lineSegments('Sign: [signature:other]'), [{ text: 'Sign: [signature:other]' }]);
    assert.deepEqual(lineSegments('Odd: [field:no-dash]'), [{ text: 'Odd: [field:no-dash]' }]);
    assert.deepEqual(lineSegments('Name: [field:name], aka [dropdown:plan]'), [
      { text: 'Name: ' }, { field: 'name' }, { text: ', aka [dropdown:plan]' },
    ]);
  });

  it('treats any [field:key] as a field the template declares', () => {
    assert.deepEqual(lineSegments('Tax: [field:taxNumber]'), [{ text: 'Tax: ' }, { field: 'taxNumber' }]);
    assert.deepEqual(lineSegments('Due: [field:deadline:fixed]'), [{ text: 'Due: ' }, { field: 'deadline', fixed: true }]);
    assert.deepEqual(lineSegments('**Bold:** x'), [{ text: 'Bold:', bold: true }, { text: ' x' }]);
  });

  it('parses blocks: title, headings, paragraphs, ordered and bullet lists', () => {
    const blocks = markdownBlocks(TEXT);
    assert.deepEqual(blocks[0], { type: 'h3', text: 'Student Enrollment, Equity and Advisory Agreement', gap: false });
    assert.deepEqual(blocks[1], { type: 'h4', text: 'Student Details', gap: true });
    const details = blocks[2];
    assert.ok('segments' in details && details.segments.some((segment) => 'field' in segment && segment.field === 'name'));
    const ordered = blocks.find((block) => block.type === 'ol');
    assert.deepEqual(ordered, { type: 'ol', items: ['Timing: the Student forms it during the Course.', 'Connection to the Course: it builds on Course work.'], gap: true });
    const bullets = blocks.find((block) => block.type === 'ul');
    assert.deepEqual(bullets, { type: 'ul', items: ['all pre-existing IP;', 'anything built before the Course.'], gap: true });
    assert.ok(blocks.some((block) => block.type === 'h4' && block.text === '1. Parties and Scope'));
    assert.ok(blocks.some((block) => block.type === 'p' && !('segments' in block) && block.text.startsWith('1.1.')));
  });

  it('accepts templates through parseContractTemplate with any marker set', () => {
    const body = (text: string) => ({
      title: 'T', text, countersigner: TEMPLATE.countersigner, tuitionByOption: TEMPLATE.tuitionByOption,
    });
    assert.equal(typeof parseContractTemplate('proto', body(TEXT), 'tester'), 'object');
    // No marker is mandatory: the tuition line, or every field line, may go.
    assert.equal(typeof parseContractTemplate('proto', body(TEXT.replace('Upfront tuition: [field:tuition]\n', '')), 'tester'), 'object');
    const bare = TEXT.split('\n').filter((line) => !/\[field:(address|email|project|tuition|deadline|company)\]/.test(line)).join('\n');
    assert.equal(typeof parseContractTemplate('proto', body(bare), 'tester'), 'object');
    assert.equal(typeof parseContractTemplate('proto', body('Student Details\n\nNo markers here.'), 'tester'), 'object');
    // Unknown marker kinds and retired-format text are plain text, not errors.
    assert.equal(typeof parseContractTemplate('proto', body(TEXT + '\n\nChoice: [dropdown:plan]'), 'tester'), 'object');
    assert.equal(typeof parseContractTemplate('proto', body(TEXT + '\n\nName: {{name}}'), 'tester'), 'object');
  });

  it('derives choices and validates prefill (address may be empty)', () => {
    assert.deepEqual(markdownChoices(TEMPLATE.tuitionByOption), [
      { option: 'Option 1', tuition: 'US$1,599' }, { option: 'Option 2', tuition: 'US$799' }, { option: 'Option 3', tuition: 'US$100' },
    ]);
    const prefill = markdownPrefill({
      name: 'Jamie Example', email: 'Jamie@Example.test', project: 'Sample project', option: '2', deadline: '2027-01-05', company: 'none',
    }, TEMPLATE);
    assert.deepEqual(prefill, { ...VALUES, address: '' });
    assert.equal(markdownPrefill({ name: 'Jamie Example', email: 'jamie@example.test', project: 'P', option: '2', deadline: '2027-01-05', company: 'none', tuition: 'US$1,599' }, TEMPLATE), undefined);
    assert.equal(markdownPrefill({ name: 'Jamie Example', email: 'alexey@datatalks.club', project: 'P', option: '2', deadline: '2027-01-05', company: 'none' }, TEMPLATE), undefined);
    assert.equal(markdownPrefill({ name: 'Jamie Example', email: 'jamie@example.test', project: 'P', option: '4', deadline: '2027-01-05', company: 'none' }, TEMPLATE), undefined);
  });

  it('validates the student submission (every field required, email bound)', () => {
    const choices = markdownChoices(TEMPLATE.tuitionByOption);
    assert.deepEqual(markdownDetails({ ...VALUES }, choices, VALUES.email, VALUES, USED), VALUES);
    assert.equal(markdownDetails({ ...VALUES, address: '' }, choices, VALUES.email, VALUES, USED), undefined);
    assert.equal(markdownDetails({ ...VALUES, email: 'other@example.test' }, choices, VALUES.email, VALUES, USED), undefined);
    assert.equal(markdownDetails({ ...VALUES, option: 'Option 9' }, choices, VALUES.email, VALUES, USED), undefined);
    // Tuition always follows the chosen option, never the submitted value.
    assert.equal(markdownDetails({ ...VALUES, option: 'Option 1', tuition: 'US$1' }, choices, VALUES.email, VALUES, USED)?.tuition, 'US$1,599');
  });

  it('requires only the fields the template contains (no project field)', () => {
    // The 2026-12-21 student template v3 dropped the project field at the
    // operator's request; validation still demanded it, so the signing page
    // could never submit. A field with no marker is stored empty instead.
    const noProject = TEXT.replace('Course project: [field:project]\n', '');
    const template = { ...TEMPLATE, text: noProject };
    const used = markdownUsedFields(noProject);
    const choices = markdownChoices(TEMPLATE.tuitionByOption);
    const prefill = markdownPrefill({
      name: 'Jamie Example', email: 'jamie@example.test', option: '2', deadline: '2027-01-05', company: 'none',
    }, template);
    const { project: _unused, ...withoutProject } = VALUES;
    assert.deepEqual(prefill, { ...withoutProject, address: '' });
    const { project: _dropped, ...submitted } = VALUES;
    assert.deepEqual(markdownDetails({ ...submitted }, choices, VALUES.email, VALUES, used),
      withoutProject);
    // A field the template does contain is still required.
    assert.equal(markdownDetails({ ...submitted, company: '' }, choices, VALUES.email, VALUES, used), undefined);
    assert.equal(markdownDetails({ ...submitted, address: '' }, choices, VALUES.email, VALUES, used), undefined);
  });

  it('locks a :fixed field to the issue-time value', () => {
    const choices = markdownChoices(TEMPLATE.tuitionByOption);
    // A submitted value for a :fixed field, different or absent, never wins.
    assert.equal(markdownDetails({ ...VALUES, deadline: '2027-03-01' }, choices, VALUES.email, VALUES, USED)?.deadline, '2027-01-05');
    const { deadline: _submitted, ...withoutDeadline } = VALUES;
    assert.equal(markdownDetails(withoutDeadline, choices, VALUES.email, VALUES, USED)?.deadline, '2027-01-05');
    // Without an issue-time value there is nothing to lock to.
    assert.equal(markdownDetails({ ...VALUES }, choices, VALUES.email, undefined, USED), undefined);
    // A :fixed field must be set at issue time.
    assert.equal(markdownPrefill({ name: 'Jamie Example', email: 'jamie@example.test', project: 'P', option: '2', company: 'none' }, TEMPLATE), undefined);
  });

  it('renders values at the marker positions, with signature and date handling', async () => {
    const unsigned = JSON.stringify(await extractPdfAgreementBlocks(await renderMarkdownPdf('T', TEXT, VALUES)));
    assert.match(unsigned, /Jamie Example/);
    assert.match(unsigned, /Option 2/);
    assert.match(unsigned, /US\$799/);
    assert.doesNotMatch(unsigned, /\[field:/);
    const signed = JSON.stringify(await extractPdfAgreementBlocks(await renderMarkdownPdf('T', TEXT, VALUES, {
      student: { name: 'Jamie Example', date: '2026-12-19' },
      instructor: { name: 'Alexey Grigorev', date: '2026-12-20' },
    })));
    assert.match(signed, /\/s\/ Jamie Example/);
    assert.match(signed, /2026-12-19/);
    assert.match(signed, /2026-12-20/);
    const inked = await renderMarkdownPdf('T', TEXT, VALUES, {
      student: { ink: [[[18, 60], [42, 4], [85, 68], [120, 25]]], date: '2026-12-19' },
      instructor: { ink: [[[18, 60], [42, 4], [85, 68], [120, 25]]], date: '2026-12-20' },
    });
    assert.ok(inked.length > 1000);
  });

  it('scales drawn ink to the signature box by its own bounding box', () => {
    // A signature spanning most of the 600x200 pad, like the one on
    // Vancesca Dinh's signed agreement: renders box-height tall and well
    // over 100pt wide, not the ~24pt-high postage stamp the old
    // whole-pad scale produced.
    const flourish: [number, number][][] = [
      [[60, 170], [150, 30], [240, 150], [330, 60], [430, 140], [540, 90]],
      [[70, 185], [300, 178], [520, 188]],
    ];
    const transform = signatureInkTransform(flourish);
    assert.ok(Math.abs(transform.height - 42) < 0.01, 'height ' + transform.height);
    assert.ok(transform.width >= 120 && transform.width <= 222, 'width ' + transform.width);
    // A signer who drew small on the pad gets the same box height: the
    // size on paper does not depend on how much of the pad was used.
    const small = signatureInkTransform([[[200, 90], [260, 40], [300, 95]]]);
    assert.ok(Math.abs(small.height - 42) < 0.01, 'height ' + small.height);
    assert.ok(small.width >= 70, 'width ' + small.width);
  });

  it('keeps each signature party block together on one page', async () => {
    // 34 filler lines leave room on page 1 for the Instructor block but
    // not for the whole Student block: the old flow stranded the Student
    // heading and fields at the page bottom and put its signature line
    // on the next page.
    const filler = Array.from({ length: 34 }, () => 'Filler clause text.').join('\n');
    const text = [
      'Agreement Title', '', filler, '',
      '12. Signatures', '',
      'Instructor', 'Name: Alexey Grigorev', 'Email: alexey@datatalks.club', 'Date: [date:instructor]', 'Signature: [signature:instructor]', '',
      'Student', 'Full legal name: [field:name]', 'Selected Option: [dropdown:option]', 'Date: [date:student]', 'Signature: [signature:student]',
    ].join('\n');
    const bytes = await renderMarkdownPdf('T', text, VALUES, {
      student: { name: 'Jamie Example', date: '2026-12-19' },
      instructor: { name: 'Alexey Grigorev', date: '2026-12-20' },
    });
    const pdf = await getDocument({ data: new Uint8Array(bytes), useSystemFonts: true }).promise;
    const pages: string[] = [];
    for (let index = 1; index <= pdf.numPages; index += 1) {
      const content = await (await pdf.getPage(index)).getTextContent();
      pages.push(content.items.map((item: any) => item.str).join('').replace(/\s/g, ''));
    }
    await pdf.destroy();
    const pageOf = (needle: string) => pages.findIndex((page) => page.includes(needle.replace(/\s/g, ''))) + 1;
    assert.ok(pdf.numPages >= 2);
    assert.equal(pageOf('Instructor'), pageOf('Email: alexey@datatalks.club'));
    assert.equal(pageOf('Student'), pageOf('Full legal name: Jamie Example'));
    assert.equal(pageOf('Student'), pageOf('Selected Option: Option 2'));
    assert.equal(pageOf('Student'), pageOf('Instructor') + 1);
  });

  it('renders without the tuition line, and renders unknown markers literally', async () => {
    const noTuition = TEXT.replace('Upfront tuition: [field:tuition]\n', '');
    const rendered = JSON.stringify(await extractPdfAgreementBlocks(await renderMarkdownPdf('T', noTuition, VALUES)));
    assert.match(rendered, /Selected Option/);
    assert.match(rendered, /Option 2/);
    assert.doesNotMatch(rendered, /Upfront tuition/);
    const typo = JSON.stringify(await extractPdfAgreementBlocks(await renderMarkdownPdf('T', TEXT + '\n\nChoice: [dropdown:plan]', VALUES)));
    assert.match(typo, /\[dropdown:plan\]/);
  });

  it('declares fields and features per template: no options, no tuition, a tax number', () => {
    const text = [
      'Freelance Agreement', '', 'Contractor: [field:name], [field:email]', 'Tax number: [field:taxNumber]', 'Rate: [field:rate:fixed]',
      '', 'Date: [date:student]', 'Signature: [signature:student]',
    ].join('\n');
    const template = { countersigner: TEMPLATE.countersigner, tuitionByOption: {}, text };
    const body = { title: 'T', text, countersigner: TEMPLATE.countersigner };
    assert.equal(typeof parseContractTemplate('free', body, 'tester'), 'object');
    assert.equal(typeof parseContractTemplate('free', { ...body, text: text + '\nOption: [dropdown:option]' }, 'tester'), 'string');
    const issue = { name: 'Robin Weiss', email: 'mail@robin-weiss.de', rate: '75 EUR' };
    const prefill = markdownPrefill(issue, template);
    assert.deepEqual(prefill, { name: 'Robin Weiss', email: 'mail@robin-weiss.de', taxNumber: '', rate: '75 EUR' });
    const used = markdownUsedFields(text);
    // The signer completes the tax number; the :fixed rate stays the issue-time value.
    assert.deepEqual(markdownDetails({ name: 'Robin Weiss', email: 'mail@robin-weiss.de', taxNumber: '12/345/67890', rate: '1 EUR' }, [], 'mail@robin-weiss.de', prefill, used),
      { name: 'Robin Weiss', email: 'mail@robin-weiss.de', taxNumber: '12/345/67890', rate: '75 EUR' });
    assert.equal(markdownDetails({ name: 'Robin Weiss', email: 'mail@robin-weiss.de', taxNumber: '' }, [], 'mail@robin-weiss.de', prefill, used), undefined);
  });

  it('renders paired rows as two aligned columns with one value entry per field', async () => {
    const text = [
      'Single cell row', '===',
      '# § 1 Parteien', 'Anschrift: [field:address]', 'Zeile zwei.', '|||', '# § 1 Parties', 'Address: [field:address]', 'Line two.', '===',
      'Left sign [signature:instructor]', '|||', 'Right sign [signature:student]',
    ].join('\n');
    const blocks = markdownBlocks(text);
    assert.deepEqual(blocks.map((block) => block.type), ['row', 'row', 'row']);
    assert.equal((blocks[1] as any).cells.length, 2);
    assert.equal(typeof parseContractTemplate('pair', { title: 'T', text: 'a\n|||\nb\n|||\nc', countersigner: TEMPLATE.countersigner }, 'tester'), 'string');
    const bytes = await renderMarkdownPdf('T', text, { name: 'N', email: 'n@example.test', address: 'Musterweg 1' });
    const pdf = await getDocument({ data: new Uint8Array(bytes), useSystemFonts: true }).promise;
    const items = (await (await pdf.getPage(1)).getTextContent()).items as any[];
    await pdf.destroy();
    // Words are drawn one by one: match single words.
    const find = (word: string) => items.find((item) => item.str === word);
    const de = find('Parteien');
    const en = find('Parties');
    assert.ok(de && en);
    assert.ok(en.transform[4] > de.transform[4] + 200, 'English column sits right of German');
    assert.ok(Math.abs(en.transform[5] - de.transform[5]) < 0.5, 'headings share a baseline');
    assert.ok(Math.abs(find('Anschrift:').transform[5] - find('Address:').transform[5]) < 0.5, 'paragraphs share a baseline');
    assert.equal(items.filter((item) => item.str === 'Musterweg').length, 2, 'the value shows in both columns');
  });

  it('never splits a paired row across pages', async () => {
    const filler = Array.from({ length: 12 }, (_, index) => 'Clause ' + index + ' of the paired agreement text that wraps over a few lines in its column.').join('\n');
    const rows = Array.from({ length: 6 }, (_, index) => '# R' + index + '\n' + filler + '\n|||\n# E' + index + '\n' + filler);
    const bytes = await renderMarkdownPdf('T', rows.join('\n===\n'), { name: 'N', email: 'n@example.test' });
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
