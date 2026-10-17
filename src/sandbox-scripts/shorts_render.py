# Renders a 9:16 Short (1080x1920) from part of a long video.
# Usage: shorts_render.py <manifest.json>
# manifest: video_url, start, end, mode ('smart' | 'crop' | 'blur'), captions [{start,end,text}] (seconds from the
# Short's start), hook {text, seconds}, logo_url?, lufs, true_peak, upload {upload_url, content_type}, cover_upload?
import json, os, re, subprocess, sys, urllib.request

M = json.load(open(sys.argv[1]))
OUT_W, OUT_H, FPS = 1080, 1920, 30
os.makedirs("short", exist_ok=True)
os.chdir("short")


def run(args, check=True, **kw):
    p = subprocess.run(args, capture_output=True, **kw)
    if check and p.returncode != 0:
        err = p.stderr if isinstance(p.stderr, str) else p.stderr.decode("utf8", "replace")
        raise SystemExit(f"FAILED: {' '.join(map(str, args[:6]))}\n{err[-2500:]}")
    return p


def step(msg):
    print("STEP", msg, flush=True)


step("downloading")
cache = M.get("cache_file")
if cache and os.path.exists(cache):
    src = cache
else:
    urllib.request.urlretrieve(M["video_url"], "src.mp4")
    src = "src.mp4"
probe = json.loads(run(["ffprobe", "-v", "error", "-show_streams", "-of", "json", src], text=True).stdout)
v = next(s for s in probe["streams"] if s["codec_type"] == "video")
W, H = int(v["width"]), int(v["height"])
S, E = float(M["start"]), float(M["end"])
D = E - S
mode = M.get("mode", "smart")
cw = min(W, int(round(H * 9 / 16 / 2)) * 2)  # crop width for a full-height 9:16 window

step("cutting")
run(["ffmpeg", "-y", "-loglevel", "error", "-ss", f"{S:.3f}", "-i", src, "-t", f"{D:.3f}", "-c:v", "libx264", "-preset", "veryfast",
     "-crf", "14", "-r", str(FPS), "-c:a", "pcm_s16le", "seg.mov"])

cmd_file = None
if mode == "smart" and cw < W:
    step("tracking the action for the crop")
    # Motion centroid per frame (4 fps, 320 px wide), smoothed: the crop window follows where things move.
    sw = 320
    sh = int(round(H * sw / W / 2)) * 2
    raw = run(["ffmpeg", "-loglevel", "error", "-i", "seg.mov", "-vf", f"fps=4,scale={sw}:{sh},format=gray", "-f", "rawvideo", "-"]).stdout
    fsz = sw * sh
    frames = [raw[i:i + fsz] for i in range(0, len(raw) - fsz + 1, fsz)]
    xs, prev = [], None
    for f in frames:
        if prev is None:
            xs.append(None)
        else:
            col = [0] * sw
            for y in range(0, sh, 2):
                row = y * sw
                for x in range(0, sw, 2):
                    d = f[row + x] - prev[row + x]
                    if d > 18 or d < -18:
                        col[x] += 1
            tot = sum(col)
            xs.append(sum(i * c for i, c in enumerate(col)) / tot if tot > 40 else None)
        prev = f
    # Fill gaps with the last known centre (start at the picture centre), then smooth.
    cx, filled = sw / 2, []
    for x in xs:
        cx = x if x is not None else cx
        filled.append(cx)
    sm, a = [], None
    for x in filled:
        a = x if a is None else a + 0.25 * (x - a)
        sm.append(a)
    half = cw / 2
    lines = []
    for i, x in enumerate(sm):
        px = min(max(x * W / sw - half, 0), W - cw)
        lines.append(f"{i * 0.25:.2f} crop x {int(px)};")
    cmd_file = "crop.cmd"
    open(cmd_file, "w").write("\n".join(lines) + "\n")

step("reframing to 9:16")
if mode == "blur" or cw >= W:
    vf = (f"[0:v]split[a][b];[a]scale={OUT_W}:{OUT_H}:force_original_aspect_ratio=increase,crop={OUT_W}:{OUT_H},boxblur=30:2,eq=brightness=-0.06[bg];"
          f"[b]scale={OUT_W}:-2:flags=lanczos[fg];[bg][fg]overlay=(W-w)/2:(H-h)/2,fps={FPS},setsar=1[v]")
elif cmd_file:
    vf = f"[0:v]sendcmd=f={cmd_file},crop={cw}:{H}:{(W - cw) // 2}:0,scale={OUT_W}:{OUT_H}:flags=lanczos,fps={FPS},setsar=1[v]"
else:
    vf = f"[0:v]crop={cw}:{H}:{(W - cw) // 2}:0,scale={OUT_W}:{OUT_H}:flags=lanczos,fps={FPS},setsar=1[v]"

