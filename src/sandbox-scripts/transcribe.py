# Word-level transcript of the song (faster-whisper). Usage: transcribe.py <audio_url> <out_json>
import json, subprocess, sys, urllib.request
url, out = sys.argv[1], sys.argv[2]
urllib.request.urlretrieve(url, "song_in")
dur = float(subprocess.check_output(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", "song_in"]).strip())
# Isolate vocals a little: mono 16 kHz, gentle band-pass helps whisper on sung audio.
subprocess.check_call(["ffmpeg", "-y", "-loglevel", "error", "-i", "song_in", "-ac", "1", "-ar", "16000",
                       "-af", "highpass=f=120,lowpass=f=7000", "song16.wav"])
from faster_whisper import WhisperModel
model = WhisperModel(sys.argv[3] if len(sys.argv) > 3 else "small", device="cpu", compute_type="int8")
segments, info = model.transcribe("song16.wav", word_timestamps=True, vad_filter=False, language="en",
                                  condition_on_previous_text=False)
words, segs = [], []
for s in segments:
    segs.append([s.text.strip(), round(s.start, 2), round(s.end, 2)])
    for w in (s.words or []):
        words.append([w.word.strip(), round(w.start, 2), round(w.end, 2)])
json.dump({"duration": round(dur, 2), "words": words, "segments": segs}, open(out, "w"))
print("OK", len(words), "words", dur, "s")
