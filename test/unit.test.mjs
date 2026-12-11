// Run with: node --test test/
import test from 'node:test';
import assert from 'node:assert/strict';

const mem = new Map();
globalThis.localStorage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, String(v)), removeItem: (k) => mem.delete(k) };

const { crossCheck, tokenize, highlightHTML } = await import('../js/crosscheck.js');
const { buildMessages, cleanNote, getTemplate, applyCorrections } = await import('../js/templates.js');
const { deriveKey, encryptJSON, decryptJSON, randomBytes } = await import('../js/crypto.js');
const { resample, Segmenter, cleanSegmentText, rms } = await import('../js/audio-util.js');

const DICT = 'Forty two year old woman with three weeks of right ear pain. No fever. Exam shows right tympanic membrane retraction. Plan amoxicillin 500 mg for ten days.';

test('faithful note raises no critical flags', () => {
  const note = 'History of Present Illness:\n42-year-old woman with 3 weeks of right ear pain. No fever.\n\nPlan:\nAmoxicillin 500 mg for 10 days.';
  const r = crossCheck(DICT, note, 'History of Present Illness Plan');
  assert.deepEqual(r.flags.filter((f) => f.level === 'critical'), []);
  assert.deepEqual(r.missing.filter((m) => m.kind === 'number'), []);
});

test('invented number and wrong side are flagged', () => {
  const note = 'Plan:\nAmoxicillin 875 mg for 10 days. Left ear pain for 3 weeks in a 42 year old.';
  const r = crossCheck(DICT, note, 'Plan');
  const crit = r.flags.filter((f) => f.level === 'critical').map((f) => f.raw);
  assert.deepEqual(crit.sort(), ['875', 'Left']);
  assert.deepEqual(r.missing.map((m) => m.raw).sort(), ['500', 'right']);
});

test('invented drug is flagged as new wording, stop words are not', () => {
  const r = crossCheck(DICT, 'The patient reports right ear pain and was started on ciprofloxacin.', '');
  assert.deepEqual(r.flags.map((f) => f.raw), ['started', 'ciprofloxacin']);
});

test('number words and digits are treated as the same', () => {
  assert.equal(tokenize('twenty-five')[0].norm, '25');
  assert.equal(tokenize('seventeen')[0].norm, '17');
  assert.equal(tokenize('1,200')[0].norm, '1200');
  assert.equal(tokenize('bilaterally')[0].norm, 'bilateral');
});

test('highlight escapes HTML', () => {
  const html = highlightHTML('<b> 875 mg', [{ start: 4, end: 7, level: 'critical' }]);
  assert.equal(html, '&lt;b&gt; <mark class="flag-critical">875</mark> mg');
});

test('prompt lists the sections and carries the dictation', () => {
  const [m] = buildMessages(getTemplate('clinic'), DICT);
  assert.match(m.content, /Chief Complaint:/);
  assert.match(m.content, /right ear pain/);
  assert.match(buildMessages(getTemplate('cleanup'), DICT)[0].content, /Do not add, remove or summarize/);
});

test('cleanNote strips markdown and drops empty sections', () => {
  const raw = 'Here is the note:\n\n**Chief Complaint:**\nRight ear pain.\n\n## Procedures:\nNot dictated.\n\nPlan: Amoxicillin.\n* Follow up in 2 weeks';
  const out = cleanNote(raw, getTemplate('clinic'), { omitEmpty: true });
  assert.equal(out, 'Chief Complaint:\nRight ear pain.\n\nPlan: Amoxicillin.\n- Follow up in 2 weeks');
  assert.match(cleanNote(raw, getTemplate('clinic'), { omitEmpty: false }), /Procedures:\nNot dictated\./);
});

test('cleanNote removes model thinking blocks', () => {
  assert.equal(cleanNote('<think>plan</think>\nPlan:\nRest.', getTemplate('clinic'), { omitEmpty: false }), 'Plan:\nRest.');
});

