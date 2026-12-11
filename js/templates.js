// Note formats and the instructions given to the on-device model.

import { settings } from './settings.js';

export const BUILTIN = [
  { id: 'clinic', name: 'Clinic visit', sections: ['Chief Complaint', 'History of Present Illness', 'Physical Exam', 'Procedures', 'Assessment', 'Plan'] },
  { id: 'consult', name: 'Consult / H&P', sections: ['Reason for Consult', 'History of Present Illness', 'Past Medical and Surgical History', 'Medications and Allergies', 'Social and Family History', 'Review of Systems', 'Physical Exam', 'Data', 'Assessment', 'Recommendations'] },
  { id: 'progress', name: 'Inpatient progress', sections: ['Interval Events', 'Subjective', 'Objective', 'Assessment and Plan'] },
  { id: 'opnote', name: 'Operative note', sections: ['Preoperative Diagnosis', 'Postoperative Diagnosis', 'Procedure', 'Surgeon and Assistants', 'Anesthesia', 'Findings', 'Description of Procedure', 'Estimated Blood Loss', 'Specimens', 'Complications', 'Disposition'] },
  { id: 'procedure', name: 'Procedure note', sections: ['Procedure', 'Indication', 'Consent', 'Anesthesia', 'Description', 'Findings', 'Complications', 'Plan'] },
  { id: 'cleanup', name: 'Clean up only', sections: [] },
];

export function allTemplates() {
  return [...BUILTIN, ...(settings.customTemplates || [])];
}

export function getTemplate(id) {
  return allTemplates().find((t) => t.id === id) || BUILTIN[0];
}

export const EMPTY_MARK = 'Not dictated.';

export function buildMessages(template, transcript) {
  const dictation = `Dictation:\n"""\n${transcript.trim()}\n"""`;
  if (!template.sections.length) {
    return [{
      role: 'user',
      content: [
        'You are a medical transcription editor for an ear, nose and throat (ENT) surgery resident.',
        'Correct the punctuation, capitalization, paragraph breaks and spelling of medical terms in the dictation.',
        'Keep the wording, the order and every piece of content. Do not add, remove or summarize anything.',
        'Plain text only, no markdown. Output only the corrected text.',
        '',
        dictation,
      ].join('\n'),
    }];
  }
  return [{
    role: 'user',
    content: [
      'Sort this ear, nose and throat (ENT) dictation into a clinical note.',
      '',
      'Copy every dictated fact under the heading where it belongs. Do not leave out any fact, number, side (left, right, bilateral), medication, dose, allergy or negative finding. Do not add anything that was not dictated: no new findings, durations, reasons or plans. Fix grammar only.',
      '',
      'Headings, in this order, each on its own line:',
      ...template.sections.map((s) => `${s}:`),
      '',
      `If a heading has nothing dictated, write "${EMPTY_MARK}" under it. Plain text, no markdown. Output only the note.`,
      '',
      dictation,
    ].join('\n'),
  }];
}

// Tidy what the model returned into plain text that pastes cleanly into Epic.
export function cleanNote(text, template, { omitEmpty = settings.omitEmptySections } = {}) {
  let t = String(text || '').replace(/\r/g, '');
  t = t.replace(/<think>[\s\S]*?(<\/think>|$)/g, '');
  t = t.replace(/^```[a-z]*\n?|```$/gm, '');
  t = t.replace(/\*\*(.+?)\*\*/g, '$1').replace(/__(.+?)__/g, '$1');
  t = t.replace(/^\s{0,3}#{1,6}\s*/gm, '');
  t = t.replace(/^\s*[*•]\s+/gm, '- ');
  t = t.replace(/^"""\s*$/gm, '');
  t = t.trim();
  // Drop a chatty first line such as "Here is the note:".
  t = t.replace(/^(here(?: is|'s)|sure|okay|certainly)[^\n]*:\s*\n+/i, '');
  if (omitEmpty && template?.sections?.length) t = dropEmptySections(t, template.sections);
  return t.replace(/\n{3,}/g, '\n\n').trim();
}

function dropEmptySections(text, sections) {
  const heads = new Set(sections.map((s) => s.toLowerCase()));
  const isHead = (line) => {
    const m = /^([^:]{2,60}):\s*(.*)$/.exec(line.trim());
    return m && heads.has(m[1].trim().toLowerCase()) ? m : null;
  };
  const empty = (s) => /^(not dictated\.?|none dictated\.?|n\/a\.?)?$/i.test(s.trim().replace(/^-\s*/, ''));
  const blocks = [];
  let cur = { head: null, inline: '', body: [] };
  for (const line of text.split('\n')) {
    const m = isHead(line);
    if (m) {
      blocks.push(cur);
      cur = { head: m[1].trim() + ':', inline: m[2], body: [] };
    } else {
      cur.body.push(line);
    }
  }
  blocks.push(cur);
  const out = [];
  for (const b of blocks) {
    const body = b.body.join('\n').trim();
    if (b.head === null) {
      if (body) out.push(body);
      continue;
    }
    const inline = empty(b.inline) ? '' : b.inline.trim();
    if (!inline && b.body.every(empty)) continue;
    out.push(inline ? `${b.head} ${inline}${body ? '\n' + body : ''}` : `${b.head}\n${body}`);
  }
  return out.join('\n\n');
}

// "heard => correct" pairs, one per line, applied to every transcript.
export function applyCorrections(text, corrections = settings.corrections) {
  let out = text;
  for (const line of String(corrections || '').split('\n')) {
    const m = /^(.+?)\s*=>\s*(.+)$/.exec(line.trim());
    if (!m) continue;
    const from = m[1].trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(`(?<![A-Za-z0-9])${from}(?![A-Za-z0-9])`, 'gi'), m[2].trim());
  }
  return out;
}
