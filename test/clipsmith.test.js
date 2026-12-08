import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { chunkPlan, setup, transcribe } from '../src/asr.js';
import { parseSilences, probe, run } from '../src/media.js';
import { pickHighlights } from '../src/pick.js';
import { filterGraph, isFiller, keepFrames, renderClip, retime, toAss } from '../src/render.js';
import { parseTime, parseTranscript, toSentences, tokensToWords } from '../src/transcript.js';

const CLI = fileURLToPath(new URL('../bin/clipsmith.js', import.meta.url));
const cli = (cwd, ...args) => promisify(execFile)(process.execPath, [CLI, ...args], { cwd });
const word = (start, end, text) => ({ start, end, text });

test('reads SRT, VTT and JSON, and says whether word times are exact', () => {
  const srt = parseTranscript('﻿1\r\n00:00:01,000 --> 00:00:03,000\r\n<i>Hola</i> mundo\r\n');
  assert.deepEqual(srt.words.map((w) => w.text), ['Hola', 'mundo']);
  assert.equal(srt.exact, false);
  assert.equal(srt.words.at(-1).end, 3);
  assert.equal(parseTranscript('WEBVTT\n\n00:02.500 --> 00:04.000\nhi there').words[0].start, 2.5);
  const json = parseTranscript(JSON.stringify({ segments: [{ words: [{ word: ' yes', start: 0, end: 1 }] }] }));
  assert.deepEqual([json.words[0].text, json.exact], ['yes', true]);
  for (const bad of ['', 'just text', '{"words": 3}', '[{"text": "a"}]', '{']) assert.throws(() => parseTranscript(bad));
  assert.equal(parseTime('1:02:03,5'), 3723.5);
  assert.throws(() => parseTime('soon'));
});

test('joins model tokens into words with punctuation in place', () => {
  const tokens = [' ¿', 'C', 'ómo', ' es', 'tá', 's', ' ?', ' I', ' don', "'", 't', ' pay', ' $', '5', ' ▁', '.', ' ', 'ok'];
  const result = tokensToWords({ tokens, timestamps: tokens.map((_, i) => i) }, 10);
  assert.deepEqual(result.map((w) => w.text), ['¿Cómo', 'estás?', 'I', "don't", 'pay', '$5.', 'ok']);
  assert.equal(result[0].start, 10);
  assert.ok(result.every((w, i) => w.end >= w.start && (!result[i + 1] || w.end <= result[i + 1].start)));
});

test('picks whole sentences, prefers a hook and never overlaps', () => {
  const say = (from, text) => text.split(' ').map((t, i) => word(from + i * 0.4, from + i * 0.4 + 0.35, t));
  const words = [
    ...say(0, 'And then we went to the other place with them again.'),
    ...say(12, 'Why do 9 of 10 launches fail so badly every single time?'),
    ...say(18, 'Because nobody asked a real person before building the whole thing.'),
  ];
  const [best, second] = pickHighlights(toSentences(words), { count: 2, min: 4, max: 14 });
  assert.equal(best.title, 'Why do 9 of 10 launches fail so badly every single time?');
  assert.ok(best.reasons.some((r) => r.includes('hook')));
  assert.ok(best.score > second.score);
  assert.ok(second.end <= best.start || second.start >= best.end);
  assert.equal(pickHighlights(toSentences(words.slice(0, 3)), { min: 30, max: 60 }).length, 1);
  assert.throws(() => pickHighlights([], { min: 9, max: 3 }));
});

test('cuts on whole frames and moves the captions with them', () => {
  const keep = keepFrames(10, [[2, 4], [3, 5], [9.5, 20]]);
  assert.deepEqual(keep, [[0, 60], [150, 285]]);
  const moved = retime([word(1, 1.5, 'a'), word(3, 3.4, 'gone'), word(6, 6.5, 'b')], keep);
  assert.deepEqual(moved.map((w) => [w.text, w.start, w.end]), [['a', 1, 1.5], ['b', 3, 3.5]]);
  assert.deepEqual(keepFrames(1, [[0, 5]]), []);
  assert.deepEqual(parseSilences('silence_start: -0.01\nsilence_end: 2 | x\nsilence_start: 8', 10), [[0, 2], [8, 10]]);
});

