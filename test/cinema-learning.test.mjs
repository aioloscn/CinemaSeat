import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { ExamVocabulary } from '../electron/cinema-exam-vocabulary.mjs';
import {
  acceptableWhisperSegments,
  pcm16ToWave,
  resamplePcm16,
  waveChunkFromPayload,
  whisperTranscript,
  whisperWords,
} from '../electron/cinema-asr-service.mjs';
import {
  qwenContextKey,
  qwenVocabularyEntry,
  validatedQwenItems,
} from '../electron/cinema-qwen-lexicon.mjs';

function tone({ sampleRate = 16_000, seconds = 3, frequency = 440 } = {}) {
  const samples = new Int16Array(Math.round(sampleRate * seconds));
  for (let index = 0; index < samples.length; index++) {
    samples[index] = Math.round(
      Math.sin(2 * Math.PI * frequency * index / sampleRate) * 9000,
    );
  }
  return samples;
}

test('PCM chunks become valid 16-bit mono WAV files', () => {
  const samples = tone();
  const chunk = waveChunkFromPayload({
    sampleRate: 16_000,
    channels: 1,
    pcm: samples.buffer,
  });
  assert.equal(chunk.ok, true);
  assert.equal(chunk.wav.subarray(0, 4).toString('ascii'), 'RIFF');
  assert.equal(chunk.wav.subarray(8, 12).toString('ascii'), 'WAVE');
  assert.equal(chunk.wav.readUInt16LE(22), 1);
  assert.equal(chunk.wav.readUInt32LE(24), 16_000);
  assert.equal(chunk.wav.readUInt16LE(34), 16);
  assert.equal(chunk.wav.length, 44 + samples.length * 2);
});

test('resampling keeps a predictable duration at Whisper input rate', () => {
  const source = tone({ sampleRate: 48_000, seconds: 4 });
  const resampled = resamplePcm16(source, 48_000);
  assert.equal(resampled.length, 64_000);
  const wave = pcm16ToWave(resampled);
  assert.equal(wave.readUInt32LE(40), 128_000);
});

test('quiet chunks are skipped before reaching Whisper', () => {
  const silent = new Int16Array(16_000 * 4);
  const result = waveChunkFromPayload({
    sampleRate: 16_000,
    channels: 1,
    pcm: silent.buffer,
  });
  assert.equal(result.ok, false);
  assert.equal(result.silent, true);
});

test('Whisper segments with confident words keep timestamps and reject hallucination', () => {
  const result = {
    segments: [
      {
        text: 'Take into account the consequences.',
        start: 1,
        end: 4,
        no_speech_prob: 0.01,
        avg_logprob: -0.1,
        words: [
          { word: ' Take', start: 0.1, end: 0.3, probability: 0.98 },
          { word: ' into', start: 0.3, end: 0.5, probability: 0.97 },
          { word: ' account', start: 0.5, end: 1.2, probability: 0.95 },
        ],
      },
      {
        text: 'Thank you for watching.',
        start: 4,
        end: 7,
        no_speech_prob: 0.91,
        avg_logprob: -1.2,
        words: [],
      },
    ],
  };
  assert.equal(acceptableWhisperSegments(result).length, 1);
  assert.deepEqual(
    whisperWords(result).map((word) => [word.word, word.start]),
    [
      ['Take', 1.1],
      ['into', 1.3],
      ['account', 1.5],
    ],
  );
  assert.equal(whisperTranscript(result), 'Take into account the consequences.');
});

test('exam vocabulary matches inflected phrases and maps words to lemmas', async () => {
  const entries = JSON.parse(
    await readFile(new URL('../data/exam-vocabulary.json', import.meta.url), 'utf8'),
  );
  const vocabulary = new ExamVocabulary(entries);
  assert.ok(vocabulary.size > 5000);
  const matches = vocabulary.matchAsrWords([
    { word: 'I', probability: 1 },
    { word: 'am', probability: 1 },
    { word: 'committed', probability: 0.92 },
    { word: 'to', probability: 1 },
    { word: 'taking', probability: 0.88 },
    { word: 'into', probability: 0.95 },
    { word: 'account', probability: 0.96 },
    { word: 'the', probability: 1 },
    { word: 'consequences', probability: 0.9 },
    { word: 'and', probability: 1 },
    { word: 'reluctant', probability: 0.91 },
  ], {
    transcript: 'I am committed to taking into account the consequences and reluctant.',
    maxItems: 4,
  });
  assert.deepEqual(matches.map((entry) => entry.word), [
    'take into account',
    'reluctant',
  ]);
  assert.equal(matches[0].seen, 'taking into account');
  assert.ok(matches.every((entry) => entry.word !== 'I'));
  assert.ok(matches.every((entry) => entry.word !== 'consequence'));
  assert.deepEqual(
    vocabulary.lookup('reluctant')?.labels,
    ['CET-4', 'CET-6', 'IELTS', 'TOEFL'],
  );
});

test('Qwen vocabulary output must occur verbatim and can enter the movie vocabulary', () => {
  const segments = [{
    start: 0,
    end: 12,
    text: 'We have to come to terms with the reluctant witness, disclose the evidence and stop withholding it.',
  }];
  const items = validatedQwenItems({
    items: [
      {
        term: 'come to terms with',
        kind: 'phrase',
        definition_zh: '接受；与……和解',
        phonetic: 'kʌm tə tɜːmz wɪð',
        levels: ['IELTS', 'TOEFL'],
        importance: 3,
      },
      {
        term: 'take ... at face value',
        kind: 'phrase',
        definition_zh: '不加怀疑地接受',
        phonetic: 'teɪk æt feɪs ˈvæljuː',
        levels: ['IELTS'],
        importance: 0.9,
      },
      {
        term: 'disclose',
        kind: 'word',
        definition_zh: '揭露；披露',
        phonetic: 'dɪsˈkləʊz',
        levels: ['CET-6', 'TOEFL'],
        importance: 0.8,
      },
      {
        term: 'withholding it',
        kind: 'phrase',
        definition_zh: '隐瞒它',
        phonetic: 'wɪðˈhəʊldɪŋ ɪt',
        levels: ['CET-6'],
        importance: 0.9,
      },
    ],
  }, segments);
  assert.deepEqual(items.map((item) => item.term), [
    'come to terms with',
    'disclose',
  ]);
  assert.equal(items[0].importance, 1);
  const vocabulary = new ExamVocabulary(items.map(qwenVocabularyEntry));
  const matches = vocabulary.matchAsrWords([
    { word: 'come', probability: 1 },
    { word: 'to', probability: 1 },
    { word: 'terms', probability: 1 },
    { word: 'with', probability: 1 },
  ], { transcript: segments[0].text });
  assert.equal(matches[0].word, 'come to terms with');
  assert.equal(matches[0].labels[0], 'IELTS');
  assert.equal(matches[0].phonetic, 'kʌm tə tɜːmz wɪð');
  assert.deepEqual(matches[0].labels, ['IELTS', 'TOEFL']);
});

test('Qwen movie cache keys separate titles and episode metadata', () => {
  const first = qwenContextKey({
    title: 'Sample Movie',
    keywords: ['legal'],
    bvid: 'BV1',
  });
  const second = qwenContextKey({
    title: 'Sample Movie',
    keywords: ['legal'],
    bvid: 'BV2',
  });
  assert.notEqual(first, second);
});
