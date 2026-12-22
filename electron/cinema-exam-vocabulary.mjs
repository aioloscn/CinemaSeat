const TAG_ORDER = ['cet4', 'cet6', 'ielts', 'toefl'];
const TAG_LABELS = {
  ielts: 'IELTS',
  toefl: 'TOEFL',
  cet6: 'CET-6',
  cet4: 'CET-4',
};
const COMMON_WORD_FREQUENCY = 2200;
const MAX_PHRASE_WORDS = 5;
const MIN_WORD_PROBABILITY = 0.45;
const MAX_CONTEXT_LENGTH = 150;
const COMMON_FUNCTION_WORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'been', 'being', 'but', 'by',
  'did', 'do', 'does', 'for', 'from', 'had', 'has', 'have', 'he', 'her',
  'his', 'i', 'in', 'is', 'it', 'my', 'of', 'on', 'or', 'our', 'she',
  'that', 'the', 'their', 'these', 'they', 'this', 'those', 'to', 'was',
  'we', 'were', 'with', 'you', 'your',
]);

function normalizedKey(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[’']/g, "'")
    .match(/[a-z]+(?:'[a-z]+)?/g)
    ?.join(' ') || '';
}

function cleanedTranslation(value) {
  return String(value || '')
    .replace(/\\n/g, '\n')
    .split(/\n+/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, 2)
    .join('；')
    .replace(/\s+/g, ' ')
    .slice(0, 110);
}

function cleanedTags(value) {
  const tags = Array.isArray(value) ? value : [];
  return TAG_ORDER.filter((tag) => tags.includes(tag));
}

function probability(word) {
  const value = Number(word?.probability);
  return Number.isFinite(value) ? value : 1;
}

function wordTokens(words) {
  const tokens = [];
  for (const word of Array.isArray(words) ? words : []) {
    const text = String(word?.word || '').trim();
    const key = normalizedKey(text);
    if (!key || probability(word) < MIN_WORD_PROBABILITY) continue;
    for (const part of key.split(' ')) {
      tokens.push({
        key: part,
        seen: text.replace(/^[\s,.;:!?"()[\]{}]+|[\s,.;:!?"()[\]{}]+$/g, ''),
        probability: probability(word),
      });
    }
  }
  return tokens;
}

function fallbackLemma(key) {
  if (key.length > 5 && key.endsWith('ies')) return `${key.slice(0, -3)}y`;
  if (key.length > 5 && key.endsWith('ing')) {
    const stem = key.slice(0, -3);
    if (stem.length >= 3 && stem.at(-1) === stem.at(-2)) return stem.slice(0, -1);
    return stem;
  }
  if (key.length > 4 && key.endsWith('ied')) return `${key.slice(0, -3)}y`;
  if (key.length > 4 && key.endsWith('ed')) {
    const stem = key.slice(0, -2);
    if (stem.length >= 3 && stem.at(-1) === stem.at(-2)) return stem.slice(0, -1);
    return stem;
  }
  if (key.length > 4 && key.endsWith('es')) return key.slice(0, -2);
  if (key.length > 3 && key.endsWith('s')) return key.slice(0, -1);
  return key;
}

function phraseKey(tokens, start, length) {
  return tokens.slice(start, start + length).map((token) => token.key).join(' ');
}

function contextForTokens(tokens) {
  const text = tokens.map((token) => token.seen || token.key).join(' ');
  return text.length <= MAX_CONTEXT_LENGTH
    ? text
    : `${text.slice(0, MAX_CONTEXT_LENGTH - 1).trimEnd()}…`;
}

function rankMatch(entry, tokenCount) {
  const tags = cleanedTags(entry.tags);
  const frequency = Number(entry.frequency);
  const levelScore = tags.reduce((score, tag) => score + {
    ielts: 26,
    toefl: 22,
    cet6: 18,
    cet4: 8,
  }[tag], 0);
  const rarityScore = Number.isFinite(frequency) && frequency > 0
    ? Math.min(24, Math.log10(frequency + 1) * 5)
    : 12;
  return (tokenCount > 1 ? 100 : 0)
    + levelScore
    + rarityScore
    + Math.min(10, normalizedKey(entry.word).length / 2);
}

export class ExamVocabulary {
  constructor(entries) {
    this.entriesByKey = new Map();
    this.formsByKey = new Map();
    this.prefixKeys = new Set();
    for (const candidate of Array.isArray(entries) ? entries : []) {
      const word = String(candidate?.word || '').trim();
      const key = normalizedKey(word);
      const tags = cleanedTags(candidate?.tags);
      const translation = cleanedTranslation(candidate?.translation);
      if (!key || !tags.length || !translation) continue;
      const wordCount = key.split(' ').length;
      if (wordCount > MAX_PHRASE_WORDS) continue;
      const entry = {
        word,
        key,
        phonetic: String(candidate?.phonetic || '').trim().slice(0, 80),
        translation,
        tags,
        labels: tags.map((tag) => TAG_LABELS[tag]),
        frequency: Number(candidate?.frequency) || 0,
        wordCount,
        forms: Array.isArray(candidate?.forms)
          ? candidate.forms.map((form) => String(form || '').trim()).filter(Boolean)
          : [],
      };
      this.entriesByKey.set(key, entry);
      const parts = key.split(' ');
      for (let index = 1; index <= parts.length; index++) {
        this.prefixKeys.add(parts.slice(0, index).join(' '));
      }
      for (const form of Array.isArray(candidate?.forms) ? candidate.forms : []) {
        const formKey = normalizedKey(form);
        if (formKey && formKey !== key && !this.formsByKey.has(formKey)) {
          this.formsByKey.set(formKey, entry);
        }
      }
    }
  }

  get size() {
    return this.entriesByKey.size;
  }

  preferredEntry(key) {
    const direct = this.entriesByKey.get(key);
    const form = this.formsByKey.get(key);
    if (!direct) return form || null;
    if (!form) return direct;
    const directFrequency = Number(direct.frequency) || Number.POSITIVE_INFINITY;
    const formFrequency = Number(form.frequency) || Number.POSITIVE_INFINITY;
    return directFrequency <= formFrequency ? direct : form;
  }

  lookup(key) {
    let entry = this.preferredEntry(key);
    if (entry) return entry;
    const lemma = fallbackLemma(key);
    if (lemma === key) return null;
    entry = this.preferredEntry(lemma);
    return entry || null;
  }

  matchAsrWords(words, { maxItems = 3, transcript = '' } = {}) {
    const tokens = wordTokens(words);
    if (!tokens.length) return [];
    const canonicalTokens = tokens.map((token) => ({
      ...token,
      canonical: this.lookup(token.key)?.key || fallbackLemma(token.key),
    }));
    const matches = [];
    const covered = new Set();

    for (let start = 0; start < tokens.length; start++) {
      if (covered.has(start)) continue;
      let originalPrefix = '';
      let canonicalPrefix = '';
      let best = null;
      for (let length = 1; length <= MAX_PHRASE_WORDS && start + length <= tokens.length; length++) {
        const originalKey = tokens[start + length - 1].key;
        const canonicalKey = canonicalTokens[start + length - 1].canonical;
        originalPrefix = originalPrefix ? `${originalPrefix} ${originalKey}` : originalKey;
        canonicalPrefix = canonicalPrefix
          ? `${canonicalPrefix} ${canonicalKey}` : canonicalKey;
        if (!this.prefixKeys.has(originalPrefix)
          && !this.prefixKeys.has(canonicalPrefix)) break;
        const entry = length > 1
          ? this.entriesByKey.get(originalPrefix)
            || this.entriesByKey.get(canonicalPrefix)
          : null;
        if (entry) best = { entry, length };
      }
      if (best) {
        for (let index = start; index < start + best.length; index++) covered.add(index);
        matches.push({
          ...best.entry,
          tokenCount: best.length,
          seen: phraseKey(tokens, start, best.length),
        });
        start += best.length - 1;
        continue;
      }
      const entry = this.lookup(tokens[start].key);
      if (!entry) continue;
      if (COMMON_FUNCTION_WORDS.has(tokens[start].key)) continue;
      if (entry.wordCount === 1
        && entry.frequency > 0
        && entry.frequency < COMMON_WORD_FREQUENCY) continue;
      matches.push({
        ...entry,
        tokenCount: 1,
        seen: tokens[start].seen || tokens[start].key,
      });
    }

    const seen = new Set();
    return matches
      .sort((left, right) => rankMatch(right, right.tokenCount) - rankMatch(left, left.tokenCount))
      .filter((entry) => {
        if (seen.has(entry.key)) return false;
        seen.add(entry.key);
        return true;
      })
      .slice(0, Math.max(0, Math.trunc(Number(maxItems)) || 0))
      .map((entry) => ({
        word: entry.word,
        seen: entry.seen,
        phonetic: entry.phonetic,
        translation: entry.translation,
        tags: entry.tags,
        labels: entry.labels,
        phrase: entry.wordCount > 1,
        context: String(transcript || contextForTokens(tokens)).slice(0, MAX_CONTEXT_LENGTH),
      }));
  }
}

export function vocabularyStatus(vocabulary) {
  return vocabulary?.size || 0;
}
