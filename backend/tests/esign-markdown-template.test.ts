import { describe, it } from 'node:test';
import assert from 'node:assert';
import {
  inspectMarkers, lineSegments, markdownBlocks, markdownChoices, markdownDetails, markdownPrefill, renderMarkdownPdf,
} from '../src/sponsorContracts/markdownTemplate';
import { parseContractTemplate } from '../src/sponsorContracts/templates';
import { extractPdfAgreementBlocks } from '../src/documents/pdfAgreementBlocks';
import type { StudentFields } from '../src/sponsorContracts/studentDetails';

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
  'Payment deadline: [field:deadline]',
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
};

const VALUES: StudentFields = {
  name: 'Jamie Example', address: '1 Sample Street, Berlin', email: 'jamie@example.test',
  project: 'Sample project', option: 'Option 2', tuition: 'US$799', deadline: '2027-01-05', company: 'none',
};

describe('markdown template markers', () => {
  it('inspects valid markers and rejects unknown or malformed ones', () => {
    const { markers, unknown } = inspectMarkers(TEXT);
    assert.equal(unknown.length, 0);
    for (const marker of ['field:name', 'field:address', 'dropdown:option', 'signature:student', 'date:instructor']) {
      assert.ok(markers.has(marker), marker);
    }
    assert.deepEqual(inspectMarkers('Nickname: [field:nickname]').unknown, ['[field:nickname]']);
    assert.deepEqual(inspectMarkers('Broken: [field:name').unknown, ['[malformed marker]']);
    assert.deepEqual(inspectMarkers('Choice: [dropdown:plan]').unknown, ['[dropdown:plan]']);
  });

  it('splits a line into text and marker segments in order', () => {
    assert.deepEqual(lineSegments('Full legal name: [field:name]'), [
      { text: 'Full legal name: ' }, { field: 'name' },
    ]);
    assert.deepEqual(lineSegments('Date: [date:student]'), [{ text: 'Date: ' }, { date: 'student' }]);
    assert.deepEqual(lineSegments('Plain line'), [{ text: 'Plain line' }]);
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

  it('validates templates through parseContractTemplate', () => {
    const parsed = parseContractTemplate('proto', {
      title: 'T', text: TEXT, countersigner: TEMPLATE.countersigner, tuitionByOption: TEMPLATE.tuitionByOption,
    }, 'tester');
    assert.equal(typeof parsed, 'object');
    const missing = parseContractTemplate('proto', {
      title: 'T', text: TEXT.replace('[field:address]\n', ''), countersigner: TEMPLATE.countersigner, tuitionByOption: TEMPLATE.tuitionByOption,
    }, 'tester');
    assert.match(String(missing), /\[field:address\]/);
    const retired = parseContractTemplate('proto', {
      title: 'T', text: TEXT + '\n\nName: {{name}}', countersigner: TEMPLATE.countersigner, tuitionByOption: TEMPLATE.tuitionByOption,
    }, 'tester');
    assert.match(String(retired), /retired/);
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
    assert.deepEqual(markdownDetails({ ...VALUES }, choices, VALUES.email), VALUES);
    assert.equal(markdownDetails({ ...VALUES, address: '' }, choices, VALUES.email), undefined);
    assert.equal(markdownDetails({ ...VALUES, email: 'other@example.test' }, choices, VALUES.email), undefined);
    assert.equal(markdownDetails({ ...VALUES, option: 'Option 9' }, choices, VALUES.email), undefined);
    assert.equal(markdownDetails({ ...VALUES, deadline: '2027-02-30' }, choices, VALUES.email), undefined);
    // Tuition always follows the chosen option, never the submitted value.
    assert.equal(markdownDetails({ ...VALUES, option: 'Option 1', tuition: 'US$1' }, choices, VALUES.email)?.tuition, 'US$1,599');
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
});
