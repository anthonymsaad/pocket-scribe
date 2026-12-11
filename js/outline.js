// Outline writer: sorts a dictation into note sections using the cues people
// already say out loud ("on exam", "assessment is", "plan is", or the heading
// name itself). No model, no memory cost, and it cannot add or drop words
// other than the cue phrase.

import { EMPTY_MARK } from './templates.js';

// Extra spoken cues for sections whose name matches `section`.
const SYNONYMS = [
  { section: /chief complaint|reason for/i, cues: ['chief complaint', 'reason for consult', 'reason for visit', 'consulted for', 'cc'] },
  { section: /history of present illness/i, cues: ['history of present illness', 'hpi', 'history'] },
  { section: /past medical/i, cues: ['past medical history', 'past surgical history', 'surgical history', 'medical history', 'pmh', 'psh'] },
  { section: /medication|allerg/i, cues: ['medications', 'medication', 'meds', 'current medications', 'allergies', 'allergy'] },
  { section: /social|family/i, cues: ['social history', 'family history'] },
  { section: /review of systems/i, cues: ['review of systems', 'ros'] },
  { section: /exam|objective/i, cues: ['on physical examination', 'on physical exam', 'on examination', 'on exam', 'physical examination', 'physical exam', 'examination', 'exam', 'objective', 'objectively', 'vitals', 'vital signs'] },
  { section: /^data$/i, cues: ['data', 'labs', 'laboratory', 'imaging', 'audiogram shows', 'ct shows', 'mri shows', 'pathology'] },
  { section: /interval/i, cues: ['interval events', 'overnight', 'interval history'] },
  { section: /subjective/i, cues: ['subjective', 'subjectively'] },
  { section: /assessment/i, cues: ['assessment and plan', 'assessment', 'impression', 'diagnosis'] },
  { section: /plan|recommendation/i, cues: ['plan', 'recommendations', 'recommendation', 'we recommend', 'i recommend'] },
  { section: /preoperative/i, cues: ['preoperative diagnosis', 'pre-operative diagnosis', 'preop diagnosis', 'pre-op diagnosis'] },
  { section: /postoperative/i, cues: ['postoperative diagnosis', 'post-operative diagnosis', 'postop diagnosis', 'post-op diagnosis'] },
  { section: /surgeon/i, cues: ['surgeon', 'surgeons', 'attending surgeon', 'assistant', 'assistants'] },
  { section: /anesthesia/i, cues: ['anesthesia', 'anesthetic'] },
  { section: /findings/i, cues: ['findings', 'operative findings', 'intraoperative findings'] },
  { section: /description/i, cues: ['description of procedure', 'description of the procedure', 'description', 'procedure in detail', 'details of procedure'] },
  { section: /blood loss/i, cues: ['estimated blood loss', 'blood loss', 'ebl'] },
  { section: /specimen/i, cues: ['specimens', 'specimen'] },
  { section: /complication/i, cues: ['complications', 'complication'] },
  { section: /disposition/i, cues: ['disposition', 'condition'] },
  { section: /indication/i, cues: ['indication', 'indications'] },
  { section: /consent/i, cues: ['consent', 'informed consent'] },
  { section: /^procedures?$/i, cues: ['procedure performed', 'procedures performed', 'procedure', 'procedures'] },
];

// Where text goes before any cue has been spoken: the first of these the note type has.
const DEFAULT_SECTIONS = [/history of present illness/i, /subjective/i, /interval/i, /description/i, /indication/i];

// Cues strong enough to start a new section even when the full stop before them was lost.
const STRONG = /^(assessment and plan|assessment|impression|plan)$/;

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function buildCues(sections) {
  const cues = []; // { phrase, index }
  sections.forEach((name, index) => {
    const phrases = new Set([name.toLowerCase()]);
    for (const syn of SYNONYMS) if (syn.section.test(name)) syn.cues.forEach((c) => phrases.add(c));
    for (const phrase of phrases) cues.push({ phrase, index });
  });
  // Longest first, and for equal phrases the earlier section wins.
  cues.sort((a, b) => b.phrase.length - a.phrase.length || a.index - b.index);
  const seen = new Set();
  return cues.filter((c) => !seen.has(c.phrase) && seen.add(c.phrase));
}

const sentenceCase = (s) => s.charAt(0).toUpperCase() + s.slice(1);

export function outlineNote(template, transcript, { omitEmpty = true } = {}) {
  const text = String(transcript || '').replace(/\s+/g, ' ').trim();
  const sections = template?.sections || [];
  if (!sections.length || !text) return text;

  const cues = buildCues(sections);
  const alternation = cues.map((c) => escapeRe(c.phrase).replace(/ /g, '\\s+')).join('|');
  // A cue counts only at the start of a sentence and only when it is set off:
  // "Plan is ...", "On exam, ...", "Findings: ...", or the heading alone.
  const cueAtStart = new RegExp(`^(?:the\\s+)?(${alternation})(?:\\s+(?:is|are|shows?|showed|reveals?|revealed|includes?)\\b\\s*[:,]?\\s*|\\s*[:,.-]\\s*|\\s*$)`, 'i');
  // Speech recognition often drops the full stop before "plan is ..." or "assessment is ...".
  const strong = cues.filter((c) => STRONG.test(c.phrase)).map((c) => escapeRe(c.phrase).replace(/ /g, '\\s+'));
  const midSentence = strong.length ? new RegExp(`\\s+(?=(?:the\\s+)?(?:${strong.join('|')})\\s+(?:is|are|includes?)\\b)`, 'gi') : null;

  const pieces = [];
  for (const sentence of text.split(/(?<=[.?!])\s+/)) {
    for (const part of midSentence ? sentence.split(midSentence) : [sentence]) if (part.trim()) pieces.push(part.trim());
  }

  let current = 0;
  for (const re of DEFAULT_SECTIONS) {
    const i = sections.findIndex((name) => re.test(name));
    if (i >= 0) { current = i; break; }
  }
  const buckets = sections.map(() => []);
  // Clinic notes have a "Procedures" list; operative notes keep everything in the description.
  const hasProcedures = sections.findIndex((name) => /^procedures$/i.test(name));

  for (const piece of pieces) {
    const m = cueAtStart.exec(piece);
    if (m) {
      const cue = cues.find((c) => c.phrase === m[1].toLowerCase().replace(/\s+/g, ' '));
      const rest = piece.slice(m[0].length).trim();
      if (cue) {
        current = cue.index;
        if (rest) buckets[current].push(sentenceCase(rest));
        continue;
      }
    }
    // A procedure done during the visit goes under Procedures without moving the cursor.
    if (hasProcedures >= 0 && current !== hasProcedures && /\bwas performed\b|\bwere performed\b/i.test(piece)) {
      buckets[hasProcedures].push(sentenceCase(piece));
      continue;
    }
    buckets[current].push(sentenceCase(piece));
  }

  const out = [];
  sections.forEach((name, i) => {
    let body = buckets[i].join(' ').trim();
    if (body && !/[.?!]$/.test(body)) body += '.';
    if (!body && omitEmpty) return;
    out.push(`${name}:\n${body || EMPTY_MARK}`);
  });
  return out.join('\n\n');
}
