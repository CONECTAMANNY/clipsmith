// Choose the moments worth clipping. Plain, explainable rules: not a prediction of success.

const HOOK = /^[¿¡"«“\s]*(how|why|what if|what|did you|have you|imagine|never|stop|here'?s|the secret|the truth|the problem|most people|nobody|cómo|como se|por qué|qué pasa|sabías|imagina|nunca|deja de|el secreto|la verdad|el problema|la mayoría|nadie|comment|pourquoi|wie|warum|por que|você sabia)(?![\p{L}])/iu;
// Starting like this usually means the listener is missing what came before.
const DANGLING = /^[¿¡"«“\s]*(and|but|so|because|also|then|which|or|y|pero|entonces|porque|además|así que|o sea|et|mais|donc|und|aber|also|mas|então)(?![\p{L}])/iu;
const FILLER = /^(uh+|um+|uhm+|erm+|hm+|mm+|ehm+|eh+|euh+|äh+m*)$/i;

function scoreWindow(sentences) {
  const words = sentences.flatMap((s) => s.words);
  const first = sentences[0].text;
  const duration = words.at(-1).end - words[0].start;
  const reasons = [];
  let score = 50;
  const add = (points, reason) => {
    score += points;
    reasons.push(`${points > 0 ? '+' : ''}${points} ${reason}`);
  };

  if (HOOK.test(first)) add(15, 'opens with a hook');
  else if (/\?["»”')]*$/.test(first)) add(10, 'opens with a question');
  if (DANGLING.test(first)) add(-15, 'starts in the middle of an idea');
  if (/[.!?…]["»”')\]]*$/.test(sentences.at(-1).text)) add(10, 'ends on a finished sentence');
  if (words.some((w) => /\d/.test(w.text))) add(5, 'mentions figures');
  if (sentences.slice(1).some((s) => /\?["»”')]*$/.test(s.text))) add(3, 'asks the viewer something');
  const rate = words.length / duration;
  if (rate >= 2 && rate <= 3.8) add(10, 'lively pace');
  else if (rate < 1.2) add(-15, 'mostly silence');
  const pause = Math.max(0, ...words.slice(1).map((w, i) => w.start - words[i].end));
  if (pause > 2) add(-8, 'has a long pause');
  const fillers = words.filter((w) => FILLER.test(w.text.replace(/[^\p{L}]/gu, ''))).length / words.length;
  if (fillers > 0.05) add(-8, 'many filler sounds');
  return { score, reasons };
}

export function makeTitle(text, max = 70) {
  const clean = text.trim().replace(/[.,;:]+$/, '');
  if (clean.length <= max) return clean;
  return `${clean.slice(0, clean.lastIndexOf(' ', max - 1) > 20 ? clean.lastIndexOf(' ', max - 1) : max - 1)}…`;
}

/** The best non-overlapping runs of whole sentences lasting between `min` and `max` seconds. */
export function pickHighlights(sentences, { count = 3, min = 20, max = 60 } = {}) {
  if (!(count >= 1 && min > 0 && max >= min)) throw new Error('need count of at least 1 and 0 < min <= max');
  const candidates = [];
  for (let i = 0; i < sentences.length; i++) {
    for (let j = i; j < sentences.length; j++) {
      const duration = sentences[j].end - sentences[i].start;
      if (duration > max) break;
      if (duration >= min) candidates.push({ from: i, to: j, ...scoreWindow(sentences.slice(i, j + 1)) });
    }
  }
  // A short recording, or one sentence per window being too long: offer what there is.
  if (!candidates.length && sentences.length) {
    const total = sentences.at(-1).end - sentences[0].start;
    if (total <= max) candidates.push({ from: 0, to: sentences.length - 1, ...scoreWindow(sentences) });
  }
  candidates.sort((a, b) => b.score - a.score || a.from - b.from);
  const chosen = [];
  for (const c of candidates) {
    if (chosen.length >= count) break;
    if (chosen.every((o) => c.to < o.from || c.from > o.to)) chosen.push(c);
  }
  return chosen.map((c) => ({
    start: Math.max(0, Number((sentences[c.from].start - 0.15).toFixed(2))),
    end: Number((sentences[c.to].end + 0.25).toFixed(2)),
    title: makeTitle(sentences[c.from].text),
    score: c.score,
    reasons: c.reasons,
  }));
}
