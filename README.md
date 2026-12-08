# clipsmith

Turn a long video into short vertical clips **on your own computer**. No account, no upload, no credits, no watermark.

```bash
npm install -g github:CONECTAMANNY/clipsmith
clipsmith auto interview.mp4
```

For each of the best moments you get, in `clips/`:

- an MP4 (1080x1920) with **word-by-word captions** and levelled sound,
- its `.srt` subtitles and a `.jpg` thumbnail,
- a plan (`interview.clips.json`) with the title, score and reasons, which you can edit and render again.

## Requirements

- Node.js 18 or newer
- FFmpeg with `ffprobe` on your PATH, built with libass for captions
  - Windows: `winget install Gyan.FFmpeg`
  - Linux: `sudo apt install ffmpeg`
  - macOS: `brew install ffmpeg-full`, then `export PATH="$(brew --prefix ffmpeg-full)/bin:$PATH"`

The first transcription downloads the speech model once (about 470 MB). After that everything works offline.

## Commands

```bash
clipsmith auto talk.mp4 --count 5 --min 15 --max 45
clipsmith transcribe talk.mp4                 # words with times, and subtitles
clipsmith highlights talk.mp4                 # only the list of moments
clipsmith render talk.mp4 --start 12:30 --end 13:10
clipsmith render talk.mp4 --plan my-plan.json
clipsmith render talk.mp4 --format source --cut-silences   # tidy up a video (up to 400 cuts)
```

| Option | What it does |
| --- | --- |
| `--format 9:16\|4:5\|1:1\|16:9\|source` | Shape of the clip |
| `--fit blur\|crop` | Whole picture over a blurred background (default), or fill and crop |
| `--focus 0..1` | Which part to keep when cropping: 0 left, 1 right |
| `--cut-silences` | Jump cuts over silent stretches, captions retimed |
| `--cut-fillers --lang en` | Also cut "uh", "um" and similar (`--lang es` for "eh", "em") |
| `--transcript file.srt` | Use your own SRT, VTT or JSON transcript instead of transcribing |
| `--no-captions`, `--no-highlight`, `--upper` | Caption style |
| `--no-loudness` | Keep the original volume |
| `--out folder`, `--force` | Where to write; replace existing files |

Your original file is never modified.

## How moments are chosen

Simple rules you can read in [`src/pick.js`](src/pick.js): whole sentences only; points for opening with a hook or question, figures, a lively pace and a finished ending; points off for starting mid-idea, long pauses and filler sounds. Every clip lists its reasons.

**It is not a prediction of what will go viral, and it does not understand your content.** For better choices, let an AI assistant read the transcript and write the plan (see below).

## Languages

Transcription uses [NVIDIA Parakeet TDT 0.6B v3](https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3) (CC BY 4.0), which covers 25 European languages including English, Spanish, French, German and Portuguese, through [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx). The scoring rules for hooks cover mainly English and Spanish.

## What it does not do

Hosted clipping services and larger toolkits do things clipsmith does not:

- no face or speaker tracking: you choose the crop position,
- no AI judgement of the content, no generated video or images,
- no downloading from video sites, no publishing or scheduling,
- no web interface or MCP server.

It runs on your processor, so long videos take a while. HDR video is not tone-mapped, so its colours can look washed out.

## Use it from an AI assistant

For assistants that support skills, copy [`SKILL.md`](SKILL.md) into their skills folder and ask: *"make three clips from interview.mp4"*.

## Library

```js
import { transcribe, toSentences, pickHighlights, renderClip } from 'clipsmith';

const words = await transcribe('talk.mp4');
const [best] = pickHighlights(toSentences(words), { count: 1 });
await renderClip('talk.mp4', 'best.mp4', { ...best, words });
```

## Credits

The idea comes from studying the features of clipping tools listed on MCP Market (OpusClip, Klipa, ClipSpeed, CLIPCLIPER, video-clipping-agent and mcp-video). clipsmith is an independent program and shares no code with them.

Only make clips from videos you have the right to use.

## License

MIT. The speech model is downloaded separately under CC BY 4.0.
