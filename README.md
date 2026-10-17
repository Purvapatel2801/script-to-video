# Script to Video Studio

This is an Electron desktop app. It takes an episode's video script (`.md`) and its rendered song (`.mp3`) and turns them into a finished, QC-checked MP4. Each step runs in order:

- **Higgsfield** (via MCP) makes character sheets and scene images, and supplies characters from your **Higgsfield Elements** library.
- **Kling** (via MCP) makes the multi-shot clips.
- **The Higgsfield MCP cloud sandbox** does the song transcription, frame-by-frame clip checks, the final edit, overlays and loudness mastering.
- **Claude** (Anthropic API) does the visual QC of images, clips and the final episode.
- **You** approve every image and clip before it moves on.

## Run

You need Node.js 20 or newer.

```powershell
cd C:\Users\LENOVO\script-to-video\script-to-video
npm install
npm start
```

Other commands: `npm test` runs the tests, and `npm run dist` builds an installer into `dist/`.

### First-time setup

1. Click **Connect** next to Higgsfield and Kling. Each one opens your browser to sign in with OAuth.
2. Open **Settings → Anthropic API key** and paste your key. You need this for the AI QC steps.

## The 16 steps

| # | Step | What happens |
|---|---|---|
| 1 | **Create video folder** | Makes `<Episode>/` with `script, audio, characters, images, clips, qc, overlays, final`. All state is saved in `project.json`, so you can close the app and resume later. |
| 2 | **Load script** | **Option 1:** pick a `.md` file. **Option 2:** paste a Claude doc link + tab name — the app opens the doc in your browser; export that tab (doc name → Export → Markdown) and the app picks the file up from Downloads automatically. The script is copied into `script/`, and the app reads the scenes, the Cast table, the `CHARACTER REFERENCE SHEET` blocks, the Scene/Character Style Locks, the shared negative prompt, the lyric lines from the Final Cut Timing table, and the On-Screen Text/Overlays table. |
| 3 | **Upload song** | Copies the MP3 into `audio/` and uploads it to Higgsfield storage. |
| 4 | **Verify timings** | The Higgsfield sandbox transcribes the song word by word (faster-whisper) and each scene's lyric line is found in the real audio. Every scene that differs gets a suggestion with an **Apply** button (or **Apply all**), and each asks for confirmation first. Applying rewrites that scene in the script `.md`: heading timecode and length, `SHOT n (a–b s, …)` windows, the `Duration:` line and the Final Cut Timing row. Scenes longer than Kling's 15s limit are **split** (6 → 6a + 6b) at the nearest SHOT boundary: SHOT beats are divided between the parts, and part 1 keeps the image prompt and later parts get `**Start image:** the last clean frame of Scene 6a`. The `.md` in `script/` is updated, and so is the `.md` you loaded with Option 1; both get a one-time `*.before-timing.md` backup. With no lyrics in the script, the script timeline is scaled to the real song length. |
| 5 | **Load scenes** | Locks the scene list for production. It also detects which characters appear in each scene. |
| 6 | **Scan image prompts** | Checks each image prompt for: the style lock, the 16:9 frame, camera framing, props likely to produce text (signs, labels), mouth words, toddler-safety staging and prompt length. You can edit prompts in place. |
| 7 | **Character sheets & elements** | Click **Scan Higgsfield Elements + folder**. Each cast member is matched to your Higgsfield Elements library: first the name in the cast heading (`### Fire Truck — element: FireTruck-Sheet`), then an exact name match (`Milo` → `Milo-Sheet`), both auto-approved. Looser matches (`Milo` → `Milo-Diwali-Sheet`) are only **suggested**. Picking any element from the dropdown shows its picture; click **Use this element** to approve it. Sheets in `characters/` are also picked up. No match? **Generate sheet** builds the prompt from the .md (the `**Name turnaround prompt**` fence, the locked description and the `CHARACTER REFERENCE SHEET — Name` block — shown and editable under *Sheet prompt*) and runs it with your Higgsfield image settings. **Approve** it, and optionally **Save to Higgsfield Elements**. The element's full-size images are used as references for every scene the character appears in. |
| 8 | **Generate images** | Higgsfield `gpt_image_2_5` · sunburst · 16:9 · 2k, with each character's approved sheet passed as an image reference. You can pick an earlier approved scene as the set reference. Generate Scene 1 first and approve it before the rest. |
| 9 | **Image QC** | Claude checks each image against its prompt and the reference sheets: character match, subjects, text, anatomy, framing, props, mouths, style and safety. Failing images are regenerated with a corrected prompt (up to *N* retries). |
| 10 | **Approve images** | You review each image. You can pick an earlier version or edit the prompt and regenerate. |
| 11 | **Scan video prompts** | Checks each scene's video prompt for: the Subject line, SHOT beats, a camera move that differs from the previous scene, a 3–15s length, SHOT windows that fit inside the clip, the no-lip-sync line, mouth words and element bindings. |
| 12 | **Generate clips** | Kling `kling-video-v3_0` at **720p** with **multi-shot camera** on. The approved image is the first frame and the elements are bound. Negative prompts are added as `Avoid: …`. |
| 13 | **Clip QC (frame by frame)** | Each clip is uploaded to the Higgsfield sandbox, which scans every frame for black, frozen and cut frames. It also checks duration and resolution. 48 timestamped frames are sent to Claude, which checks for character drift, morphing, extra limbs, lip movement, text and missing SHOT beats. Failing clips are regenerated. |
| 14 | **Approve clips** | You watch and approve each clip. You can switch between versions. |
| 15 | **Final video** | The sandbox cuts each clip to its verified scene time (holding the last frame if a clip is short) and scales to 1080p. It burns in the text and logo overlays you edited in the app, masters the song to **-14 LUFS / -1 dBTP**, muxes everything and runs final QC: duration vs song, resolution, audio present, loudness, true peak, black frames, plus Claude's review of the whole episode. The result is saved as `final/<Episode>_Full.mp4`. |
| 16 | **Preview & download MP4** | Watch the finished episode in the app (jump to any scene), see its QC summary, then **Download MP4…** to save a copy anywhere (defaults to your Downloads folder). Every download is listed with its path. |

