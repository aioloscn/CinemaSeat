import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const EXAM_TAGS = new Set(['cet4', 'cet6', 'ielts', 'toefl']);
const TAG_ORDER = ['cet4', 'cet6', 'ielts', 'toefl'];

function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let index = 0; index < text.length; index++) {
    const character = text[index];
    if (quoted) {
      if (character === '"' && text[index + 1] === '"') {
        field += '"';
        index += 1;
      } else if (character === '"') {
        quoted = false;
      } else {
        field += character;
      }
      continue;
    }
    if (character === '"') {
      quoted = true;
    } else if (character === ',') {
      row.push(field);
      field = '';
    } else if (character === '\n') {
      row.push(field.replace(/\r$/, ''));
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += character;
    }
  }
  if (field || row.length) {
    row.push(field.replace(/\r$/, ''));
    rows.push(row);
  }
  return rows;
}

function normalizedWord(value) {
  return String(value || '')
    .trim()
    .replace(/\s+/g, ' ')
    .match(/[A-Za-z][A-Za-z' -]*/)?.[0]
    ?.trim()
    .replace(/\s+/g, ' ') || '';
}

function normalizedKey(value) {
  return normalizedWord(value)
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

function numericFrequency(bnc, frequency) {
  const values = [Number(bnc), Number(frequency)]
    .filter((value) => Number.isFinite(value) && value > 0);
  return values.length ? Math.min(...values) : 0;
}

function formsFromExchange(exchange) {
  return String(exchange || '')
    .split('/')
    .map((part) => part.slice(part.indexOf(':') + 1).trim())
    .filter((form) => form && /^[A-Za-z][A-Za-z' -]*$/.test(form));
}

const projectRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const sourcePath = resolve(process.argv[2] || '');
const outputPath = resolve(
  process.argv[3] || join(projectRoot, 'data', 'exam-vocabulary.json'),
);
if (!process.argv[2]) {
  console.error('Usage: node tools/build-exam-vocabulary.mjs <ecdict.csv> [output.json]');
  process.exit(1);
}

const rows = parseCsv(await readFile(sourcePath, 'utf8'));
const header = new Map(rows.shift().map((name, index) => [name.trim(), index]));
const required = ['word', 'phonetic', 'translation', 'tag', 'bnc', 'frq', 'exchange'];
for (const column of required) {
  if (!header.has(column)) throw new Error(`ECDICT CSV is missing column: ${column}`);
}

const entries = new Map();
for (const row of rows) {
  const tags = TAG_ORDER.filter((tag) => (
    String(row[header.get('tag')] || '').split(/\s+/).includes(tag)
  ));
  if (!tags.length) continue;
  const word = normalizedWord(row[header.get('word')]);
  const key = normalizedKey(word);
  const translation = cleanedTranslation(row[header.get('translation')]);
  if (!key || !translation || key.split(' ').length > 5) continue;
  const forms = formsFromExchange(row[header.get('exchange')])
    .map(normalizedWord)
    .filter((form, index, list) => form && list.indexOf(form) === index);
  const next = {
    word,
    phonetic: String(row[header.get('phonetic')] || '').trim().slice(0, 80),
    translation,
    tags,
    frequency: numericFrequency(
      row[header.get('bnc')],
      row[header.get('frq')],
    ),
    forms,
  };
  const existing = entries.get(key);
  if (!existing) {
    entries.set(key, next);
    continue;
  }
  existing.tags = TAG_ORDER.filter((tag) => existing.tags.includes(tag) || tags.includes(tag));
  existing.forms = [...new Set([...existing.forms, ...forms])];
  if (!existing.phonetic && next.phonetic) existing.phonetic = next.phonetic;
  if (!existing.frequency || (next.frequency && next.frequency < existing.frequency)) {
    existing.frequency = next.frequency;
  }
  if (next.translation.length > existing.translation.length) {
    existing.translation = next.translation;
  }
}

const phrasePath = join(projectRoot, 'data', 'exam-phrases.json');
const curatedPhrases = JSON.parse(await readFile(phrasePath, 'utf8'));
for (const phrase of curatedPhrases) {
  const word = normalizedWord(phrase.word);
  const key = normalizedKey(word);
  if (!key || key.split(' ').length < 2 || entries.has(key)) continue;
  entries.set(key, {
    word,
    phonetic: '',
    translation: cleanedTranslation(phrase.translation),
    tags: TAG_ORDER.filter((tag) => phrase.tags?.includes(tag)),
    frequency: 0,
    forms: [],
  });
}
const output = [...entries.values()]
  .sort((left, right) => left.word.localeCompare(right.word, 'en'));
await writeFile(outputPath, `${JSON.stringify(output)}\n`, 'utf8');
console.log(JSON.stringify({
  sourcePath,
  outputPath,
  entries: output.length,
  phrases: output.filter((entry) => entry.word.includes(' ')).length,
}, null, 2));
