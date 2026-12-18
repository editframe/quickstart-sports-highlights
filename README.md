# Highlight reels from a full game

Turn a game recording into a 16:9 recap reel and a 9:16 reel: cuts, motion, ball detection, plays ranked by Gemini and two render templates.

[Walkthrough](GUIDE.md) · [Interactive guide](https://editframe.com/docs/guides/pipelines/sports-highlights)

## Quick start

Use Node.js 24 and npm. You need an Editframe organization with [Pipelines and LLM steps enabled](https://editframe.com/factory#contact). Hosted processing can incur charges.

```bash
git clone https://github.com/editframe/quickstart-sports-highlights.git
cd quickstart-sports-highlights
```

Set `EDITFRAME_TOKEN` in your terminal to the organization’s API key from the [Developers dashboard](https://editframe.com/resource/developers). Keep it out of browser code and Git.

Start Docker for FFmpeg. Run the [sample footage](examples/sports-highlights/sources.json) through [pipeline.json](examples/sports-highlights/pipeline.json). The source list includes credits and usage terms.

```bash
node examples/sports-highlights/run.mjs
```

Open `summary.json` in the printed directory. Each recording has its own `outputs/` folder and any downloaded renders in `media/`.

Play both reels and check the crops and attribution.

## Adapt with a coding agent

> Read GUIDE.md and the [Editframe pipeline skill](https://github.com/editframe/skills/tree/main/editframe-pipelines). Adapt this example to my inputs. Show me how to verify the result. Ask before uploading media or starting a paid run.