QC reports are saved in `qc/`, both as JSON and as frame contact sheets.

## Script format

The Little Hop Kids template works as-is, including Claude Docs' Markdown export (prompts in code blocks, escaped characters, "Coco the kitten"-style names matched as "Coco"). See `samples/example-episode.md` for a short complete example.

| Script section | What the app does with it |
|---|---|
| `### Scene N — Name — 0:00–0:07 (7s)` | Scene heading: number, name, timecode and clip length |
| `**Image Prompt:**` / `**Video Prompt:**` (bullets) | The prompts sent to Kling |
| `Scene negative:` / `Duration:` lines | Scene negative prompt and clip length |
| `**Shared Kling negative prompt:**` + code block | Added to every clip's prompt |
| Cast table (`Character/prop \| …`) + `CHARACTER REFERENCE SHEET — Name` blocks | Characters and the descriptions used for their sheets |
| `Scene Style Lock: "…"` / `Character Reference Style Lock: "…"` | Style text for scene images and character sheets |
| Final Cut Timing table (`Scene \| Lyric line(s) covered \| …`) | Lyric anchors for timing verification. A `Lyrics:` line inside a scene also works. |
| A table under an "Overlays" or "On-Screen Text" heading (`Text \| Start \| End \| Position`) | The overlay list in step 15 |

### Scenes that reuse another scene's picture

A scene can say where its first frame comes from instead of having its own Image Prompt:

```markdown
### Scene 8B — Turkey Dance: "Wiggle your tail!" — 1:48.0–1:55.0 (generate 7s)

**Start image:** the last clean frame of Scene 8A (no new image needed).
```

- **Default:** 8B's clip starts from **8A's own image**, the same uploaded image (same URL) 8A's clip uses. Chains are followed, so 8C → 8B → 8A also uses 8A's image. Steps 6, 8 and 10 show 8A's image on the 8B/8C cards.
- **Settings → "Start image: … Scene 8A" scenes start from → Last frame of the previous clip:** the Higgsfield sandbox extracts the last frame of 8A's clip instead. If both clips are generated together, 8B waits for 8A; if 8A has no clip yet, 8B starts from 8A's image, and Step 12 warns you if 8A's clip changes later.
- **"same image as Scene 8A"** (or a short Image Prompt like "Reuse Scene 8A's image"): 8B's clip starts from **8A's approved image**.
- In both cases 8B gets no image of its own: Steps 6–10 skip it, it follows 8A's approval, and QC runs on 8A. Its own Video Prompt, characters and elements are still used for its clip.
- When Step 4 splits a long scene, the later parts get this same `**Start image:**` line automatically.