test('corrections apply on word boundaries, any case', () => {
  assert.equal(applyCorrections('The Tim panic membrane and timpanic.', 'tim panic => tympanic\nbad line'), 'The tympanic membrane and timpanic.');
});

test('encryption round-trips and rejects the wrong passcode', async () => {
  const salt = randomBytes(16);
  const key = await deriveKey('correct horse', salt, 1000);
  const box = await encryptJSON(key, { transcript: 'right ear pain' });
  assert.ok(!Buffer.from(box.ct).toString('latin1').includes('ear pain'));
  assert.deepEqual(await decryptJSON(key, box), { transcript: 'right ear pain' });
  const wrong = await deriveKey('wrong horse', salt, 1000);
  await assert.rejects(decryptJSON(wrong, box));
});

test('resampler keeps a 440 Hz tone and removes content above the new Nyquist', () => {
  const sr = 48000;
  const tone = Float32Array.from({ length: sr }, (_, i) => 0.5 * Math.sin((2 * Math.PI * 440 * i) / sr));
  const out = resample(tone, sr, 16000);
  assert.equal(out.length, 16000);
  assert.ok(Math.abs(rms(out.subarray(2000, 14000)) - 0.5 / Math.SQRT2) < 0.01);
  const hiss = Float32Array.from({ length: sr }, (_, i) => 0.5 * Math.sin((2 * Math.PI * 12000 * i) / sr));
  assert.ok(rms(resample(hiss, sr, 16000).subarray(2000, 14000)) < 0.01);
});

test('segmenter cuts at a pause, caps length, and drops silence', () => {
  const sr = 16000;
  const segs = [];
  const seg = new Segmenter({ sampleRate: sr, onSegment: (s) => segs.push(s.length / sr) });
  const speech = () => Float32Array.from({ length: 4000 }, () => (Math.random() - 0.5) * 0.3);
  const silence = () => new Float32Array(4000);
  for (let i = 0; i < 13 * 4; i++) seg.push(speech()); // 13 s of speech
  for (let i = 0; i < 4; i++) seg.push(silence()); // 1 s pause -> cut
  assert.equal(segs.length, 1);
  assert.ok(segs[0] > 13 && segs[0] < 14);
  for (let i = 0; i < 30 * 4; i++) seg.push(speech()); // 30 s without a pause -> hard cut at 27 s
  assert.equal(segs.length, 2);
  assert.ok(Math.abs(segs[1] - 27) < 0.3);
  seg.flush();
  assert.equal(segs.length, 3);
  for (let i = 0; i < 20; i++) seg.push(silence());
  seg.flush();
  assert.equal(segs.length, 3);
});

test('silence hallucinations are discarded', () => {
  assert.equal(cleanSegmentText(' Thank you. '), '');
  assert.equal(cleanSegmentText('[BLANK_AUDIO]'), '');
  assert.equal(cleanSegmentText(' Thank you for seeing this patient. '), 'Thank you for seeing this patient.');
});

// Real output from the compact on-device model during testing (2026-12-11).
const T2 = 'This is a 42-year-old woman presenting with three weeks of right ear pain and decreased hearing. She denies fever, drainage, vertigo, or tinnitus. No prior ear surgery. She takes lisinopril 10 milligrams daily and has no known drug allergies. On exam, the right tympanic membrane is retracted with a middle ear effusion. The left tympanic membrane is normal. Nasal endoscopy was performed and showed no nasopharyngeal mass. Tuning fork testing shows Weber lateralizing to the right. Assessment is right serous otitis media with conductive hearing loss. Plan is an audiogram today, fluticasone nasal spray 2 sprays each nostril daily, and follow up in six weeks. If the effusion persists, we will discuss tympanostomy tube placement.';
const HEADS = 'Chief Complaint History of Present Illness Physical Exam Procedures Assessment Plan';

