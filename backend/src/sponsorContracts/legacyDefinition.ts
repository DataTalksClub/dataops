import { parseDefinition, type ContractDefinition } from './contractDefinition';

/**
 * Converts the retired Markdown agreement format (plain text with bracketed
 * [field:x] / [dropdown:option] / [signature:party] / [date:party] markers,
 * written before contracts were defined in YAML) into a contract definition.
 *
 * It exists for one reason: documents issued before the YAML format are
 * snapshots (they store their own text and keep rendering unchanged), and the
 * stored student templates predate it. Both go through this one conversion
 * and from there through the same renderer as every other contract. New
 * contracts are never written in this format.
 */

const MARKER = /\[(field|dropdown|signature|date):([A-Za-z][A-Za-z0-9]*)(:fixed)?\]/g;

type Item = string | { p: string; tight?: true } | { ul: string[] } | { ol: string[] };
interface Section { heading?: string; body: Item[] }

/** Marker -> {{reference}}. A marker-shaped token of another kind stays text. */
function references(line: string, used: { fields: Map<string, boolean>; option: boolean }): string {
  return line.replace(MARKER, (whole, kind: string, name: string, fixed?: string) => {
    if (kind === 'field') {
      if (name === 'tuition' && used.option) return '{{option.tuition}}';
      used.fields.set(name, Boolean(fixed) || used.fields.get(name) === true);
      return '{{' + name + '}}';
    }
    if (kind === 'dropdown' && name === 'option' && !fixed) { used.option = true; return '{{option}}'; }
    if ((kind === 'signature' || kind === 'date') && !fixed && (name === 'student' || name === 'instructor')) {
      return '{{' + kind + '.' + (name === 'student' ? 'signer' : 'countersigner') + '}}';
    }
    return whole;
  });
}

export interface LegacyChoice { option: string; tuition: string }

export function legacyDefinition(
  title: string, text: string, choices: LegacyChoice[], countersigner: { name: string; email: string },
): ContractDefinition {
  const used = { fields: new Map<string, boolean>(), option: /\[dropdown:option\]/.test(text) };
  const sections: Section[] = [];
  let current: Section = { body: [] };
  const flush = () => { if (current.heading !== undefined || current.body.length) sections.push(current); };
  const lines = text.split('\n').map((raw) => raw.trim());
  let first = true;
  let prevEndsColon = false;
  let gap = false;
  let list: { ul?: string[]; ol?: string[] } | null = null;
  const endList = () => { if (list) { current.body.push(list as Item); list = null; } };
  for (const line of lines) {
    if (!line) { endList(); gap = true; continue; }
    const converted = references(line, used);
    const numbered = line.match(/^(\d+)\.\s+(.*)$/);
    const heading = first || (numbered && line.length < 70 && !line.includes(':')) || line === 'Student Details';
    if (heading) {
      endList(); flush();
      current = { heading: converted, body: [] };
      first = false; gap = false; prevEndsColon = false;
      continue;
    }
    const bullet = line.match(/^-\s+(.*)$/);
    if (bullet) {
      if (!list?.ul) { endList(); list = { ul: [] }; }
      list.ul!.push(references(bullet[1], used));
      prevEndsColon = false; continue;
    }
    if (numbered && (prevEndsColon || list?.ol)) {
      if (!list?.ol) { endList(); list = { ol: [] }; }
      list.ol!.push(references(numbered[2], used));
      prevEndsColon = line.endsWith(':'); continue;
    }
    endList();
    current.body.push(gap || !current.body.length ? converted : { p: converted, tight: true });
    gap = false;
    prevEndsColon = line.endsWith(':');
  }
  endList(); flush();
  const elements: Record<string, unknown>[] = [];
  for (const [id, fixed] of used.fields) {
    if (id === 'name' || id === 'email') continue;
    elements.push({ id, type: id === 'deadline' ? 'date' : 'text', filled_by: fixed || id === 'deadline' ? 'sender' : 'signer' });
  }
  if (used.option) {
    elements.push({ id: 'option', type: 'dropdown', filled_by: 'signer', items: choices.map((choice) => ({ value: choice.option, data: { tuition: choice.tuition } })) });
  }
  return {
    title, languages: ['en'], layout: 'single', elements, signatures: [],
    parties: { countersigner: { name: countersigner.name, email: countersigner.email } },
    sections: sections.map((section) => ({
      ...(section.heading !== undefined && { heading: section.heading }),
      body: section.body.map((item) => typeof item === 'string' ? item : item),
    })),
  };
}

/** The definition of a document snapshot: new documents store their YAML;
 * documents issued in the Markdown format store their text and choices. */
export function snapshotDefinition(
  document: { title: string; definition?: string; sourceText?: string; choices?: LegacyChoice[] },
  signers: ReadonlyArray<{ name: string; email: string }>,
): ContractDefinition {
  if (document.definition) return parseDefinition(document.definition) as ContractDefinition;
  return legacyDefinition(document.title, document.sourceText || '', document.choices || [], signers[1] || { name: '', email: '' });
}
