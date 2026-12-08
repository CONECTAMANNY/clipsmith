// End to end with the real speech model: synthetic speech in, captioned clip out.
// Usage: node scripts/speech-check.js <voz-local command file>
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRecognizer, setup } from '../src/asr.js';
import { tokensToWords } from '../src/transcript.js';

const voice = resolve(process.argv[2]);
const clipsmith = fileURLToPath(new URL('../bin/clipsmith.js', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'speech '));
const node = (script, ...args) => execFileSync(process.execPath, [script, ...args], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
const ffmpeg = (...args) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...args], { cwd: dir });
const plain = (text) => text.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '');

const cases = [
  {
    name: 'english', voice: 'en-us-female',
    text: 'How do you plan a good garden? First you measure the ground. Then you choose plants that like your weather. Water them every morning, and wait for spring. The best gardens grow slowly, with a little work every single week.',
    expect: ['garden', 'measure', 'plants', 'weather', 'morning', 'spring'],
  },
  {
    name: 'spanish', voice: 'es-es',
    text: '¿Cómo se prepara una buena paella? Primero se calienta el aceite. Después se añade el arroz y el caldo caliente. Hay que esperar veinte minutos sin remover. La paciencia es el secreto de una comida estupenda para toda la familia.',
    expect: ['paella', 'aceite', 'arroz', 'caldo', 'minutos', 'familia'],
  },
];

for (const c of cases) {
  writeFileSync(join(dir, `${c.name}.txt`), c.text);
  node(voice, '-f', `${c.name}.txt`, '-v', c.voice, '--pause', '0.8', '-o', `${c.name}.wav`);
  ffmpeg('-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=25', '-i', `${c.name}.wav`, '-shortest', '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', `${c.name}.mp4`);
  const listing = node(clipsmith, 'auto', `${c.name}.mp4`, '--count', '1', '--min', '5', '--max', '30', '--cut-silences');
  console.log(listing);
  const { words } = JSON.parse(readFileSync(join(dir, 'clips', `${c.name}.words.json`), 'utf8'));
  const heard = plain(words.map((w) => w.text).join(' '));
  console.log(`heard: ${words.map((w) => w.text).join(' ')}`);
  const found = c.expect.filter((word) => heard.includes(word));
  assert.ok(found.length >= c.expect.length - 1, `only recognised ${found.join(', ')} in ${c.name}`);
  const seconds = Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', join(dir, `${c.name}.mp4`)]));
  assert.ok(words.every((w, i) => w.end >= w.start && w.end <= seconds + 0.5 && (!i || w.start >= words[i - 1].start)), 'word times are out of order or out of range');
  assert.ok(words.at(-1).end > seconds * 0.8, 'the end of the recording was not transcribed');
  assert.ok(existsSync(join(dir, 'clips', `${c.name}-1.mp4`)));
}

// Joining the model's tokens into words must not lose or add a single character.
const decode = createRecognizer(await setup());
for (const c of cases) {
  ffmpeg('-i', `${c.name}.wav`, '-ac', '1', '-ar', '16000', '-f', 'f32le', `${c.name}.f32`);
  const bytes = readFileSync(join(dir, `${c.name}.f32`));
  const result = decode(new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length)));
  console.log(`model text: ${result.text}`);
  console.log(`tokens: ${JSON.stringify(result.tokens)}`);
  const joined = tokensToWords(result).map((w) => w.text).join(' ');
  assert.equal(joined.replace(/\s/g, ''), result.text.replace(/\s/g, ''));
}
console.log('speech test passed');
