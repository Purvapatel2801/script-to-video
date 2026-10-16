# Technical + visual QC prep for one clip. Usage: clipqc.py <clip_url> <outdir> <expected_duration> <w> <h>
import json, os, re, subprocess, sys, urllib.request
url, outdir, exp_dur, exp_w, exp_h = sys.argv[1], sys.argv[2], float(sys.argv[3]), int(sys.argv[4]), int(sys.argv[5])
os.makedirs(outdir, exist_ok=True)
# Re-QC of the same clip reuses the copy already downloaded into the sandbox (keyed by its Higgsfield URL).
import hashlib, shutil
cache = os.path.join("/home/user/stv/cache", hashlib.sha1(url.encode()).hexdigest() + ".mp4")
os.makedirs(os.path.dirname(cache), exist_ok=True)
clip = os.path.join(outdir, "clip.mp4")
if os.path.exists(cache) and os.path.getsize(cache) > 0:
    print("STEP reusing the clip already in the sandbox", flush=True)
else:
    print("STEP downloading clip into the sandbox", flush=True)
    urllib.request.urlretrieve(url, cache + ".part")
    os.replace(cache + ".part", cache)
shutil.copyfile(cache, clip)

def run(args):
    return subprocess.run(args, capture_output=True, text=True)

probe = json.loads(run(["ffprobe", "-v", "error", "-show_streams", "-show_format", "-of", "json", clip]).stdout)
v = next(s for s in probe["streams"] if s["codec_type"] == "video")
num, den = (v.get("avg_frame_rate") or "0/1").split("/")
fps = float(num) / float(den or 1) if float(den or 1) else 0
dur = float(probe["format"]["duration"])
nb_frames = int(v.get("nb_frames") or round(dur * fps))

# Frame-by-frame scans over every frame: black, frozen, and hard cuts.
log = run(["ffmpeg", "-hide_banner", "-i", clip, "-vf",
           "blackdetect=d=0.2:pix_th=0.10,freezedetect=n=0.003:d=0.8,select='gt(scene,0.45)',showinfo",
           "-an", "-f", "null", "-"]).stderr
black = [(float(a), float(b)) for a, b in re.findall(r"black_start:([\d.]+) black_end:([\d.]+)", log)]
freezes = [float(x) for x in re.findall(r"freeze_duration: ([\d.]+)", log)]
cuts = [round(float(x), 2) for x in re.findall(r"pts_time:([\d.]+)", log)]

# Contact sheets: up to 48 evenly spaced frames, 12 per sheet (4x3), each labelled with its timestamp.
n = min(48, max(12, nb_frames))
font = run(["fc-match", "-f", "%{file}", "Montserrat:bold"]).stdout or "DejaVuSans-Bold"
sheets = []
for q in (4, 7, 10, 14):
    for old in [f for f in os.listdir(outdir) if f.startswith("sheet")]:
        os.remove(os.path.join(outdir, old))
    run(["ffmpeg", "-y", "-loglevel", "error", "-i", clip, "-vf",
         f"fps={n / dur:.5f},scale=320:-2,drawtext=fontfile='{font}':text='%{{pts\\:hms}}':x=6:y=6:fontsize=16:"
         f"fontcolor=white:box=1:boxcolor=black@0.6,tile=4x3:padding=2:margin=2",
         "-q:v", str(q), os.path.join(outdir, "sheet%d.jpg")])
    sheets = sorted(os.path.join(outdir, f) for f in os.listdir(outdir) if f.startswith("sheet"))
    if sheets and max(os.path.getsize(f) for f in sheets) <= 120_000:
        break
sheets = sheets[:4]

# Only real faults are "problems"; small differences (Kling follows the start image's exact shape, gentle holds
# in cartoon motion, a short fade at the very start/end) are "notes" and never fail the clip.
problems, notes = [], []
w, h = int(v["width"]), int(v["height"])
if abs(dur - exp_dur) > 1.0: problems.append(f"duration {dur:.2f}s vs expected {exp_dur:.2f}s")
elif abs(dur - exp_dur) > 0.3: notes.append(f"duration {dur:.2f}s vs {exp_dur:.2f}s")
if abs(w / h - exp_w / exp_h) / (exp_w / exp_h) > 0.04 or min(w, h) < 0.85 * min(exp_w, exp_h):
    problems.append(f"resolution {w}x{h} vs {exp_w}x{exp_h}")
elif (w, h) != (exp_w, exp_h): notes.append(f"resolution {w}x{h} (expected {exp_w}x{exp_h}; scaled in the final edit)")
edge = lambda a, b: a < 0.3 or b > dur - 0.3
long_black = [(a, b) for a, b in black if b - a >= 0.5 or not edge(a, b)]
if long_black: problems.append(f"black frames: {long_black}")
elif black: notes.append(f"short fade at the start/end: {black}")
long_freezes = [f for f in freezes if f >= 1.5]
if long_freezes: problems.append(f"frozen stretches (s): {long_freezes}")
elif freezes: notes.append(f"brief holds (s): {freezes}")
json.dump({"duration": round(dur, 2), "fps": round(fps, 2), "frames": nb_frames, "width": int(v["width"]), "height": int(v["height"]),
           "black": black, "freezes": freezes, "cuts": cuts, "sheets": sheets, "problems": problems, "notes": notes},
          open(os.path.join(outdir, "qc.json"), "w"))
print("OK", json.dumps({"problems": problems, "sheets": len(sheets)}))
