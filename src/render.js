// Cut, reframe, caption and normalise one clip with ffmpeg.

import { createReadStream, existsSync, realpathSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, open, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, extname, join, resolve } from 'node:path';
import { hasFilter, probe, run, silences } from './media.js';
import { formatTime, toCaptions, toSrt } from './transcript.js';

export const FORMATS = { '9:16': [1080, 1920], '4:5': [1080, 1350], '1:1': [1080, 1080], '16:9': [1920, 1080], source: null };
const FPS = 30;

// Sounds that are not words in any supported language, plus the ones that are only safe per language.
const FILLERS = ['uh+', 'uhm+', 'umm+', 'erm+', 'hmm+', 'mmm+', 'ehm+', 'ehh+', 'euh+', 'ähm*'];
const BY_LANGUAGE = { en: ['um'], es: ['eh', 'em'] };

export function isFiller(text, lang) {
  const pattern = new RegExp(`^(${[...FILLERS, ...(BY_LANGUAGE[lang] || [])].join('|')})$`, 'i');
  return pattern.test(text.replace(/[^\p{L}]/gu, ''));
}

/**
 * Which stretches of the clip to keep, as whole frame numbers [first, afterLast].
 * `remove` holds [start, end] seconds measured from the start of the clip.
 */
export function keepFrames(duration, remove) {
  const total = Math.max(1, Math.round(duration * FPS));
  const cuts = remove
    .map(([a, b]) => [Math.max(0, Math.round(a * FPS)), Math.min(total, Math.round(b * FPS))])
    .filter(([a, b]) => b > a)
    .sort((x, y) => x[0] - y[0]);
  const keep = [];
  let at = 0;
  for (const [a, b] of cuts) {
    if (a > at) keep.push([at, a]);
    at = Math.max(at, b);
  }
  if (total > at) keep.push([at, total]);
  return keep;
}

/** Move words to their time after the cuts; words that were removed disappear. */
export function retime(words, keep) {
  const out = [];
  for (const word of words) {
    let done = 0;
    for (const [a, b] of keep) {
      const from = a / FPS;
      const to = b / FPS;
      const middle = (word.start + word.end) / 2;
      if (middle >= from && middle < to) {
        out.push({ start: done + Math.max(0, word.start - from), end: done + Math.min(to, word.end) - from, text: word.text });
        break;
      }
      done += to - from;
    }
  }
  return out;
}

/** ASS subtitles where the word being said is highlighted. */
export function toAss(words, [width, height], { upper = false, highlight = true } = {}) {
  const size = Math.round(Math.min(width, height) * 0.075);
  const time = (s) => formatTime(s, '.').replace(/^0/, '').slice(0, -1);
  const clean = (t) => (upper ? t.toUpperCase() : t).replace(/\\/g, '/').replace(/\{/g, '(').replace(/\}/g, ')');
  const events = [];
  const groups = toCaptions(words, width >= height ? { maxWords: 7, maxChars: 38 } : { maxWords: 4, maxChars: 22 });
  groups.forEach((group, g) => {
    const until = Math.min(groups[g + 1]?.[0].start ?? Infinity, group.at(-1).end + 0.3);
    const parts = highlight ? group.map((_, i) => i) : [-1];
    for (const active of parts) {
      const from = active <= 0 ? group[0].start : group[active].start;
      const to = active < 0 || active === group.length - 1 ? until : group[active + 1].start;
      if (to - from < 0.01) continue;
      const line = group.map((w, i) => (i === active ? `{\\c&H00E5FF&}${clean(w.text)}{\\c&HFFFFFF&}` : clean(w.text))).join(' ');
      events.push(`Dialogue: 0,${time(from)},${time(to)},Caption,,0,0,0,,${line}`);
    }
  });
  const margin = Math.round(height * (height > width ? 0.2 : 0.08));
  return `[Script Info]
ScriptType: v4.00+
PlayResX: ${width}
PlayResY: ${height}
WrapStyle: 0
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Caption,Arial,${size},&H00FFFFFF,&H00FFFFFF,&H00000000,&H80000000,-1,0,0,0,100,100,0,0,1,${Math.max(2, Math.round(size / 12))},1,2,60,60,${margin},1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
${events.join('\n')}
`;
}