test('removes only sounds that are not words in that language', () => {
  assert.ok(isFiller('Uhm,') && isFiller('um', 'en') && isFiller('eh', 'es'));
  assert.ok(!isFiller('um') && !isFiller('em', 'de') && !isFiller('er', 'de') && !isFiller('este', 'es'));
});

test('captions highlight each word and cannot break the subtitle format', () => {
  const ass = toAss([word(0, 0.5, '{x}'), word(0.5, 1, 'a\\N')], [1080, 1920], { upper: true });
  assert.equal(ass.match(/^Dialogue:/gm).length, 2);
  assert.ok(ass.includes('(X)') && ass.includes('A/N') && ass.includes('0:00:00.50'));
});

test('long audio is split at silences into short pieces without gaps', () => {
  const chunks = chunkPlan(100, [[26, 27], [50, 51]], 28);
  assert.equal(chunks[0][1], 26.5);
  assert.ok(chunks.every(([a, b], i) => b - a <= 28 && (i === 0 || a === chunks[i - 1][1])));
  assert.equal(chunks.at(-1)[1], 100);
});

test('the filter graph only selects frames when something is cut', () => {
  const base = { video: true, audio: true, size: [1080, 1920], keep: [[0, 30]], captions: true };
  assert.ok(!filterGraph({ ...base, cut: false }).includes('select'));
  assert.match(filterGraph({ ...base, cut: true }), /select='between\(n\\,0\\,29\)'.*\[1:a:0\]/s);
});

// The rest runs FFmpeg on a generated video.
let dir;
before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'clipsmith test '));
  await run('ffmpeg', [
    '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=25:duration=24',
    '-f', 'lavfi', '-i', "sine=frequency=300:duration=24,volume='if(between(t,5,8),0,0.5)':eval=frame",
    '-shortest', '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', join(dir, 'talk.mp4'),
  ]);
  await writeFile(join(dir, 'talk.srt'), `1
00:00:00,500 --> 00:00:04,500
How do you test a video tool without a video?

2
00:00:08,500 --> 00:00:23,000
You make one with ffmpeg and you check every single result it writes.
`);
});
after(() => rm(dir, { recursive: true, force: true }));

test('renders a vertical clip without the silence, with subtitles and thumbnail', async () => {
  const input = join(dir, 'talk.mp4');
  const original = await readFile(input);
  const { words } = parseTranscript(await readFile(join(dir, 'talk.srt'), 'utf8'));
  const out = join(dir, 'out', 'clip.mp4');
  const result = await renderClip(input, out, { start: 0, end: 12, words, exact: false, cutSilences: true });
  assert.ok(result.removed > 2 && result.removed < 3.2, String(result.removed));
  // Picture and sound were cut by the same amount.
  const lengths = (await run('ffprobe', ['-v', 'error', '-show_entries', 'stream=duration', '-of', 'csv=p=0', out])).stdout.trim().split(/\s+/).map(Number);
  assert.ok(lengths.length === 2 && Math.abs(lengths[0] - lengths[1]) < 0.1, `picture and sound last ${lengths}`);
  const info = await probe(out);
  assert.deepEqual(info.video, { width: 1080, height: 1920 });
  assert.ok(info.audio);
  assert.ok(existsSync(join(dir, 'out', 'clip.jpg')));
  assert.match(await readFile(join(dir, 'out', 'clip.srt'), 'utf8'), /How do you test/);
  await assert.rejects(renderClip(input, out, {}), /already exists/);
  await assert.rejects(renderClip(input, input, { force: true }), /original/);
  await assert.rejects(renderClip(input, join(dir, 'f.mp4'), { words, exact: false, cutFillers: true }), /word times/);
  await assert.rejects(renderClip(input, join(dir, 'f.mp4'), { start: 90 }), /bad range/);
  assert.deepEqual(await readFile(input), original);
});

