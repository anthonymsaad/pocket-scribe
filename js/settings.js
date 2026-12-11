// App preferences. Nothing here is patient data, so it is kept in plain
// localStorage and survives a lock.

const KEY = 'pocket-scribe-settings';

const isPhone = /iPhone|iPad|iPod|Android/i.test(navigator.userAgent || '');

const DEFAULTS = {
  asrModel: isPhone ? 'base' : 'small',
  llmModel: isPhone ? 'outline' : 'gemma1b',
  template: 'clinic',
  retentionDays: 7, // untransferred notes are erased after this many days
  purgeCopiedHours: 24, // notes already copied to Epic are erased after this many hours
  lockAfterSec: 120, // lock after the app has been in the background this long
  omitEmptySections: true,
  lowMemory: isPhone, // keep only one model in memory at a time
  haikuScheme: 'epichaiku://',
  corrections: '', // one "heard => correct" pair per line
  customTemplates: [], // [{id, name, sections: [..]}]
  modelsReady: { asr: null, llm: null },
};

export const settings = load();
export const IS_PHONE = isPhone;

function load() {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) || '{}');
    return { ...DEFAULTS, ...saved, modelsReady: { ...DEFAULTS.modelsReady, ...(saved.modelsReady || {}) } };
  } catch {
    return { ...DEFAULTS };
  }
}

export function saveSettings(patch = {}) {
  Object.assign(settings, patch);
  localStorage.setItem(KEY, JSON.stringify(settings));
}

export function resetSettings() {
  localStorage.removeItem(KEY);
  Object.assign(settings, JSON.parse(JSON.stringify(DEFAULTS)));
}