export function filterGraph({ video, audio, size, fit = 'blur', focus = 0.5, keep, cut, captions, loudness = true }) {
  const chains = [];
  const select = keep.map(([a, b]) => `between(n\\,${a}\\,${b - 1})`).join('+');
  if (video) {
    const picked = cut ? `,select='${select}',setpts=N/${FPS}/TB` : '';
    const head = `[0:v:0]fps=${FPS},scale=trunc(iw*sar/2)*2:trunc(ih/2)*2,setsar=1${picked}`;
    const tail = `${captions ? ',ass=captions.ass' : ''},format=yuv420p[v]`;
    if (!size) {
      chains.push(`${head}${tail}`);
    } else {
      const [w, h] = size;
      const cover = `scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h}`;
      if (fit === 'crop') chains.push(`${head},${cover}:(iw-${w})*${focus}:(ih-${h})/2${tail}`);
      else {
        // Blur a small copy and enlarge it: the same look, many times faster.
        const [sw, sh] = [w / 4, h / 4].map((n) => Math.round(n / 2) * 2);
        chains.push(`${head},split[back][front]`);
        chains.push(`[back]scale=${sw}:${sh}:force_original_aspect_ratio=increase,crop=${sw}:${sh},boxblur=8:2,scale=${w}:${h},setsar=1[blurred]`);
        chains.push(`[front]scale=${w}:${h}:force_original_aspect_ratio=decrease:force_divisible_by=2[sharp]`);
        chains.push(`[blurred][sharp]overlay=(W-w)/2:(H-h)/2${tail}`);
      }
    }
  }
  if (audio) {
    // After cuts the sound arrives already cut, as a second input (see cutAudio).
    const level = loudness ? ',loudnorm=I=-16:TP=-1.5:LRA=11,aresample=48000' : '';
    chains.push(`[${cut ? 1 : 0}:a:0]aresample=48000:async=1:first_pts=0${level}[a]`);
  }
  return chains.join(';');
}

/**
 * Join the kept stretches of the sound, cutting at the same instants as the picture.
 * Done on raw samples: FFmpeg 8.0.1's own audio selection filter left everything in.
 */
async function cutAudio(source, start, duration, keep, work) {
  const raw = join(work, 'audio.s16');
  const joined = join(work, 'cut.s16');
  await run('ffmpeg', [
    '-v', 'error', '-ss', String(start), '-t', String(duration), '-i', source, '-vn',
    '-af', 'aresample=48000:async=1:first_pts=0', '-ac', '2', '-f', 's16le', raw,
  ]);
  const frame = (48000 / FPS) * 4; // bytes of stereo sound during one video frame
  const out = await open(joined, 'w');
  try {
    for (const [a, b] of keep) {
      for await (const chunk of createReadStream(raw, { start: a * frame, end: b * frame - 1 })) await out.writeFile(chunk);
    }
  } finally {
    await out.close();
  }
  return joined;
}

function samePath(a, b) {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return false;
  }
}

/**
 * Write one clip, its subtitles (.srt) and, for video, a thumbnail (.jpg).
 * Returns { output, duration, removed }.
 */