## Settings worth knowing

| Setting | Default |
|---|---|
| QC mode | **Technical only (free)**: image size/shape/blank checks; clip duration, resolution, black and frozen frames in the Higgsfield sandbox, plus frame sheets for you to review. No API key needed. Switch to **Claude visual review** for AI checks |
| QC model (Claude mode) | `claude-opus-5-5`, effort `high` |
| Auto QC + regenerate | on, 2 retries |
| Character sheets + scene images | Higgsfield. Defaults: model **gpt_image_2_5**, variant **sunburst**, **16:9**, **2k**, quality high — changeable in Settings → Images (Reset to defaults restores them) |
| Clip model | Kling AI `kling-video-v3_0`, **16:9** (YouTube), **720p**, **multi-shot camera on**, no audio (the song is the soundtrack) |
| Kling elements | Off. Characters come from the start image; tick *Settings → Also bind Kling elements* to bind them too |
| Final render | 1920×1080, -14 LUFS, -1 dBTP |

QC requests turn on Anthropic's server-side refusal fallback (`fallbacks: "default"`). If Claude declines a review, the item is marked for human review instead of being counted as passed or failed.

## Files

```
src/main.js            Electron main process, IPC
src/pipeline.js        The 16-step pipeline and project state
src/parser.js          Script parsing (scenes, cast, locks, lyrics, overlays)
src/timing.js          Lyric-to-audio alignment and SHOT re-timing
src/qc.js              Claude vision QC (structured verdicts)
src/sandbox.js         Higgsfield sandbox jobs and media upload
src/elements.js        Higgsfield Elements matching
src/sandbox-scripts/   transcribe.py, clipqc.py, assemble.py (run in the sandbox)
src/mcp.js             MCP client with OAuth (Higgsfield, Kling)
src/providers.js       Kling and Higgsfield helpers (polling, uploads)
renderer/              Wizard UI
```

## Troubleshooting

- **Activity log** (bottom bar): shows every MCP call and response.
- **Sign-in**: uses loopback port `47823`. Allow it if Windows Firewall asks.
- **Kling result links**: expire after 24 hours. The app downloads every result straight away, and re-uploads local files to Kling when it needs them again.
- **Sandbox restarted mid-job**: retry the step. Every job downloads its own inputs again.

## Shorts Studio (9:16) — separate from Script → Video

Click **Shorts Studio** in the top bar. It has its own folder (`Documents/S2V Shorts` by default), its own settings and its own channels; episodes are not touched.

| Step | What happens |
|---|---|
| 1 Source | Choose a finished MP4 (e.g. an episode's `final/…_Full.mp4`), pick one of **My YouTube videos**, or paste a YouTube link (imported free through vidIQ). |
| 2 Best moments | The Higgsfield sandbox scores every window of the chosen length (15–60 s) on energetic audio, a strong first 3 seconds, lines the song repeats (chorus) and lively cutting, skipping the intro logo and end screen. The top 5 show with thumbnails; pick one or type your own start/end. |
| 3 Reframe | **Smart crop** follows the action, **Center crop**, or **whole frame on a blurred background**. Optional hook title (first 2.5 s) and big song captions (editable, from the song's words). Rendered 1080×1920, 30 fps, −14 LUFS. |
| 4 Preview | Phone-sized player, checks (vertical, 3–90 s, audio) and a frame strip. |
| 5 Details | Title (#Shorts), description, tags, Instagram and Facebook captions with hashtags — written by Claude if an Anthropic key is set, else from a template. All editable. |
| 6 Publish | One button each: **YouTube** (Data API upload, made-for-kids flag, visibility), **Instagram Reels** and **Facebook Page Reels** (Meta Graph API). |

**One-time setup (Shorts settings):**
- **YouTube:** Google Cloud console → enable *YouTube Data API v3* → OAuth client type *Desktop app* → add yourself as a test user → paste client ID + secret → **Connect YouTube**.
- **Instagram + Facebook:** a Meta app → Graph API Explorer → long-lived user token with `pages_show_list, pages_read_engagement, pages_manage_posts, instagram_basic, instagram_content_publish` → **Connect** (the Instagram account must be a Business/Creator account linked to the Page).
- **vidIQ** (optional): only needed to import YouTube videos by link.