test('real model output: dropped allergies, dropped Weber test, detached side are all reported', () => {
  const note = 'Chief Complaint: Right ear pain and decreased hearing, present for three weeks.\n\nHistory of Present Illness: The patient is a 42-year-old woman presenting with three weeks of persistent right ear pain and decreased hearing. She denies fever, drainage, vertigo, or tinnitus. No prior ear surgery is reported. She is currently taking lisinopril 10 milligrams daily as prescribed.\n\nPhysical Exam: A retracted tympanic membrane with a middle ear effusion is noted. The left tympanic membrane is normal.\n\nProcedures: Nasal endoscopy was performed and showed no nasopharyngeal mass.\n\nAssessment: Right serous otitis media with conductive hearing loss.\n\nPlan:\nAn audiogram is to be performed today. Fluticasone nasal spray 2 sprays each nostril daily will be prescribed for a duration of six weeks.';
  const r = crossCheck(T2, note, HEADS);
  assert.ok(r.omitted.some((s) => s.includes('no known drug allergies')), 'allergy sentence');
  assert.ok(r.omitted.some((s) => s.includes('Weber')), 'Weber sentence');
  assert.ok(r.omitted.some((s) => s.includes('tympanostomy')), 'tube sentence');
  assert.ok(r.missing.some((m) => m.raw === 'right tympanic'), 'right tympanic membrane lost its side');
  assert.deepEqual(r.flags.filter((f) => f.level === 'critical'), []);
});

test('a swapped side is critical even when both sides were dictated', () => {
  const note = 'History of Present Illness: 42-year-old woman with 3 weeks of left ear pain. The right tympanic membrane is normal.';
  const crit = crossCheck(T2, note, HEADS).flags.filter((f) => f.level === 'critical').map((f) => f.raw);
  assert.deepEqual(crit, ['left ear']);
});

test('a lost negative is reported, a kept or rephrased one is not', () => {
  const lost = crossCheck(T2, 'She reports fever and drainage. Endoscopy showed a nasopharyngeal mass. Prior ear surgery.', HEADS).negatives;
  assert.deepEqual(lost, ['denies fever', 'No prior ear surgery', 'no known', 'no nasopharyngeal']);
  assert.ok(crossCheck(T2, 'Allergies: penicillin is a known allergy.', HEADS).negatives.includes('no known'));
  const kept = crossCheck(T2, 'No fever. She has not had ear surgery. Endoscopy without nasopharyngeal mass. Allergies: none known.', HEADS).negatives;
  assert.deepEqual(kept, []);
});

test('a faithful full note is clean on every check', () => {
  const note = 'Chief Complaint: Right ear pain and decreased hearing for three weeks.\n\nHistory of Present Illness: 42-year-old woman presenting with three weeks of right ear pain and decreased hearing. She denies fever, drainage, vertigo, or tinnitus. No prior ear surgery. She takes lisinopril 10 milligrams daily and has no known drug allergies.\n\nPhysical Exam: The right tympanic membrane is retracted with a middle ear effusion. The left tympanic membrane is normal. Tuning fork testing shows Weber lateralizing to the right.\n\nProcedures: Nasal endoscopy was performed and showed no nasopharyngeal mass.\n\nAssessment: Right serous otitis media with conductive hearing loss.\n\nPlan: Audiogram today. Fluticasone nasal spray 2 sprays each nostril daily. Follow up in six weeks. If the effusion persists, we will discuss tympanostomy tube placement.';
  const r = crossCheck(T2, note, HEADS);
  assert.deepEqual({ crit: r.flags.filter((f) => f.level === 'critical'), missing: r.missing, negatives: r.negatives, omitted: r.omitted }, { crit: [], missing: [], negatives: [], omitted: [] });
});

test('a short dictated negative that vanishes is reported twice over', () => {
  const r = crossCheck(T2, 'She denies fever, drainage, vertigo, or tinnitus. She takes lisinopril 10 milligrams daily and has no known drug allergies.', HEADS);
  assert.ok(r.negatives.includes('No prior ear surgery'));
  assert.ok(r.omitted.includes('No prior ear surgery.'));
});

