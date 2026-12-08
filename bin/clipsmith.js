#!/usr/bin/env node
import { existsSync, statSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { probe, pickHighlights, renderClip, setup, toSentences, toSrt, transcribe, parseTranscript } from '../src/index.js';
import { formatTime, parseTime } from '../src/transcript.js';

const HELP = `clipsmith: short clips from long videos, on your own computer.

  clipsmith auto <video>          transcribe, pick the best moments and render them
  clipsmith transcribe <video>    write <name>.srt and <name>.words.json
  clipsmith highlights <video>    list the best moments and write <name>.clips.json
  clipsmith render <video>        render one range (--start, --end) or a plan (--plan)
  clipsmith setup                 download the speech model now

Choosing:   --count 3  --min 20  --max 60  --transcript file.srt|.json
Picture:    --format 9:16|4:5|1:1|16:9|source  --fit blur|crop  --focus 0..1
Captions:   --no-captions  --no-highlight  --upper
Editing:    --cut-silences  --cut-fillers  --lang en|es  --no-loudness
Output:     --out <folder> (default: clips)  --force`;

function parse(argv) {
  const text = { type: 'string' };
  const flag = { type: 'boolean' };
  return parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      help: { ...flag, short: 'h' }, count: text, min: text, max: text, transcript: text, start: text, end: text, plan: text,
      format: text, fit: text, focus: text, lang: text, out: { ...text, short: 'o' },
      'no-captions': flag, 'no-highlight': flag, upper: flag, 'cut-silences': flag, 'cut-fillers': flag, 'no-loudness': flag, force: flag,
    },
  });
}

function number(value, fallback, name) {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (value.trim() === '' || !Number.isFinite(parsed)) throw new Error(`--${name} needs a number, not "${value}"`);
  return parsed;
}

const log = (message) => process.stderr.write(`${message}\n`);

async function main(argv) {
  const { values, positionals } = parse(argv);
  const [command, input, extra] = positionals;
  if (values.help || !command) return void console.log(HELP);
  if (command === 'setup') return void console.log(await setup({ log }));
  if (!['auto', 'transcribe', 'highlights', 'render'].includes(command)) throw new Error(`unknown command: ${command} (see --help)`);
  if (!input) throw new Error(`give the video or audio file: clipsmith ${command} <file>`);
  if (extra) throw new Error(`one file at a time (also got "${extra}"; quote paths with spaces)`);
  if (!existsSync(input) || !statSync(input).isFile()) throw new Error(`file not found: ${input}`);

  const out = values.out || 'clips';
  const name = basename(input, extname(input));
  const wordsFile = join(out, `${name}.words.json`);

  // The saved transcript counts only if it was made from this same file.
  const size = statSync(input).size;
  async function saved() {
    if (!existsSync(wordsFile)) return null;
    try {
      return JSON.parse(await readFile(wordsFile, 'utf8')).size === size ? wordsFile : null;
    } catch {
      return null;
    }
  }

  // A transcript given, one saved by an earlier run, or a new one.
  async function loadWords({ required = true } = {}) {
    const file = values.transcript || (await saved());
    if (file) {
      if (!existsSync(file)) throw new Error(`file not found: ${file}`);
      if (!values.transcript) log(`Using the transcript saved in ${file}`);
      return parseTranscript(await readFile(file, 'utf8'));
    }
    if (!required) return { words: [], exact: true };
    if (!(await probe(input)).audio) throw new Error('this file has no sound: give a transcript with --transcript');
    const words = await transcribe(input, { log });
    if (!words.length) throw new Error('no speech was recognised');
    await mkdir(out, { recursive: true });
    await writeFile(wordsFile, JSON.stringify({ size, words }, null, 1));
    return { words, exact: true };
  }

  const options = {
    format: values.format, fit: values.fit, focus: number(values.focus, undefined, 'focus'), lang: values.lang,
    captions: !values['no-captions'], highlight: !values['no-highlight'], upper: values.upper, loudness: !values['no-loudness'],
    cutSilences: values['cut-silences'], cutFillers: values['cut-fillers'], force: values.force,
  };
  const choice = { count: number(values.count, 3, 'count'), min: number(values.min, 20, 'min'), max: number(values.max, 60, 'max') };

  if (command === 'transcribe') {
    const srt = join(out, `${name}.srt`);
    if (existsSync(srt) && !values.force) throw new Error(`${srt} already exists (use --force to replace it)`);
    const { words } = await loadWords();
    await mkdir(out, { recursive: true });
    await writeFile(srt, toSrt(words));
    return void console.log(srt);
  }

  async function renderAll(clips, transcript) {
    const info = await probe(input);
    for (const [index, clip] of clips.entries()) {
      const label = clips.length > 1 || command === 'auto' ? `${name}-${index + 1}` : `${name}-clip`;
      const result = await renderClip(input, join(out, `${label}${info.video ? '.mp4' : '.m4a'}`), { ...options, ...clip, ...transcript });
      const saved = result.removed > 0.2 ? `, ${result.removed.toFixed(1)} s removed` : '';
      console.log(`${result.output}  (${result.duration.toFixed(1)} s${saved})${clip.title ? `  ${clip.title}` : ''}`);
    }
  }

  if (command === 'render') {
    let clips = [{ start: values.start ? parseTime(values.start) : 0, end: values.end ? parseTime(values.end) : undefined }];
    if (values.plan) {
      if (values.start || values.end) throw new Error('use --plan or --start/--end, not both');
      let data;
      try {
        data = JSON.parse(await readFile(values.plan, 'utf8'));
      } catch (error) {
        throw new Error(`cannot read the plan: ${error.message}`);
      }
      const list = Array.isArray(data) ? data : data.clips;
      if (!Array.isArray(list) || !list.length) throw new Error('the plan needs a "clips" list');
      clips = list.map((c) => ({ start: parseTime(c?.start), end: parseTime(c?.end), title: c.title }));
    }
    const transcript = await loadWords({ required: Boolean(values['cut-fillers']) });
    if (!transcript.words.length && options.captions) log('No transcript: rendering without captions (give one with --transcript).');
    return renderAll(clips, transcript);
  }

  const transcript = await loadWords();
  const clips = pickHighlights(toSentences(transcript.words), choice);
  if (!clips.length) throw new Error(`no run of whole sentences lasts between ${choice.min} and ${choice.max} s: change --min or --max`);
  await mkdir(out, { recursive: true });
  await writeFile(join(out, `${name}.clips.json`), JSON.stringify({ clips }, null, 2));
  for (const [i, c] of clips.entries()) {
    console.log(`${i + 1}. ${formatTime(c.start, '.')} - ${formatTime(c.end, '.')}  score ${c.score}  ${c.title}\n   ${c.reasons.join(', ')}`);
  }
  if (command === 'auto') await renderAll(clips, transcript);
}

main(process.argv.slice(2)).catch((error) => {
  console.error(`error: ${error.message}`);
  process.exitCode = 1;
});
