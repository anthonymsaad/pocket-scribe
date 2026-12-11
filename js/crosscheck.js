// Deterministic check of an AI-written note against the dictation it came from.
// It cannot judge meaning. It catches the cheap, dangerous things: a number or
// a side (left/right) that appears in the note but was never dictated, wording
// that is new, and dictated numbers or sides the note dropped.

const UNITS = { zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9 };
const TEENS = { ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19 };
const TENS = { twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 };

const SIDES = { left: 'left', right: 'right', bilateral: 'bilateral', bilaterally: 'bilateral', unilateral: 'unilateral', unilaterally: 'unilateral' };

// Function words and ordinary scribe phrasing that a rewrite is expected to introduce.
const STOP = new Set(`a an the and or but if then than so of to in on at by for from with without within into onto over under
about after before during since until while as is are was were be been being am do does did done has have had having will would
shall should can could may might must not no nor yes this that these those there here it its he she they them his her their him
you your we our us i me my who whom whose which what when where why how also very more most less least much many some any all
both each either neither other another such same own only just still again further once per via versus vs etc
patient patients pt reports reported reporting report states stated notes noted note denies denied endorses endorsed complains
complaint complaints presents presented presenting presentation seen evaluated evaluation history exam examination physical
findings finding assessment plan plans planned recommend recommends recommended recommendation recommendations procedure
procedures performed perform underwent undergo obtained obtain reviewed review discussed discuss continue continued continues
follow followup up return returned visit clinic today currently present prior previous previously well appears appeared shows
showed show reveals revealed demonstrates demonstrated consistent significant significantly otherwise including include
includes additionally however therefore given due status post time times year years old month months week weeks day days ago
mr mrs ms dr male female man woman dictated`.split(/\s+/));

function stem(w) {
  let s = w.replace(/'s$/, '').replace(/'/g, '');
  if (s.length > 5 && s.endsWith('ies')) return s.slice(0, -3) + 'y';
  for (const suf of ['ingly', 'edly', 'ing', 'ed', 'es', 'ly', 's']) {
    if (s.length - suf.length >= 4 && s.endsWith(suf)) return s.slice(0, -suf.length);
  }
  return s;
}

