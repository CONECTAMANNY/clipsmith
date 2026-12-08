// Local speech recognition: NVIDIA Parakeet TDT 0.6B v3 running on sherpa-onnx.

import { createHash } from 'node:crypto';
import { createWriteStream, existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rename, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { homedir, tmpdir, cpus } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { run, silences } from './media.js';
import { tokensToWords } from './transcript.js';

export const MODEL = {
  name: 'sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8',
  url: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8.tar.bz2',
  sha256: '1495e91b59d7fc53ddca91f3431758ec99f8fa253fdb0e1e851be0f72b14b0f9',
};
const RATE = 16000;

export const homeDir = () => process.env.CLIPSMITH_HOME || join(homedir(), '.clipsmith');

/** Download and check the model once. Returns its folder. */
export async function setup({ home = homeDir(), log = () => {}, model = MODEL } = {}) {
  const target = join(home, model.name);
  if (existsSync(target)) return target;
  await mkdir(home, { recursive: true });
  const work = await mkdtemp(`${target}.tmp-`);
  try {
    log(`Downloading the speech model (about 470 MB, only once) into ${home} ...`);
    const offline = (error) => {
      throw new Error(`could not download the speech model, check your connection (${error.cause?.code || error.message})`);
    };
    const response = await fetch(model.url).catch(offline);
    if (!response.ok) throw new Error(`HTTP ${response.status} while downloading the speech model`);
    const hash = createHash('sha256');
    const meter = new Transform({
      transform(piece, _, done) {
        hash.update(piece);
        done(null, piece);
      },
    });
    await pipeline(Readable.fromWeb(response.body), meter, createWriteStream(join(work, 'model.tar.bz2'))).catch(offline);
    if (hash.digest('hex') !== model.sha256) throw new Error('the downloaded model does not match its expected checksum');
    log('Unpacking ...');
    await mkdir(join(work, 'out'));
    // Relative names plus cwd: GNU tar would read "C:" as a remote host.
    await promisify(execFile)('tar', ['-xjf', '../model.tar.bz2'], { cwd: join(work, 'out') }).catch((error) => {
      throw new Error(`could not unpack ("tar" with bzip2 is required): ${(error.stderr || error.message).trim().split('\n')[0]}`);
    });
    const [top] = await readdir(join(work, 'out'));
    await rename(join(work, 'out', top), target).catch((error) => {
      if (!existsSync(target)) throw error;
    });
  } finally {
    await rm(work, { recursive: true, force: true });
  }
  return target;
}

/** Pieces of at most `longest` seconds, cut in the middle of a silence when there is one. */
export function chunkPlan(duration, quiet, longest = 28) {
  const middles = quiet.map(([a, b]) => (a + b) / 2);
  const chunks = [];
  let start = 0;
  while (duration - start > longest) {
    const cut = middles.filter((m) => m > start + longest / 3 && m <= start + longest).at(-1) ?? start + longest;
    chunks.push([start, cut]);
    start = cut;
  }
  if (duration > start) chunks.push([start, duration]);
  return chunks;
}

// The engine receives names relative to the model folder, so accents in the path cannot break it.
function inDir(dir, fn) {
  const before = process.cwd();
  process.chdir(dir);
  try {
    return fn();
  } finally {
    process.chdir(before);
  }
}

/** A function that turns 16 kHz samples into the model's { text, tokens, timestamps }. */
export function createRecognizer(dir) {
  let sherpa;
  try {
    sherpa = createRequire(import.meta.url)('sherpa-onnx-node');
  } catch (error) {
    throw new Error(`could not load sherpa-onnx (did you run "npm install"?): ${error.message.split('\n')[0]}`);
  }
  const recognizer = inDir(dir, () => new sherpa.OfflineRecognizer({
    featConfig: { sampleRate: RATE, featureDim: 80 },
    modelConfig: {
      transducer: { encoder: 'encoder.int8.onnx', decoder: 'decoder.int8.onnx', joiner: 'joiner.int8.onnx' },
      tokens: 'tokens.txt',
      numThreads: Math.min(4, cpus().length),
      provider: 'cpu',
      modelType: 'nemo_transducer',
    },
  }));
  return (samples) => {
    const stream = recognizer.createStream();
    stream.acceptWaveform({ sampleRate: RATE, samples });
    recognizer.decode(stream);
    return recognizer.getResult(stream);
  };
}

/** Words with measured times for the speech in `file`. */
export async function transcribe(file, { home, log = () => {}, decode } = {}) {
  decode ??= createRecognizer(await setup({ home, log }));
  const work = await mkdtemp(join(tmpdir(), 'clipsmith-'));
  try {
    const raw = join(work, 'audio.f32');
    await run('ffmpeg', ['-v', 'error', '-i', resolve(file), '-vn', '-ac', '1', '-ar', String(RATE), '-f', 'f32le', raw]);
    const bytes = await readFile(raw);
    const samples = new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + (bytes.length & ~3)));
    const duration = samples.length / RATE;
    const chunks = chunkPlan(duration, await silences(resolve(file), { min: 0.25 }));
    const words = [];
    for (const [index, [from, to]] of chunks.entries()) {
      log(`Transcribing ${index + 1}/${chunks.length} ...`);
      words.push(...tokensToWords(decode(samples.slice(Math.round(from * RATE), Math.round(to * RATE))), from));
    }
    return words;
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