test('a word that mostly belongs to the sentence before is left out', async () => {
  const out = join(dir, 'edge.mp4');
  await renderClip(join(dir, 'talk.mp4'), out, { start: 1, end: 3, words: [word(0.4, 1.1, 'before'), word(1.2, 1.8, 'inside')] });
  const srt = await readFile(join(dir, 'edge.srt'), 'utf8');
  assert.ok(srt.includes('inside') && !srt.includes('before'));
});

test('crops to square, and handles audio-only files', async () => {
  const square = join(dir, 'square.mp4');
  await renderClip(join(dir, 'talk.mp4'), square, { end: 2, format: '1:1', fit: 'crop', focus: 1, captions: false });
  assert.deepEqual((await probe(square)).video, { width: 1080, height: 1080 });
  await run('ffmpeg', ['-v', 'error', '-i', join(dir, 'talk.mp4'), '-vn', '-t', '4', join(dir, 'voice.wav')]);
  await renderClip(join(dir, 'voice.wav'), join(dir, 'voice.m4a'), {});
  assert.equal((await probe(join(dir, 'voice.m4a'))).video, null);
});

test('command line: auto from subtitles, plan rendering and one-line errors', async () => {
  const { stdout } = await cli(dir, 'auto', 'talk.mp4', '--transcript', 'talk.srt', '--count', '1', '--min', '3', '--max', '12', '-o', 'auto');
  assert.match(stdout, /score \d+/);
  assert.ok(existsSync(join(dir, 'auto', 'talk-1.mp4')));
  const plan = JSON.parse(await readFile(join(dir, 'auto', 'talk.clips.json'), 'utf8'));
  assert.equal(plan.clips.length, 1);
  await writeFile(join(dir, 'plan.json'), JSON.stringify({ clips: [{ start: '0:01', end: 3 }, { start: 9, end: '12' }] }));
  await cli(dir, 'render', 'talk.mp4', '--plan', 'plan.json', '-o', 'planned');
  assert.ok(existsSync(join(dir, 'planned', 'talk-1.mp4')) && existsSync(join(dir, 'planned', 'talk-2.mp4')));
  for (const args of [['auto'], ['auto', 'no.mp4'], ['fly', 'talk.mp4'], ['render', 'talk.mp4', '--focus', 'left'], ['render', 'talk.mp4', '--bogus']]) {
    await assert.rejects(cli(dir, ...args), (error) => error.stderr.startsWith('error: ') && error.stderr.trim().split('\n').length <= 2);
  }
});

test('transcribes with the given recogniser and reuses only a matching saved transcript', async () => {
  const words = await transcribe(join(dir, 'talk.mp4'), { decode: () => ({ tokens: [' hi'], timestamps: [1] }) });
  assert.ok(words.length >= 1 && words[0].text === 'hi');
  const saved = join(dir, 'reuse', 'talk.words.json');
  const size = (await readFile(join(dir, 'talk.mp4'))).length;
  await cli(dir, 'transcribe', 'talk.mp4', '--transcript', 'talk.srt', '-o', 'reuse');
  await writeFile(saved, JSON.stringify({ size, words: [word(1, 2, 'remembered')] }));
  const again = await cli(dir, 'transcribe', 'talk.mp4', '-o', 'reuse', '--force');
  assert.match(again.stderr, /saved/);
  assert.match(await readFile(join(dir, 'reuse', 'talk.srt'), 'utf8'), /remembered/);
});

test('a model with the wrong checksum is refused and nothing is left behind', async () => {
  const home = join(dir, 'home');
  const model = { name: 'm', url: 'data:application/octet-stream,not-the-model', sha256: '0'.repeat(64) };
  await assert.rejects(setup({ home, model }), /checksum/);
  assert.ok(!existsSync(join(home, 'm')));
});
