import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CinemaQwenLexicon,
  defaultQwenConfig,
} from '../electron/cinema-qwen-lexicon.mjs';

const dataRoot = await mkdtemp(join(tmpdir(), 'cinema-qwen-qa-'));
let resolveEntries;
const entriesReceived = new Promise((resolve) => {
  resolveEntries = resolve;
});

const lexicon = new CinemaQwenLexicon({
  ...defaultQwenConfig(),
  dataRoot,
  onStatus: (status) => {
    console.log('status', status.state, status.message);
  },
  onEntries: (payload) => {
    if (payload.announce) resolveEntries(payload);
  },
});

try {
  await lexicon.init();
  await lexicon.setPlaybackContext({
    playbackId: 1,
    title: 'The Last Verdict',
    keywords: ['courtroom', 'legal drama', 'evidence'],
    platform: 'local',
    localPath: 'D:\\Videos\\The.Last.Verdict.mp4',
  });
  lexicon.addTranscript([
    {
      start: 0,
      end: 35,
      text: 'You cannot take his testimony at face value. The witness has changed his story twice, and the defense will challenge every detail before the hearing begins.',
    },
    {
      start: 35,
      end: 70,
      text: 'We need to take every contradiction into account before the jury reaches a verdict. Review the timeline, compare the phone records and question why the security camera was switched off.',
    },
    {
      start: 70,
      end: 105,
      text: 'The prosecution is reluctant to disclose the evidence. They claim the file contains private information, but the court has already ordered them to provide a complete copy.',
    },
    {
      start: 105,
      end: 145,
      text: 'We still have to come to terms with what happened and protect the witness. The truth may damage several reputations, but withholding it would make the trial meaningless.',
    },
  ]);

  let timeout = 0;
  const result = await Promise.race([
    entriesReceived,
    new Promise((_, reject) => {
      timeout = setTimeout(
        () => reject(new Error('Timed out waiting for Qwen vocabulary')),
        240_000,
      );
    }),
  ]);
  clearTimeout(timeout);
  console.log(JSON.stringify({
    dataRoot,
    entries: result.entries,
    status: lexicon.snapshot(),
  }, null, 2));
} finally {
  await lexicon.stop();
}