test('noise tags are stripped without losing the words between them', () => {
  assert.equal(cleanSegmentText('[BLANK_AUDIO] Patient has a 2 cm left neck mass. [BLANK_AUDIO]'), 'Patient has a 2 cm left neck mass.');
  assert.equal(cleanSegmentText('(silence)'), '');
});

test('a negative in a neighbouring clause or sentence does not count', () => {
  assert.deepEqual(crossCheck('No fever. No otorrhea.', 'Fever, no otorrhea.', '').negatives, ['No fever']);
  assert.deepEqual(crossCheck('No facial weakness.', 'Facial weakness. No left ear drainage.', '').negatives, ['No facial']);
  assert.deepEqual(crossCheck('No fever or chills.', 'Fever: none. Chills absent.', '').negatives, []);
});

const { outlineNote } = await import('../js/outline.js');

test('outline sorts a clinic dictation by spoken cues and invents nothing', () => {
  const note = outlineNote(getTemplate('clinic'), T2);
  assert.equal(note, [
    'History of Present Illness:\nThis is a 42-year-old woman presenting with three weeks of right ear pain and decreased hearing. She denies fever, drainage, vertigo, or tinnitus. No prior ear surgery. She takes lisinopril 10 milligrams daily and has no known drug allergies.',
    'Physical Exam:\nThe right tympanic membrane is retracted with a middle ear effusion. The left tympanic membrane is normal. Tuning fork testing shows Weber lateralizing to the right.',
    'Procedures:\nNasal endoscopy was performed and showed no nasopharyngeal mass.',
    'Assessment:\nRight serous otitis media with conductive hearing loss.',
    'Plan:\nAn audiogram today, fluticasone nasal spray 2 sprays each nostril daily, and follow up in six weeks. If the effusion persists, we will discuss tympanostomy tube placement.',
  ].join('\n\n'));
  const r = crossCheck(T2, note, HEADS);
  assert.deepEqual({ crit: r.flags.filter((f) => f.level === 'critical'), missing: r.missing, negatives: r.negatives, omitted: r.omitted }, { crit: [], missing: [], negatives: [], omitted: [] });
});

test('outline recovers when the full stop before "plan is" was lost', () => {
  const note = outlineNote(getTemplate('clinic'), 'Ear pain for two days. Assessment is otitis externa plan is ciprofloxacin drops twice daily.');
  assert.match(note, /Assessment:\nOtitis externa\.\n\nPlan:\nCiprofloxacin drops twice daily\./);
});

test('outline does not mistake ordinary sentences for headings', () => {
  const note = outlineNote(getTemplate('opnote'), 'Preoperative diagnosis: chronic otitis media. Procedure: bilateral myringotomy with tubes. A myringotomy was performed in the anterior inferior quadrant. Procedure was tolerated well. Estimated blood loss is minimal. Complications: none.');
  assert.match(note, /Preoperative Diagnosis:\nChronic otitis media\./);
  assert.match(note, /Procedure:\nBilateral myringotomy with tubes\. A myringotomy was performed in the anterior inferior quadrant\. Procedure was tolerated well\./);
  assert.match(note, /Estimated Blood Loss:\nMinimal\./);
  assert.match(note, /Complications:\nNone\./);
});

test('outline handles custom note types by their own heading names, and empty sections', () => {
  const tpl = { id: 'x', name: 'Sinus', sections: ['Interval History', 'Endoscopy', 'Plan'] };
  const note = outlineNote(tpl, 'Doing well after surgery. Endoscopy: healthy cavities, no polyps. Plan is saline rinses.', { omitEmpty: false });
  assert.equal(note, 'Interval History:\nDoing well after surgery.\n\nEndoscopy:\nHealthy cavities, no polyps.\n\nPlan:\nSaline rinses.');
  assert.match(outlineNote(tpl, 'Doing well.', { omitEmpty: false }), /Endoscopy:\nNot dictated\./);
  assert.equal(outlineNote(getTemplate('cleanup'), ' Just  text. '), 'Just text.');
});
