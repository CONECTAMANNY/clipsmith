// Everything that runs ffmpeg or ffprobe.

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);

export async function run(tool, args, { cwd } = {}) {
  const command = process.env[`CLIPSMITH_${tool.toUpperCase()}`] || tool;
  try {
    return await exec(command, args, { cwd, maxBuffer: 64 * 1024 * 1024, windowsHide: true });
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error(`${tool} was not found: install FFmpeg and make sure it is on your PATH`);
    const lines = String(error.stderr || error.message).trim().split('\n');
    throw new Error(`${tool} failed: ${lines.slice(-3).join(' | ')}`);
  }
}

/** { duration, video: {width, height} | null, audio: boolean } */
export async function probe(file) {
  const { stdout } = await run('ffprobe', ['-v', 'error', '-of', 'json', '-show_format', '-show_streams', file]);
  const { streams = [], format = {} } = JSON.parse(stdout);
  const picture = streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic);
  let video = null;
  if (picture) {
    const [num, den] = String(picture.sample_aspect_ratio || '1:1').split(':').map(Number);
    let width = Math.round((picture.width * (num && den ? num / den : 1)) / 2) * 2;
    let height = Math.round(picture.height / 2) * 2;
    // Phone videos are often stored sideways with a rotation note; ffmpeg turns them upright.
    const turn = Number(picture.side_data_list?.find((d) => d.rotation !== undefined)?.rotation ?? picture.tags?.rotate ?? 0);
    if (Math.abs(turn) % 180 === 90) [width, height] = [height, width];
    video = { width, height };
  }
  const duration = Number(format.duration);
  if (!(duration > 0)) throw new Error(`cannot tell how long ${file} is: is it a video or audio file?`);
  return { duration, video, audio: streams.some((s) => s.codec_type === 'audio') };
}

/** Silent stretches as [start, end] pairs. */
export async function silences(file, { start = 0, duration, noise = -35, min = 0.6 } = {}) {
  const range = [...(start ? ['-ss', String(start)] : []), ...(duration ? ['-t', String(duration)] : [])];
  const { stderr } = await run('ffmpeg', [
    '-hide_banner', '-nostats', ...range, '-i', file, '-vn', '-af', `silencedetect=noise=${noise}dB:d=${min}`, '-f', 'null', '-',
  ]);
  return parseSilences(stderr, duration);
}

export function parseSilences(log, duration = Infinity) {
  const found = [];
  let open = null;
  for (const [, kind, value] of log.matchAll(/silence_(start|end): (-?[\d.]+)/g)) {
    if (kind === 'start') open = Math.max(0, Number(value));
    else if (open !== null) {
      found.push([open, Number(value)]);
      open = null;
    }
  }
  if (open !== null && Number.isFinite(duration)) found.push([open, duration]);
  return found;
}

export async function hasFilter(name) {
  const { stdout } = await run('ffmpeg', ['-hide_banner', '-filters']);
  return new RegExp(`^\\s*\\S+\\s+${name}\\s`, 'm').test(stdout);
}
