# Finds the best vertical-Short moments in a long video.
# Usage: shorts_analyze.py <video_url> <outdir> <target_seconds> <whisper_model|none>
# Scores every candidate window on: loud/energetic audio, a strong first 3 seconds (hook), lines that repeat in the
# song (the chorus), and lively cutting; skips the intro logo and the end screen. Writes outdir/analysis.json.
import array, json, os, re, subprocess, sys, urllib.request, wave

url, outdir, target, model = sys.argv[1], sys.argv[2], float(sys.argv[3]), sys.argv[4]
os.makedirs(outdir, exist_ok=True)
os.chdir(outdir)


def run(args, check=True):
    p = subprocess.run(args, capture_output=True, text=True)
    if check and p.returncode != 0:
        raise SystemExit(f"FAILED: {' '.join(args[:5])}\n{p.stderr[-2000:]}")
    return p


def step(msg):
    print("STEP", msg, flush=True)


step("downloading video")
if not os.path.exists("src.mp4"):
    urllib.request.urlretrieve(url, "src.mp4.part")
    os.replace("src.mp4.part", "src.mp4")
probe = json.loads(run(["ffprobe", "-v", "error", "-show_streams", "-show_format", "-of", "json", "src.mp4"]).stdout)
dur = float(probe["format"]["duration"])
v = next(s for s in probe["streams"] if s["codec_type"] == "video")
W, H = int(v["width"]), int(v["height"])

step("measuring loudness")
run(["ffmpeg", "-y", "-loglevel", "error", "-i", "src.mp4", "-vn", "-ac", "1", "-ar", "8000", "-f", "wav", "a.wav"])
STEP_S = 0.25
energy = []
with wave.open("a.wav") as w:
    n = int(8000 * STEP_S)
    while True:
        frames = w.readframes(n)
        if not frames:
            break
        a = array.array("h", frames)
        energy.append((sum(x * x for x in a[::4]) / max(1, len(a[::4]))) ** 0.5)
peak = max(energy) or 1.0
energy = [e / peak for e in energy]


def e_at(t0, t1):
    i0, i1 = int(t0 / STEP_S), max(int(t0 / STEP_S) + 1, int(t1 / STEP_S))
    seg = energy[i0:i1] or [0]
    return sum(seg) / len(seg)


step("finding cuts")
log = run(["ffmpeg", "-hide_banner", "-i", "src.mp4", "-vf", "select='gt(scene,0.35)',showinfo", "-an", "-f", "null", "-"], check=False).stderr
cuts = [round(float(x), 2) for x in re.findall(r"pts_time:([\d.]+)", log)]

words, segments = [], []
if model != "none":
    step("transcribing (faster-whisper)")
    try:
        from faster_whisper import WhisperModel
        m = WhisperModel(model, device="cpu", compute_type="int8")
        segs, _ = m.transcribe("a.wav", word_timestamps=True, vad_filter=False, condition_on_previous_text=False)
        for s in segs:
            segments.append([s.text.strip(), round(s.start, 2), round(s.end, 2)])
            for wd in (s.words or []):
                words.append([wd.word.strip(), round(wd.start, 2), round(wd.end, 2)])
    except Exception as err:  # transcription is a bonus; scoring still works on audio + cuts
        print("transcription skipped:", err, flush=True)

# Lines heard more than once (chorus / catch phrase): 3-word phrases that repeat.
norm = [re.sub(r"[^a-z']", "", w[0].lower()) for w in words]
grams = {}
for i in range(len(norm) - 2):
    g = " ".join(norm[i:i + 3])
    if len(g) > 6:
        grams.setdefault(g, []).append(i)
in_repeat = [False] * len(words)
for g, idx in grams.items():
    if len(idx) >= 2:
        for i in idx:
            for k in range(3):
                in_repeat[i + k] = True


def repeat_share(t0, t1):
    ix = [i for i, w in enumerate(words) if t0 <= w[1] < t1]
    return sum(in_repeat[i] for i in ix) / len(ix) if ix else 0.0


def text_in(t0, t1):
    return " ".join(w[0] for w in words if t0 <= w[1] < t1)


step("scoring windows")
L = max(10.0, min(target, dur))
skip_head = min(4.0, dur * 0.03)        # intro logo / cold glissando
skip_tail = min(12.0, dur * 0.06)       # outro / end screen
starts = sorted(set([round(s[1], 2) for s in segments] + cuts + [round(x * 1.0, 2) for x in range(int(dur))]))
cands = []
for s in starts:
    if s < skip_head or s + L > dur - skip_tail + 0.01:
        continue
    e = s + L
    # Snap the end to a nearby line end or cut so the Short does not stop mid-word.
    ends = [x[2] for x in segments if abs(x[2] - e) <= 2.5] + [c for c in cuts if abs(c - e) <= 1.5]
    if ends:
        e = min(ends, key=lambda x: abs(x - (s + L)))
    mid_word = any(w[1] < s < w[2] - 0.05 for w in words)
    cut_n = sum(1 for c in cuts if s < c < e)
    cut_rate = cut_n / max(1.0, e - s) * 10  # cuts per 10 s
    score = (0.40 * e_at(s, e) + 0.30 * e_at(s, s + 3) + 0.20 * repeat_share(s, e)
             + 0.10 * min(1.0, cut_rate / 3.0) - (0.15 if mid_word else 0.0))
    cands.append({"start": round(s, 2), "end": round(e, 2), "score": round(score, 4),
                  "reasons": {"energy": round(e_at(s, e), 2), "hook": round(e_at(s, s + 3), 2), "chorus": round(repeat_share(s, e), 2), "cuts": cut_n},
                  "text": text_in(s, e)[:400]})
cands.sort(key=lambda c: -c["score"])
picked = []
for c in cands:
    if all(min(c["end"], p["end"]) - max(c["start"], p["start"]) < 0.3 * L for p in picked):
        picked.append(c)
    if len(picked) == 5:
        break

step("thumbnails")
for i, c in enumerate(picked):
    t = c["start"] + (c["end"] - c["start"]) / 3
    run(["ffmpeg", "-y", "-loglevel", "error", "-ss", f"{t:.2f}", "-i", "src.mp4", "-frames:v", "1", "-vf", "scale=360:-2", "-q:v", "5", f"cand{i}.jpg"])
    c["thumb"] = os.path.abspath(f"cand{i}.jpg")

json.dump({"duration": round(dur, 2), "width": W, "height": H, "cuts": cuts, "segments": segments, "words": words,
           "candidates": picked}, open("analysis.json", "w"))
print("DONE", len(picked), "candidates", flush=True)
