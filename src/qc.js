// AI quality control: Claude looks at a generated image (or frame sheets from a clip)
// next to the scene's prompt and character reference sheets, and returns a strict verdict.

import fs from 'node:fs';
import Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod';
const sceneLabel = (n) => (/^\d/.test(String(n ?? '')) ? `Scene ${n}` : String(n ?? '?')); // "Scene 8A", "Intro A"

export const QC_MODEL = 'claude-opus-5-5';

const Verdict = z.object({
  pass: z.boolean(),
  score: z.number().describe('0-100 overall match to the scene spec'),
  issues: z.array(z.object({
    severity: z.enum(['critical', 'major', 'minor']),
    category: z.enum([
      'character_mismatch', 'extra_or_missing_subject', 'text_or_logo', 'anatomy', 'framing_or_crop',
      'props_or_set', 'mouth_or_lipsync', 'style_or_color', 'motion_artifact', 'continuity', 'safety', 'other',
    ]),
    description: z.string(),
    frame: z.string().describe('Frame/time reference for video issues, empty for images'),
  })),
  fix_prompt: z.string().describe('A corrected full prompt to regenerate with, or empty if pass'),
  summary: z.string(),
});

const IMAGE_RULES = `You are the quality-control reviewer for a toddler-friendly 3D cartoon YouTube channel.
Judge the generated scene image strictly against the scene's Image Prompt and the character reference sheets.
Fail (pass=false) on any critical or major issue:
- A character does not match its reference sheet (face/eye shape, proportions, outfit, colors, accessories).
- A subject is missing, duplicated, or an unlisted extra character/animal appears.
- Any text, letters, captions, logos or watermarks are visible.
- Broken anatomy: extra/missing limbs or fingers, merged bodies, distorted faces.
- Framing differs from what was asked, or a character is cropped by the frame edge.
- Required props are missing, wrong count, or the set layout contradicts the prompt (left/right placement).
- Open mouths / teeth showing when the prompt asks for closed-mouth smiles.
- Style or palette clearly off the locked style; blurry or desaturated.
- Anything unsafe for toddlers (e.g. a child at a stove or at the top of stairs).
Minor issues alone do not fail the image. When failing, write fix_prompt as the full corrected Image Prompt
(keep the original wording, add explicit corrections for each issue).`;

const VIDEO_RULES = `You are the quality-control reviewer for a toddler-friendly 3D cartoon YouTube channel.
You see contact sheets of frames sampled in order from one generated video clip (each tile is labelled with its timestamp),
plus technical measurements, the scene's Video Prompt and the character reference sheets.
Fail (pass=false) on any critical or major issue:
- Character design drift between frames or vs. the reference sheet (face, outfit, colors), morphing or warping.
- Extra, duplicated, or vanishing characters; bodies merging; extra limbs.
- Mouth flapping / lip-sync motion when the prompt says no lip sync.
- Text, logos, captions or watermarks appearing.
- Jitter/flicker, sudden cuts or whip pans not asked for, frozen or black stretches (see technical data).
- The SHOT beats described in the prompt do not happen, or happen in the wrong order.
- Camera move/framing clearly different from the prompt.
Reference specific frame timestamps in each issue. When failing, write fix_prompt as the full corrected Video Prompt.`;

function imageBlock(source) {
  if (source.base64) return { type: 'image', source: { type: 'base64', media_type: source.mediaType || 'image/jpeg', data: source.base64 } };
  const buf = fs.readFileSync(source.file);
  const mediaType = /\.png$/i.test(source.file) ? 'image/png' : /\.webp$/i.test(source.file) ? 'image/webp' : 'image/jpeg';
  return { type: 'image', source: { type: 'base64', media_type: mediaType, data: buf.toString('base64') } };
}

export class QualityChecker {
  constructor({ apiKey, model = QC_MODEL, effort = 'high', log = () => {} }) {
    this.client = new Anthropic({ apiKey: apiKey || undefined });
    this.model = model;
    this.effort = effort;
    this.log = log;
  }

  async #judge(system, content) {
    const response = await this.client.beta.messages.parse({
      model: this.model,
      max_tokens: 16000,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      output_config: { effort: this.effort, format: betaZodOutputFormat(Verdict) },
      system,
      messages: [{ role: 'user', content }],
    });
    if (response.stop_reason === 'refusal') {
      return { pass: false, score: 0, issues: [], fix_prompt: '', summary: 'QC model declined to review — needs human review.', refused: true };
    }
    if (!response.parsed_output) throw new Error(`QC returned no verdict (stop_reason: ${response.stop_reason})`);
    return response.parsed_output;
  }

  // image: {file} ; characters: [{name, file}] reference sheets
  async checkImage({ scene, image, characters = [] }) {
    const content = [];
    for (const c of characters) {
      content.push({ type: 'text', text: `Reference sheet — ${c.name}:` });
      content.push(imageBlock({ file: c.file }));
    }
    content.push({ type: 'text', text: `${sceneLabel(scene.number)} — ${scene.name}\n\nImage Prompt:\n${scene.imagePrompt}\n\nGenerated image:` });
    content.push(imageBlock(image));
    content.push({ type: 'text', text: 'Review the generated image and return the verdict.' });
    const v = await this.#judge(IMAGE_RULES, content);
    this.log(`QC image scene ${scene.number}: ${v.pass ? 'PASS' : 'FAIL'} (${v.score}) — ${v.summary}`);
    return v;
  }

  // sheets: [{base64, mediaType}] from the Higgsfield sandbox ; tech: ffprobe/blackdetect summary
  async checkClip({ scene, prompt, sheets, tech, characters = [] }) {
    const content = [];
    for (const c of characters) {
      content.push({ type: 'text', text: `Reference sheet — ${c.name}:` });
      content.push(imageBlock({ file: c.file }));
    }
    content.push({ type: 'text', text: `${sceneLabel(scene.number)} — ${scene.name}\n\nVideo Prompt:\n${prompt}\n\nTechnical measurements:\n${JSON.stringify(tech, null, 2)}\n\nFrame contact sheets (in order):` });
    for (const s of sheets) content.push(imageBlock(s));
    content.push({ type: 'text', text: 'Review the clip frame by frame and return the verdict.' });
    const v = await this.#judge(VIDEO_RULES, content);
    this.log(`QC clip scene ${scene.number}: ${v.pass ? 'PASS' : 'FAIL'} (${v.score}) — ${v.summary}`);
    return v;
  }
}
