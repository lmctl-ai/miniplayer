// The matching rules are ported from pi's edit tool; see THIRD_PARTY_NOTICES.md.
import { constants } from 'node:fs';
import { access, readFile, writeFile } from 'node:fs/promises';

const toLF = (text) => text.replace(/\r\n?/g, '\n');
const isEdit = (value) => value && typeof value === 'object' && typeof value.oldText === 'string' && typeof value.newText === 'string';

/** Ignores trailing whitespace and typographic quotes, dashes and spaces, which models often get wrong. */
function fuzzy(text) {
  return text.normalize('NFKC').split('\n').map((line) => line.trimEnd()).join('\n')
    .replace(/[\u2018-\u201B]/g, "'").replace(/[\u201C-\u201F]/g, '"')
    .replace(/[\u2010-\u2015\u2212]/g, '-').replace(/[\u00A0\u2002-\u200A\u202F\u205F\u3000]/g, ' ');
}

function applyAll(content, replacements, offset = 0) {
  return [...replacements].reverse().reduce((text, { index, length, newText }) => (
    text.slice(0, index - offset) + newText + text.slice(index - offset + length)), content);
}

function lineSpans(content) {
  let offset = 0;
  return (content.match(/[^\n]*\n|[^\n]+/g) ?? []).map((line) => ({ start: offset, end: (offset += line.length) }));
}

/** Turn matches in the normalised text into whole-line replacements of the original, so other lines keep their bytes. */
function widenToLines(original, base, replacements) {
  const originalLines = lineSpans(original);
  const baseLines = lineSpans(base);
  if (originalLines.length !== baseLines.length) throw new Error('Cannot preserve unchanged lines because the base content has a different line count.');
  const groups = [];
  for (const replacement of replacements) {
    const first = baseLines.findIndex((line) => replacement.index < line.end);
    const last = baseLines.findIndex((line) => replacement.index + replacement.length <= line.end);
    const group = groups.at(-1);
    if (group && first <= group.last) { group.last = Math.max(group.last, last); group.items.push(replacement); } else groups.push({ first, last, items: [replacement] });
  }
  return groups.map(({ first, last, items }) => ({
    index: originalLines[first].start,
    length: originalLines[last].end - originalLines[first].start,
    newText: applyAll(base.slice(baseLines[first].start, baseLines[last].end), items, baseLines[first].start),
  }));
}

/** All edits are matched against the same LF-normalised content, never against each other's result. */
export function findReplacements(content, edits, path) {
  const single = edits.length === 1;
  const wanted = edits.map((edit) => ({ oldText: toLF(edit.oldText), newText: toLF(edit.newText) }));
  wanted.forEach(({ oldText }, i) => {
    if (!oldText) throw new Error(`${single ? '' : `edits[${i}].`}oldText must not be empty in ${path}.`);
  });
  const useFuzzy = wanted.some(({ oldText }) => !content.includes(oldText));
  const base = useFuzzy ? fuzzy(content) : content;
  const matches = wanted.map(({ oldText, newText }, i) => {
    // An exact match is also counted exactly; pi counts it in the normalised text and rejects valid edits.
    const needle = base.includes(oldText) ? oldText : fuzzy(oldText);
    const count = needle ? base.split(needle).length - 1 : 0;
    if (count === 0) {
      throw new Error(single
        ? `Could not find the exact text in ${path}. The old text must match exactly including all whitespace and newlines.`
        : `Could not find edits[${i}] in ${path}. The oldText must match exactly including all whitespace and newlines.`);
    }
    if (count > 1) {
      throw new Error(single
        ? `Found ${count} occurrences of the text in ${path}. The text must be unique. Please provide more context to make it unique.`
        : `Found ${count} occurrences of edits[${i}] in ${path}. Each oldText must be unique. Please provide more context to make it unique.`);
    }
    return { i, index: base.indexOf(needle), length: needle.length, newText };
  }).sort((a, b) => a.index - b.index);
  matches.forEach((match, at) => {
    const previous = matches[at - 1];
    if (previous && previous.index + previous.length > match.index) {
      throw new Error(`edits[${previous.i}] and edits[${match.i}] overlap in ${path}. Merge them into one edit or target disjoint regions.`);
    }
  });
  const replacements = useFuzzy ? widenToLines(content, base, matches) : matches;
  if (applyAll(content, replacements) === content) {
    throw new Error(single
      ? `No changes made to ${path}. The replacement produced identical content. This might indicate an issue with special characters or the text not existing as expected.`
      : `No changes made to ${path}. The replacements produced identical content.`);
  }
  return replacements;
}

