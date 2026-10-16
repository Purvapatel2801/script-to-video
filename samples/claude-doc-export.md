# Bath Time Song (Claude Docs export format)

## Cast and character consistency lock

| Character / prop | New or reused? | Reference sheet status | Lip-sync eligible? |
| --- | --- | --- | --- |
| Milo | Reused | \[ \] Usual sheet attached \[ \] Approved | Not used |
| Coco the kitten | Reused | \[ \] Generated \[ \] Approved | No (animal) |

```
Milo, the cheerful toddler boy about 6 with messy dark brown hair, wearing an orange striped t-shirt
```

```
Locked description: Coco, a tiny calico kitten with big round green eyes and exactly four legs
```

## Style locks

**Scene Style Lock** — starts every scene prompt:

```
3D CGI stylized animation, bright vivid colors, no text.
```

### Final Cut Timing

| Scene | Lyric lines covered | Start | End | Final length | Generate at |
| --- | --- | --- | --- | --- | --- |
| 1 | Intro + "Splash, splash! Bath time!" | 0:00.0 | 0:06.0 | 6.0 s | 6 s |

## Kling scenes

### Scene 1 — Splash! &#91;v2\] — 0:00.0–0:06.0 (6.0 s, generate 6 s)

**Image Prompt**

```
3D CGI stylized animation, bright vivid colors, no text. Full 16:9 frame, eye-level medium shot. Milo sits in a blue tub; Coco watches from the bath mat.
```

**Video Prompt**

```
Subject: Milo, Coco. Nothing else on screen.
SHOT 1 (0–3.0 s, "Splash, splash!"): Milo pats the water twice.
SHOT 2 (3.0–6.0 s): Coco tilts her head.
Camera: slow push-in.
No lip sync.
Scene negative (add after the shared negative prompt): water on the floor, extra kittens
Duration: 6s (final cut 6.0s).
```

## Important rules and shared negative prompt

**Shared Kling negative prompt** — paste into Kling's Negative Prompt field on every clip:

```
lip sync, talking, extra characters, text, watermark
```