export async function renderClip(input, output, {
  start = 0, end, words = [], exact = true, format = '9:16', fit = 'blur', focus = 0.5, captions = true, upper = false,
  highlight = true, cutSilences = false, cutFillers = false, lang, loudness = true, force = false,
} = {}) {
  if (!(format in FORMATS)) throw new Error(`unknown format: ${format} (${Object.keys(FORMATS).join(', ')})`);
  if (!['blur', 'crop'].includes(fit)) throw new Error('fit must be blur or crop');
  if (!(focus >= 0 && focus <= 1)) throw new Error('focus goes from 0 (left) to 1 (right)');
  const source = resolve(input);
  const info = await probe(source);
  const until = Math.min(end ?? info.duration, info.duration);
  if (!(start >= 0 && until - start >= 0.5)) throw new Error(`bad range: ${start} to ${end ?? 'the end'} (the file lasts ${info.duration.toFixed(1)} s)`);
  const kind = info.video ? '.mp4' : '.m4a';
  const out = resolve(output);
  if (extname(out).toLowerCase() !== kind) throw new Error(`the output must end in ${kind}`);
  const base = out.slice(0, -kind.length);
  const written = [out, `${base}.srt`, ...(info.video ? [`${base}.jpg`] : [])];
  for (const file of written) {
    if (samePath(file, source)) throw new Error('that would overwrite your original file');
    if (existsSync(file) && !force) throw new Error(`${file} already exists (use --force to replace it)`);
  }
  if (cutFillers && !exact) throw new Error('removing filler sounds needs word times: transcribe with clipsmith instead of using subtitles');
  if (cutFillers && !words.length) throw new Error('removing filler sounds needs a transcript');

  const duration = until - start;
  // A word belongs to the clip when most of it is inside: no stray word from the sentence before.
  const inside = words
    .filter((w) => (w.start + w.end) / 2 >= start && (w.start + w.end) / 2 < until)
    .map((w) => ({ start: Math.max(0, w.start - start), end: Math.min(duration, w.end - start), text: w.text }));
  const remove = [];
  if (cutSilences && info.audio) {
    // Leave a little air on both sides so words are not clipped.
    for (const [a, b] of await silences(source, { start, duration })) remove.push([a + 0.15, b - 0.15]);
  }
  if (cutFillers) remove.push(...inside.filter((w) => isFiller(w.text, lang)).map((w) => [w.start, w.end]));
  const keep = keepFrames(duration, remove);
  if (!keep.length) throw new Error('nothing would be left after removing silences');
  const cut = remove.length > 0;
  if (keep.length > 400) throw new Error(`${keep.length} cuts are too many for one clip: render it in shorter parts`);
  const said = retime(inside, keep);

  const size = info.video ? FORMATS[format] || [info.video.width, info.video.height] : null;
  const burn = Boolean(captions && info.video && said.length);
  if (burn && !(await hasFilter('ass'))) throw new Error('this FFmpeg cannot draw captions (no libass): install a full build (macOS: brew install ffmpeg-full) or use --no-captions');

  await mkdir(dirname(out), { recursive: true });
  const work = await mkdtemp(join(tmpdir(), 'clipsmith-'));
  const partial = `${base}.part${kind}`;
  try {
    if (burn) await writeFile(join(work, 'captions.ass'), toAss(said, size, { upper, highlight }));
    const graph = filterGraph({
      video: Boolean(info.video), audio: info.audio, size: FORMATS[format] && size, fit, focus, keep, cut, captions: burn, loudness,
    });
    const sound = cut && info.audio ? await cutAudio(source, start, duration, keep, work) : null;
    // Run inside the work folder: the caption file needs no path escaping on any system.
    await run('ffmpeg', [
      '-v', 'error', '-y', '-ss', String(start), '-t', String(duration), '-i', source,
      ...(sound ? ['-f', 's16le', '-ar', '48000', '-ac', '2', '-i', sound] : []), '-filter_complex', graph,
      ...(info.video ? ['-map', '[v]', '-c:v', 'libx264', '-preset', 'medium', '-crf', '20'] : []),
      ...(info.audio ? ['-map', '[a]', '-c:a', 'aac', '-b:a', '160k'] : []),
      '-map_metadata', '-1', '-movflags', '+faststart', partial,
    ], { cwd: work });
    const length = (await probe(partial)).duration;
    if (info.video) {
      const thumbnail = join(work, 'thumbnail.jpg');
      await run('ffmpeg', ['-v', 'error', '-y', '-ss', String(length / 3), '-i', partial, '-frames:v', '1', '-q:v', '3', thumbnail]);
      await copyFile(thumbnail, `${base}.jpg`);
    }
    if (said.length) await writeFile(`${base}.srt`, toSrt(said));
    await rm(out, { force: true });
    await rename(partial, out);
    return { output: out, duration: length, removed: Math.max(0, duration - length) };
  } finally {
    await rm(partial, { force: true });
    await rm(work, { recursive: true, force: true });
  }
}