// -> [{ raw, start, end, kind: 'number' | 'side' | 'word', norm }]
export function tokenize(text) {
  const out = [];
  const re = /\d+(?:[.,/:]\d+)*|[A-Za-z][A-Za-z']*/g;
  let m;
  while ((m = re.exec(text))) {
    const raw = m[0];
    const start = m.index;
    const end = start + raw.length;
    if (/^\d/.test(raw)) {
      out.push({ raw, start, end, kind: 'number', norm: raw.replace(/,(?=\d{3})/g, '') });
      continue;
    }
    const w = raw.toLowerCase();
    if (w in TENS) {
      // "twenty five" / "twenty-five" -> 25
      const rest = /^[\s-]+([A-Za-z]+)/.exec(text.slice(end));
      const unit = rest && UNITS[rest[1].toLowerCase()];
      if (unit) {
        const fullEnd = end + rest[0].length;
        out.push({ raw: text.slice(start, fullEnd), start, end: fullEnd, kind: 'number', norm: String(TENS[w] + unit) });
        re.lastIndex = fullEnd;
        continue;
      }
      out.push({ raw, start, end, kind: 'number', norm: String(TENS[w]) });
    } else if (w in UNITS || w in TEENS) {
      out.push({ raw, start, end, kind: 'number', norm: String(UNITS[w] ?? TEENS[w]) });
    } else if (w in SIDES) {
      out.push({ raw, start, end, kind: 'side', norm: SIDES[w] });
    } else {
      out.push({ raw, start, end, kind: 'word', norm: stem(w) });
    }
  }
  return out;
}

function keyOf(t) {
  return t.kind + ':' + t.norm;
}

const NEG = new Set(['no', 'not', 'denies', 'denied', 'deny', 'without', 'negative', 'never', 'none', 'absent', 'neither', 'nor']);
const isStop = (t) => STOP.has(t.raw.toLowerCase()) || STOP.has(t.norm);
const isContent = (t) => t.kind === 'word' && t.norm.length > 3 && !isStop(t);

// A side and the thing it describes: "right ear", "left tympanic".
function sidePairs(tokens, text) {
  const out = [];
  tokens.forEach((t, i) => {
    if (t.kind !== 'side') return;
    for (let j = i + 1; j <= i + 2 && j < tokens.length; j++) {
      const n = tokens[j];
      if (/[.,;:!?\n]/.test(text.slice(t.end, n.start))) return; // never pair across a clause
      if (n.kind !== 'word' || isStop(n) || n.norm === 'side' || n.norm === 'sided') continue;
      out.push({ key: `${t.norm}|${n.norm}`, start: t.start, end: n.end, raw: text.slice(t.start, n.end) });
      return;
    }
  });
  return out;
}

// A negative and the thing it negates: "denies fever", "no ... mass".
function negPairs(tokens, text) {
  const out = [];
  tokens.forEach((t, i) => {
    if (t.kind !== 'word' || !NEG.has(t.raw.toLowerCase())) return;
    let short = null;
    for (let j = i + 1; j <= i + 4 && j < tokens.length; j++) {
      const n = tokens[j];
      if (/[.;:!?\n]/.test(text.slice(t.end, n.start))) break; // never pair across a sentence
      if (n.kind !== 'word' || isStop(n) || NEG.has(n.raw.toLowerCase())) continue;
      if (n.norm.length > 3) {
        out.push({ stem: n.norm, raw: text.slice(t.start, n.end) });
        return;
      }
      if (n.norm.length === 3 && !short) short = n;
    }
    if (short) out.push({ stem: short.norm, raw: text.slice(t.start, short.end) });
  });
  return out;
}

// Is the word at index i negated in its own sentence? Either a negative comes
// before it ("no fever or chills") or a trailing one directly follows ("fever: none").
const SENTENCE_BREAK = /[.;!?\n]/;
const TRAILING_NEG = new Set(['none', 'absent', 'negative', 'denied', 'not']);
function negated(tokens, i, text) {
  for (let j = i - 1; j >= Math.max(0, i - 6); j--) {
    if (SENTENCE_BREAK.test(text.slice(tokens[j].end, tokens[j + 1].start))) break;
    if (tokens[j].kind === 'word' && NEG.has(tokens[j].raw.toLowerCase())) return true;
  }
  for (let j = i + 1; j <= i + 2 && j < tokens.length; j++) {
    if (SENTENCE_BREAK.test(text.slice(tokens[j - 1].end, tokens[j].start))) break;
    if (tokens[j].kind === 'word' && TRAILING_NEG.has(tokens[j].raw.toLowerCase())) return true;
  }
  return false;
}

// ignoreText: template headings and boilerplate that are allowed to be new.
// Returns:
//   flags     - spans of the note to highlight ('critical' or 'new')
//   missing   - dictated numbers and sides that the note does not contain
//   negatives - dictated negatives whose subject is in the note without a negative nearby
//   omitted   - dictated sentences that mostly do not appear in the note
export function crossCheck(transcript, note, ignoreText = '') {
  const heardTokens = tokenize(transcript);
  const noteTokens = tokenize(note);
  const heard = new Set(heardTokens.map(keyOf));
  const written = new Set(noteTokens.map(keyOf));
  const ignore = new Set(tokenize(ignoreText + ' Not dictated').map(keyOf));

  const flags = [];
  for (const t of noteTokens) {
    const k = keyOf(t);
    if (heard.has(k) || ignore.has(k)) continue;
    if (t.kind === 'word') {
      if (isContent(t)) flags.push({ start: t.start, end: t.end, raw: t.raw, level: 'new' });
    } else {
      flags.push({ start: t.start, end: t.end, raw: t.raw, level: 'critical' });
    }
  }

  const missing = [];
  const seen = new Set();
  for (const t of heardTokens) {
    const k = keyOf(t);
    if (t.kind === 'word' || written.has(k) || seen.has(k)) continue;
    seen.add(k);
    missing.push({ raw: t.raw, kind: t.kind });
  }

  // Sides attached to the wrong thing, or detached from what was dictated.
  const heardPairs = sidePairs(heardTokens, transcript);
  const notePairs = sidePairs(noteTokens, note);
  const heardPairKeys = new Set(heardPairs.map((p) => p.key));
  const notePairKeys = new Set(notePairs.map((p) => p.key));
  for (const p of notePairs) {
    if (heardPairKeys.has(p.key)) continue;
    if (!flags.some((f) => f.start < p.end && p.start < f.end && f.level === 'critical')) {
      flags.push({ start: p.start, end: p.end, raw: p.raw, level: 'critical' });
    }
  }
  for (const p of heardPairs) {
    if (notePairKeys.has(p.key) || seen.has('pair:' + p.key)) continue;
    seen.add('pair:' + p.key);
    if (!missing.some((m) => m.raw.toLowerCase() === p.raw.split(/\s+/)[0].toLowerCase())) missing.push({ raw: p.raw, kind: 'side' });
  }

  // Negatives that may have been lost.
  const negatives = [];
  for (const p of negPairs(heardTokens, transcript)) {
    const at = noteTokens.map((t, i) => (t.kind === 'word' && t.norm === p.stem ? i : -1)).filter((i) => i >= 0);
    const kept = at.some((i) => negated(noteTokens, i, note));
    if (!kept && !negatives.includes(p.raw)) negatives.push(p.raw);
  }

  // Dictated sentences that mostly did not make it into the note.
  const omitted = [];
  for (const sentence of transcript.split(/(?<=[.?!])\s+/)) {
    const content = tokenize(sentence).filter((t) => t.kind !== 'word' || (t.norm.length >= 3 && !isStop(t)));
    if (content.length < 2) continue;
    const kept = content.filter((t) => written.has(keyOf(t))).length;
    if (kept / content.length < 0.6) omitted.push(sentence.trim());
  }

  return { flags, missing, negatives, omitted };
}

const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

export function highlightHTML(note, flags) {
  let html = '';
  let pos = 0;
  for (const f of [...flags].sort((a, b) => a.start - b.start)) {
    if (f.start < pos) continue;
    html += esc(note.slice(pos, f.start));
    html += `<mark class="flag-${f.level}">${esc(note.slice(f.start, f.end))}</mark>`;
    pos = f.end;
  }
  return html + esc(note.slice(pos));
}