function lineEndingAt(content, offset) {
  let lf = content.indexOf('\n', offset);
  if (lf === -1) lf = content.lastIndexOf('\n', offset);
  if (lf === -1) return content.includes('\r') ? '\r' : '\n';
  return content[lf - 1] === '\r' ? '\r\n' : '\n';
}

/** Apply replacements found in the LF-normalised text to the original, keeping its line endings. */
function applyToOriginal(original, replacements) {
  let crlfs = 0;
  let next = original.indexOf('\r\n');
  const toOriginal = (offset) => {
    while (next !== -1 && next - crlfs < offset) { crlfs += 1; next = original.indexOf('\r\n', next + 2); }
    return offset + crlfs;
  };
  const parts = [];
  const push = (part) => {
    if (!part) return;
    if (parts.at(-1)?.endsWith('\r') && part[0] === '\n') parts.push('\n'); // keep two line breaks from merging into one CRLF
    parts.push(part);
  };
  let position = 0;
  for (const { index, length, newText } of replacements) {
    const start = toOriginal(index);
    push(original.slice(position, start));
    push(newText.replaceAll('\n', lineEndingAt(original, start)));
    position = toOriginal(index + length);
  }
  push(original.slice(position));
  return parts.join('');
}

export const edit = {
  name: 'edit',
  description: 'Edit a single file using exact text replacement. Every edits[].oldText must match a unique, non-overlapping region of the original file. If two changes affect the same block or nearby lines, merge them into one edit instead of emitting overlapping edits. Do not include large unchanged regions just to connect distant changes.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Path to the file to edit (relative or absolute)' },
      edits: {
        type: 'array',
        description: 'One or more targeted replacements. Each edit is matched against the original file, not incrementally. Do not include overlapping or nested edits. If two changes touch the same block or nearby lines, merge them into one edit instead.',
        items: {
          type: 'object',
          properties: {
            oldText: { type: 'string', description: 'Exact text for one targeted replacement. It must be unique in the original file and must not overlap with any other edits[].oldText in the same call.' },
            newText: { type: 'string', description: 'Replacement text for this targeted edit.' },
          },
          required: ['oldText', 'newText'],
        },
      },
    },
    required: ['path', 'edits'],
  },
  snippet: 'Make precise file edits with exact text replacement, including multiple disjoint edits in one call',
  guidelines: [
    'Use edit for targeted changes. Batch changes to one file in a single call.',
    'Each edits[].oldText must exactly and uniquely match the original file. Keep matches short and non-overlapping; merge nearby changes without including large unchanged regions.',
  ],
  /** Accept the shapes models send by mistake: a JSON string, a single edit, or oldText/newText at the top level. */
  prepare({ oldText, newText, ...args }) {
    let { edits } = args;
    if (typeof edits === 'string') try { edits = JSON.parse(edits); } catch { /* reported by validation */ }
    if (isEdit(edits)) edits = [edits];
    if (isEdit({ oldText, newText })) edits = [...(Array.isArray(edits) ? edits : []), { oldText, newText }];
    return { ...args, edits };
  },
  async execute({ path: shown, edits }, { path, signal }) {
    if (edits.length === 0) throw new Error('Edit tool input is invalid. edits must contain at least one replacement.');
    try { await access(path, constants.R_OK | constants.W_OK); } catch (error) {
      throw new Error(`Could not edit file: ${shown}. Error code: ${error.code}.`);
    }
    const bytes = await readFile(path);
    const text = bytes.toString('utf8');
    if (!Buffer.from(text).equals(bytes)) throw new Error(`Could not edit file: ${shown}. It is not UTF-8 text.`);
    const bom = text.startsWith('\uFEFF') ? '\uFEFF' : '';
    const original = text.slice(bom.length);
    const replacements = findReplacements(toLF(original), edits, shown);
    signal?.throwIfAborted();
    await writeFile(path, bom + applyToOriginal(original, replacements), 'utf8');
    return { content: [{ type: 'text', text: `Successfully replaced ${edits.length} block(s) in ${shown}.` }] };
  },
};
