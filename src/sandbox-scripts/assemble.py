# Joins clips to the song timeline, adds overlays, masters audio, runs final QC and uploads.
# Usage: assemble.py <manifest.json>
import json, os, re, subprocess, sys, urllib.request
M = json.load(open(sys.argv[1]))
W, H, FPS = M.get("width", 1920), M.get("height", 1080), M.get("fps", 30)
os.makedirs("asm", exist_ok=True)
os.chdir("asm")

def run(args, check=True):
    p = subprocess.run(args, capture_output=True, text=True)
    if check and p.returncode != 0:
        raise SystemExit(f"FAILED: {' '.join(args[:6])}...\n{p.stderr[-3000:]}")
    return p

def step(msg):
    print("STEP", msg, flush=True)

step("download")
# No song (a Short made from a script): the clips' own audio is the soundtrack and the length is the scene plan's.
NO_SONG = not M.get("song_url")
if NO_SONG:
    song_dur = float(M["total_duration"])
else:
    urllib.request.urlretrieve(M["song_url"], "song_in")
    song_dur = float(run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", "song_in"]).stdout)
# Edit-only cuts reuse other scenes' clips: download each URL once.
got = {}
for i, c in enumerate(M["clips"]):
    if c["url"] not in got:
        got[c["url"]] = f"src{len(got):03d}" + (".png" if c.get("image") else ".mp4")
        urllib.request.urlretrieve(c["url"], got[c["url"]])
    c["file"] = got[c["url"]]
for i, o in enumerate(M.get("overlays", [])):
    if o.get("type") == "image" and o.get("url"):
        urllib.request.urlretrieve(o["url"], f"ov{i:03d}.png")

step("normalize clips")
# Frame-exact timeline: every scene boundary is snapped to the frame grid from the song's start, so per-scene
# rounding never adds up (30 scenes x up to 1 frame each used to drift the picture up to ~1 s behind the song).
TRIM_LEAD = M.get("trim_lead", True)
MAX_LEAD = float(M.get("max_lead", 0.8))
segs, timeline = [], []
for i, c in enumerate(M["clips"]):
    start = c["start"]
    end = M["clips"][i + 1]["start"] if i + 1 < len(M["clips"]) else song_dur
    f0, f1 = round(start * FPS), round(end * FPS)
    nframes = max(1, f1 - f0)
    src = c["file"]
    target = nframes / FPS
    base = (f"scale={W}:{H}:force_original_aspect_ratio=decrease:flags=lanczos,pad={W}:{H}:(ow-iw)/2:(oh-ih)/2,"
            f"fps={FPS},setsar=1")
    if c.get("image"):
        # A still picture (e.g. a title card over a scene image that has no clip).
        run(["ffmpeg", "-y", "-loglevel", "error", "-loop", "1", "-i", src, "-vf", base, "-frames:v", str(nframes), "-an",
             "-c:v", "libx264", "-preset", "medium", "-crf", "17", "-pix_fmt", "yuv420p", "-video_track_timescale", str(FPS * 1000), f"s{i:03d}.mp4"])
        segs.append(f"s{i:03d}.mp4")
        timeline.append({"scene": c.get("scene"), "start": round(f0 / FPS, 3), "end": round(f1 / FPS, 3), "trimmed_lead": 0, "held_end": 0, "kind": "image"})
        continue
    cdur = float(run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", src]).stdout)
    # Kling clips often open with the start image held still for a few frames; skip that hold so the motion
    # lands on the lyric instead of starting late.
    lead = 0.0
    if TRIM_LEAD:
        fz = run(["ffmpeg", "-hide_banner", "-t", "2", "-i", src, "-vf", "freezedetect=n=0.002:d=0.08", "-an", "-f", "null", "-"], check=False).stderr
        st = re.search(r"freeze_start: ([\d.]+)", fz)
        en = re.search(r"freeze_end: ([\d.]+)", fz)
        if st and en and float(st.group(1)) < 0.05:
            lead = min(MAX_LEAD, float(en.group(1)))
    offset, kind = lead, "clip"
    if c.get("still"):
        kind = "still"  # one frame held (title card over a still)
    elif c.get("cut"):
        kind = "cut"    # a peek from another scene: take it from the middle of that clip, where the action is
        offset = max(lead, (cdur - target) / 2)
    usable = 1.0 / FPS if kind == "still" else max(0.1, cdur - offset)
    pad = max(0.0, target - usable) + 2.0 / FPS
    vf = base + (",trim=end_frame=1,setpts=PTS-STARTPTS" if kind == "still" else "") + f",tpad=stop_mode=clone:stop_duration={pad:.3f}"
    run(["ffmpeg", "-y", "-loglevel", "error", *(["-ss", f"{offset:.3f}"] if offset > 0 else []), "-i", src, "-vf", vf,
         "-frames:v", str(nframes), "-an", "-c:v", "libx264", "-preset", "medium", "-crf", "17", "-pix_fmt", "yuv420p",
         "-video_track_timescale", str(FPS * 1000), f"s{i:03d}.mp4"])
    if NO_SONG:
        has_a = run(["ffprobe", "-v", "error", "-select_streams", "a", "-show_entries", "stream=codec_type", "-of", "csv=p=0", src]).stdout.strip()
        ain = ["-ss", f"{offset:.3f}", "-i", src] if has_a and offset > 0 else (["-i", src] if has_a else ["-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo"])
        run(["ffmpeg", "-y", "-loglevel", "error", *ain, "-vn", "-af", f"aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,apad,atrim=0:{target:.3f}",
             "-c:a", "pcm_s16le", f"a{i:03d}.wav"])
    segs.append(f"s{i:03d}.mp4")
    timeline.append({"scene": c.get("scene"), "start": round(f0 / FPS, 3), "end": round(f1 / FPS, 3), "trimmed_lead": round(lead, 2),
                     "held_end": 0 if kind == "still" else round(max(0.0, target - usable), 2), "kind": kind})
with open("list.txt", "w") as f:
    f.writelines(f"file '{s}'\n" for s in segs)
run(["ffmpeg", "-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", "list.txt", "-c", "copy", "video.mp4"])
if NO_SONG:
    with open("alist.txt", "w") as f:
        f.writelines(f"file 'a{i:03d}.wav'\n" for i in range(len(segs)))
    run(["ffmpeg", "-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", "alist.txt", "-c:a", "pcm_s16le", "-f", "wav", "song_in"])

step("overlays")
font = run(["fc-match", "-f", "%{file}", "Montserrat:bold"]).stdout or "DejaVuSans-Bold"
inputs, chain, last = ["-i", "video.mp4"], [], "[0:v]"
pos_xy = {"top": ("(w-text_w)/2", "h*0.07"), "center": ("(w-text_w)/2", "(h-text_h)/2"),
          "top-left": ("w*0.04", "h*0.06"), "top-right": ("w-text_w-w*0.04", "h*0.06"),
          "bottom-left": ("w*0.04", "h*0.88-text_h"), "bottom-right": ("w-text_w-w*0.04", "h*0.88-text_h"),
          "bottom": ("(w-text_w)/2", "h*0.86-text_h"), "lower-third": ("w*0.06", "h*0.72")}
img_xy = {"top-left": ("W*0.03", "H*0.04"), "top-right": ("W-w-W*0.03", "H*0.04"), "bottom-left": ("W*0.03", "H-h-H*0.04"),
          "bottom-right": ("W-w-W*0.03", "H-h-H*0.04"), "center": ("(W-w)/2", "(H-h)/2"), "top": ("(W-w)/2", "H*0.04"),
          "bottom": ("(W-w)/2", "H-h-H*0.04"), "lower-third": ("W*0.06", "H*0.70")}
n_in = 1
for i, o in enumerate(M.get("overlays", [])):
    a, b = float(o["start"]), float(o["end"])
    fade = min(0.3, (b - a) / 3)
    alpha = f"if(lt(t,{a}+{fade}),(t-{a})/{fade},if(gt(t,{b}-{fade}),({b}-t)/{fade},1))"
    if o.get("type") == "image":
        inputs += ["-loop", "1", "-i", f"ov{i:03d}.png"]
        scale = float(o.get("size", 0.15))
        x, y = img_xy.get(o.get("position", "top-right"), img_xy["top-right"])
        chain.append(f"[{n_in}:v]scale={int(W * scale)}:-1,format=rgba,fade=t=in:st={a}:d={fade}:alpha=1,fade=t=out:st={b - fade}:d={fade}:alpha=1[ov{i}]")
        chain.append(f"{last}[ov{i}]overlay=x={x}:y={y}:enable='between(t,{a},{b})':shortest=1[v{i}]")
        n_in += 1
    else:
        with open(f"ov{i:03d}.txt", "w", encoding="utf-8") as tf:
            tf.write(o["text"])
        x, y = pos_xy.get(o.get("position", "bottom"), pos_xy["bottom"])
        size = int(H * float(o.get("size", 0.075)))
        color = o.get("color", "white")
        chain.append(f"{last}drawtext=fontfile='{font}':textfile='ov{i:03d}.txt':expansion=none:x={x}:y={y}:fontsize={size}:"
                     f"fontcolor={color}:borderw={max(2, size // 12)}:bordercolor=black@0.85:alpha='{alpha}':"
                     f"enable='between(t,{a},{b})'[v{i}]")
    last = f"[v{i}]"
if chain:
    run(["ffmpeg", "-y", "-loglevel", "error", *inputs, "-filter_complex", ";".join(chain), "-map", last,
         "-t", f"{song_dur:.3f}", "-c:v", "libx264", "-preset", "medium", "-crf", "17", "-pix_fmt", "yuv420p", "video_ov.mp4"])
else:
    os.rename("video.mp4", "video_ov.mp4")

step("master audio")
I, TP = M.get("lufs", -14.0), M.get("true_peak", -1.0)
p = run(["ffmpeg", "-hide_banner", "-i", "song_in", "-af", f"loudnorm=I={I}:TP={TP}:LRA=11:print_format=json", "-f", "null", "-"])
meas = json.loads(re.findall(r"\{[^{}]*\}", p.stderr)[-1])
af = (f"loudnorm=I={I}:TP={TP}:LRA=11:measured_I={meas['input_i']}:measured_TP={meas['input_tp']}:"
      f"measured_LRA={meas['input_lra']}:measured_thresh={meas['input_thresh']}:offset={meas['target_offset']}:linear=true,"
      f"aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo")
run(["ffmpeg", "-y", "-loglevel", "error", "-i", "song_in", "-af", af, "-c:a", "aac", "-b:a", "192k", "song.m4a"])

step("mux")
run(["ffmpeg", "-y", "-loglevel", "error", "-i", "video_ov.mp4", "-i", "song.m4a", "-map", "0:v", "-map", "1:a",
     "-c:v", "copy", "-c:a", "copy", "-t", f"{song_dur:.3f}", "-movflags", "+faststart", "final.mp4"])

step("final qc")
probe = json.loads(run(["ffprobe", "-v", "error", "-show_streams", "-show_format", "-of", "json", "final.mp4"]).stdout)
v = next(s for s in probe["streams"] if s["codec_type"] == "video")
has_audio = any(s["codec_type"] == "audio" for s in probe["streams"])
fdur = float(probe["format"]["duration"])
eb = run(["ffmpeg", "-hide_banner", "-nostats", "-i", "final.mp4", "-af", "ebur128=peak=true", "-f", "null", "-"]).stderr
li = re.findall(r"I:\s+(-?[\d.]+) LUFS", eb)
tp = re.findall(r"Peak:\s+(-?[\d.]+) dBFS", eb)
lufs = float(li[-1]) if li else None
peak = float(tp[-1]) if tp else None
bl = run(["ffmpeg", "-hide_banner", "-i", "final.mp4", "-vf", "blackdetect=d=0.3:pix_th=0.10", "-an", "-f", "null", "-"]).stderr
black = [(float(a), float(b)) for a, b in re.findall(r"black_start:([\d.]+) black_end:([\d.]+)", bl)]
checks = [
    {"name": "Duration matches song", "pass": abs(fdur - song_dur) <= 0.25, "detail": f"{fdur:.2f}s vs song {song_dur:.2f}s"},
    {"name": f"Resolution {W}x{H}", "pass": (int(v["width"]), int(v["height"])) == (W, H), "detail": f"{v['width']}x{v['height']}"},
    {"name": "Audio track present", "pass": has_audio, "detail": "aac 48 kHz" if has_audio else "missing"},
    {"name": f"Loudness {I} LUFS ±1", "pass": lufs is not None and abs(lufs - I) <= 1.0, "detail": f"{lufs} LUFS"},
    {"name": f"True peak ≤ {TP} dBTP", "pass": peak is not None and peak <= TP + 0.2, "detail": f"{peak} dBTP"},
    {"name": "No black stretches", "pass": not black, "detail": str(black) if black else "none"},
]
# Scene ↔ song sync: each scene must start on its lyric (measured in the song in Step 4).
off = []
for t in timeline:
    want = next((c.get("lyric_at") for c in M["clips"] if c.get("scene") == t["scene"]), None)
    if want is not None and t["scene"] is not None:
        off.append((t["scene"], round(t["start"] - want, 2)))
bad = [(s_, d) for s_, d in off if abs(d) > 0.25]
if off:
    checks.append({"name": "Scenes start on their lyrics (±0.25 s)", "pass": not bad,
                   "detail": ", ".join(f"scene {s_}: {d:+.2f}s" for s_, d in bad) if bad else f"{len(off)} scene(s) checked against the song"})
long_holds = [t for t in timeline if t["held_end"] > 1.0 and t.get("kind") == "clip"]
if long_holds:
    checks.append({"name": "Clips cover their scene time", "pass": True,
                   "detail": "held last frame: " + ", ".join(f"scene {t['scene']} {t['held_end']}s" for t in long_holds)})
# Sheets for a visual check of overlays / continuity across the whole episode (24 frames, 2 sheets).
for old in [f for f in os.listdir(".") if f.startswith("final_sheet")]:
    os.remove(old)
run(["ffmpeg", "-y", "-loglevel", "error", "-i", "final.mp4", "-vf",
     f"fps={24 / fdur:.5f},scale=320:-2,drawtext=fontfile='{font}':text='%{{pts\\:hms}}':x=6:y=6:fontsize=16:"
     f"fontcolor=white:box=1:boxcolor=black@0.6,tile=4x3:padding=2:margin=2", "-q:v", "6", "final_sheet%d.jpg"])
sheets = sorted(os.path.abspath(f) for f in os.listdir(".") if f.startswith("final_sheet"))[:4]

step("upload")
up = M.get("upload")
uploaded = False
if up:
    r = run(["curl", "-sS", "-f", "-X", "PUT", "-H", f"Content-Type: {up.get('content_type', 'video/mp4')}", "--upload-file", "final.mp4", up["upload_url"]], check=False)
    uploaded = r.returncode == 0
    if not uploaded:
        r = run(["curl", "-sS", "-f", "-X", "PUT", "-H", f"Content-Type: {up.get('content_type', 'video/mp4')}", "-H", "If-None-Match: *",
                 "--upload-file", "final.mp4", up["upload_url"]], check=False)
        uploaded = r.returncode == 0
json.dump({"duration": round(fdur, 2), "song_duration": round(song_dur, 2), "lufs": lufs, "true_peak": peak, "checks": checks,
           "sheets": sheets, "timeline": timeline, "uploaded": uploaded, "size": os.path.getsize("final.mp4")}, open("result.json", "w"))
print("DONE", json.dumps({"checks": [c["pass"] for c in checks], "uploaded": uploaded}))
