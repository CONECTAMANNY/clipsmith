// Words with times: reading them, grouping them into sentences, writing subtitles.
// A word is { start, end, text } with times in seconds.

const SENTENCE_END = /[.!?…]+["»”'’)\]]*$/;

export function parseTime(value) {
  const text = String(value).trim().replace(',', '.');
  if (!/^(\d+:){0,2}\d+(\.\d+)?$/.test(text)) throw new Error(`not a time: ${value} (use 75, 1:15 or 0:01:15.5)`);
  return text.split(':').reduce((total, part) => total * 60 + Number(part), 0);
}

export function formatTime(seconds, comma = ',') {
  const ms = Math.round(Math.max(0, seconds) * 1000);
  const pad = (n, size = 2) => String(n).padStart(size, '0');
  return `${pad(Math.floor(ms / 3600000))}:${pad(Math.floor(ms / 60000) % 60)}:${pad(Math.floor(ms / 1000) % 60)}${comma}${pad(ms % 1000, 3)}`;
}

// Subtitles only time whole lines: share each line's time between its words by length.
function spread(text, start, end) {
  const parts = text.split(/\s+/).filter(Boolean);
  const letters = parts.reduce((sum, p) => sum + p.length + 1, 0);
  let done = 0;
  return parts.map((part) => {
    const from = start + ((end - start) * done) / letters;
    done += part.length + 1;
    return { start: from, end: start + ((end - start) * done) / letters, text: part };
  });
}

function parseSubtitles(text) {
  const words = [];
  const time = '((?:\\d+:)?\\d{1,2}:\\d{2}[,.]\\d{1,3})';
  const header = new RegExp(`^\\s*${time}\\s*-->\\s*${time}`);
  for (const block of text.replace(/\r/g, '').split(/\n\s*\n/)) {
    const lines = block.split('\n');
    const at = lines.findIndex((line) => header.test(line));
    if (at < 0) continue;
    const [, from, to] = lines[at].match(header);
    const said = lines.slice(at + 1).join(' ').replace(/<[^>]*>|\{\\[^}]*\}/g, ' ');
    words.push(...spread(said, parseTime(from), parseTime(to)));
  }
  return words;
}

/** Read SRT, VTT or JSON. `exact` says whether each word has its own measured time. */
export function parseTranscript(content) {
  const text = content.replace(/^﻿/, '');
  let words;
  let exact = false;
  if (/^\s*[[{]/.test(text)) {
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      throw new Error('the transcript is not valid JSON');
    }
    const list = Array.isArray(data) ? data : data.words || (data.segments || []).flatMap((s) => s.words || [s]);
    if (!Array.isArray(list)) throw new Error('the transcript needs a "words" or "segments" list');
    const entries = list.map((w) => ({ start: Number(w?.start), end: Number(w?.end), text: String(w?.word ?? w?.text ?? '').trim() }));
    if (entries.some((w) => !(w.start >= 0 && w.end >= w.start))) throw new Error('every transcript entry needs "start" and "end" in seconds');
    exact = entries.every((w) => !/\s/.test(w.text)) && data.exact !== false;
    words = entries.flatMap((w) => (/\s/.test(w.text) ? spread(w.text, w.start, w.end) : [w]));
  } else {
    words = parseSubtitles(text);
  }
  words = words.filter((w) => w.text).sort((a, b) => a.start - b.start);
  if (!words.length) throw new Error('the transcript has no timed words (expected SRT, VTT or JSON)');
  return { words, exact };
}

/** Join the sub-word tokens of the speech model into words. */
export function tokensToWords({ tokens = [], timestamps = [], durations = [] }, offset = 0) {
  const words = [];
  let space = false;
  let opening = false;
  tokens.forEach((token, i) => {
    const piece = token.replace(/^[ ▁]+/, '');
    space ||= piece !== token;
    if (!piece) return;
    const from = offset + (timestamps[i] ?? 0);
    const to = from + (durations[i] || 0.2);
    // Closing punctuation belongs to the word before it and does not stretch it.
    const closing = /^[.,;:!?…%)\]}»”]+$/.test(piece);
    const last = words.at(-1);
    if (last && (opening || closing || !space)) {
      last.text += piece;
      if (!closing) last.end = to;
    } else {
      words.push({ start: from, end: to, text: piece });
    }
    // An opening mark waits for the word that follows it.
    opening = /^[¿¡«“([{]+$/.test(piece);
    space = false;
  });
  return words.map(({ start, end, text }, i) => ({ start, end: Math.max(start, Math.min(end, words[i + 1]?.start ?? end)), text }));
}

/** Group words into sentences: punctuation, a long pause, or 20 seconds without either. */
export function toSentences(words, { pause = 1, longest = 20 } = {}) {
  const sentences = [];
  let current = [];
  words.forEach((word, i) => {
    current.push(word);
    const next = words[i + 1];
    if (!next || SENTENCE_END.test(word.text) || next.start - word.end > pause || next.end - current[0].start > longest) {
      sentences.push({ start: current[0].start, end: word.end, words: current, text: current.map((w) => w.text).join(' ') });
      current = [];
    }
  });
  return sentences;
}

/** Short groups of words, as they will appear on screen. */
export function toCaptions(words, { maxWords = 4, maxChars = 24 } = {}) {
  const groups = [];
  let current = [];
  words.forEach((word, i) => {
    current.push(word);
    const next = words[i + 1];
    const length = current.reduce((sum, w) => sum + w.text.length + 1, 0);
    if (!next || current.length >= maxWords || length + next.text.length > maxChars || /[.!?…,;:]$/.test(word.text) || next.start - word.end > 0.6) {
      groups.push(current);
      current = [];
    }
  });
  return groups;
}

export function toSrt(words, options = { maxWords: 12, maxChars: 60 }) {
  return toCaptions(words, options)
    .map((g, i) => `${i + 1}\n${formatTime(g[0].start)} --> ${formatTime(g.at(-1).end)}\n${g.map((w) => w.text).join(' ')}\n`)
    .join('\n');
}