# Captions (song lines) in the lower third, hook title at the top for the first seconds, optional logo.
font = run(["fc-match", "-f", "%{file}", "Montserrat:black"], text=True).stdout or "DejaVuSans-Bold"
chain, last = [vf], "[v]"
inputs = ["-i", "seg.mov"]
hook = M.get("hook") or {}
if hook.get("text"):
    open("hook.txt", "w", encoding="utf-8").write(hook["text"])
    hs = float(hook.get("seconds", 2.5))
    chain.append(f"{last}drawtext=fontfile='{font}':textfile='hook.txt':expansion=none:x=(w-text_w)/2:y=h*0.10:fontsize=86:"
                 f"fontcolor=white:borderw=8:bordercolor=black@0.9:enable='lt(t,{hs})'[vh]")
    last = "[vh]"
for i, c in enumerate(M.get("captions") or []):
    open(f"cap{i}.txt", "w", encoding="utf-8").write(c["text"])
    chain.append(f"{last}drawtext=fontfile='{font}':textfile='cap{i}.txt':expansion=none:x=(w-text_w)/2:y=h*0.72:fontsize=72:"
                 f"line_spacing=10:fontcolor=white:borderw=7:bordercolor=black@0.9:enable='between(t,{c['start']:.2f},{c['end']:.2f})'[vc{i}]")
    last = f"[vc{i}]"
if M.get("logo_url"):
    urllib.request.urlretrieve(M["logo_url"], "logo.png")
    inputs += ["-loop", "1", "-i", "logo.png"]
    chain.append(f"[1:v]scale={int(OUT_W * 0.18)}:-1,format=rgba[lg];{last}[lg]overlay=W-w-40:60:shortest=1[vl]")
    last = "[vl]"
run(["ffmpeg", "-y", "-loglevel", "error", *inputs, "-filter_complex", ";".join(chain), "-map", last, "-t", f"{D:.3f}",
     "-c:v", "libx264", "-preset", "medium", "-crf", "18", "-pix_fmt", "yuv420p", "-profile:v", "high", "-an", "video.mp4"])

step("mastering audio")
I, TP = M.get("lufs", -14.0), M.get("true_peak", -1.0)
p = run(["ffmpeg", "-hide_banner", "-i", "seg.mov", "-af", f"loudnorm=I={I}:TP={TP}:LRA=11:print_format=json", "-f", "null", "-"], text=True)
meas = json.loads(re.findall(r"\{[^{}]*\}", p.stderr)[-1])
af = (f"loudnorm=I={I}:TP={TP}:LRA=11:measured_I={meas['input_i']}:measured_TP={meas['input_tp']}:measured_LRA={meas['input_lra']}:"
      f"measured_thresh={meas['input_thresh']}:offset={meas['target_offset']}:linear=true,afade=t=in:d=0.12,"
      f"afade=t=out:st={max(0, D - 0.6):.2f}:d=0.6,aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo")
run(["ffmpeg", "-y", "-loglevel", "error", "-i", "seg.mov", "-vn", "-af", af, "-c:a", "aac", "-b:a", "192k", "audio.m4a"])
run(["ffmpeg", "-y", "-loglevel", "error", "-i", "video.mp4", "-i", "audio.m4a", "-map", "0:v", "-map", "1:a", "-c", "copy",
     "-t", f"{D:.3f}", "-movflags", "+faststart", "short.mp4"])

step("checking")
pr = json.loads(run(["ffprobe", "-v", "error", "-show_streams", "-show_format", "-of", "json", "short.mp4"], text=True).stdout)
vs = next(s for s in pr["streams"] if s["codec_type"] == "video")
fdur = float(pr["format"]["duration"])
checks = [
    {"name": "Vertical 1080x1920", "pass": (int(vs["width"]), int(vs["height"])) == (OUT_W, OUT_H), "detail": f"{vs['width']}x{vs['height']}"},
    {"name": "Length 3–90 s (YouTube, Instagram and Facebook all accept it)", "pass": 3 <= fdur <= 90, "detail": f"{fdur:.1f}s"},
    {"name": "Audio present", "pass": any(s["codec_type"] == "audio" for s in pr["streams"]), "detail": "aac 48 kHz"},
]
run(["ffmpeg", "-y", "-loglevel", "error", "-ss", f"{min(1.0, fdur / 3):.2f}", "-i", "short.mp4", "-frames:v", "1", "-q:v", "3", "cover.jpg"])
run(["ffmpeg", "-y", "-loglevel", "error", "-i", "short.mp4", "-vf", f"fps={8 / fdur:.4f},scale=180:-2,tile=8x1:padding=2", "-frames:v", "1", "-q:v", "6", "strip.jpg"])

step("uploading")
uploaded = False
up = M.get("upload")
if up:
    for extra in ([], ["-H", "If-None-Match: *"]):
        r = run(["curl", "-sS", "-f", "-X", "PUT", "-H", f"Content-Type: {up.get('content_type', 'video/mp4')}", *extra, "--upload-file", "short.mp4", up["upload_url"]], check=False)
        if r.returncode == 0:
            uploaded = True
            break
json.dump({"duration": round(fdur, 2), "checks": checks, "uploaded": uploaded, "cover": os.path.abspath("cover.jpg"),
           "strip": os.path.abspath("strip.jpg"), "size": os.path.getsize("short.mp4")}, open("result.json", "w"))
print("DONE", json.dumps({"checks": [c["pass"] for c in checks], "uploaded": uploaded}))
