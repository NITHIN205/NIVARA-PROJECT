#!/usr/bin/env python3
"""Cuts the recordings in assets/voice/raw/<voice> into one clip per spoken line.

Input:  raw/jobs.json (recording name -> lines, in order) and raw/<name>.pcm|wav,
        made by add-voice-recordings.command.
Output: assets/voice/*.mp3 (lines), *.wav (letters and digits) and clips.json
        (line -> file), which js/voice-player.js reads.
Needs numpy and ffmpeg.
"""
import json, os, re, subprocess, sys
import numpy as np

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "assets", "voice")
RAW = os.path.join(ROOT, "raw", "assistant-10")  # one folder per voice
RATE, HOP = 24000, 240  # 10 ms steps
SKIP = {}  # seconds to leave out at the start of a recording


def load(name):
    for ext in (".pcm", ".wav"):
        p = os.path.join(RAW, name + ext)
        if os.path.exists(p):
            data = open(p, "rb").read()
            if ext == ".wav":  # only the sound itself; other data may follow it
                at = data.index(b"data", 12)
                data = data[at + 8: at + 8 + int.from_bytes(data[at + 4: at + 8], "little")]
            data = data[int(SKIP.get(name, 0) * RATE) * 2:]
            return np.frombuffer(data[: len(data) // 2 * 2], "<i2").astype(np.float32) / 32768
    return None


def speech(x):
    """[start, end) steps of each stretch of sound, with every silence kept."""
    n = len(x) // HOP
    level = np.sqrt((x[: n * HOP].reshape(n, HOP) ** 2).mean(1))
    on = level > max(0.0025, np.percentile(level, 95) * 0.03)
    edges = np.flatnonzero(np.diff(np.r_[0, on.astype(int), 0]))
    runs = [r for r in zip(edges[::2], edges[1::2]) if r[1] - r[0] >= 3]
    loud = np.percentile(level, 95)
    return [(int(a), int(b), float(level[a:b].max() / loud)) for a, b in runs]


def trim(runs):
    """Drops quiet breaths before and after the words."""
    stray = lambda r, pause: r[2] < 0.12 and r[1] - r[0] < 30
    while len(runs) > 1 and stray(runs[0], runs[1][0] - runs[0][1]):
        runs = runs[1:]
    while len(runs) > 1 and stray(runs[-1], runs[-1][0] - runs[-2][1]):
        runs = runs[:-1]
    return runs


def split(x, texts):
    """One [start, end) per text: cuts at silences so that each piece is as long
    as its text should take, preferring the longer silences."""
    runs = speech(x)
    n, k = len(runs), len(texts)
    if n < k:
        raise SystemExit(f"only {n} pieces, expected {k}")
    size = [len(t) + 12 for t in texts]
    talk = np.r_[0, np.cumsum([r[1] - r[0] for r in runs])]
    step = talk[-1] / sum(size)
    best = np.full((k + 1, n + 1), np.inf)
    back = np.zeros((k + 1, n + 1), int)
    best[0, 0] = 0
    for i in range(1, k + 1):
        for e in range(i, n + 1):
            pause = runs[e][0] - runs[e - 1][1] if e < n else 0
            for b in range(i - 1, e):
                off = (talk[e] - talk[b]) / (size[i - 1] * step) - 1
                cost = best[i - 1, b] + 4 * off * off - min(pause, 60) / 20
                if cost < best[i, e]:
                    best[i, e], back[i, e] = cost, b
    out, e = [], n
    for i in range(k, 0, -1):
        b = back[i, e]
        part = trim(runs[b:e])
        out.append((part[0][0], part[-1][1]))
        e = b
    return out[::-1]


def cut(x, a, b, before=4, after=8):
    y = x[max(0, a - before) * HOP: (b + after) * HOP].copy()
    f = HOP
    y[:f] *= np.linspace(0, 1, f)
    y[-f * 3:] *= np.linspace(1, 0, f * 3)
    return y


def save(y, path):
    loud = np.sqrt((y[np.abs(y) > 0.01] ** 2).mean())
    y = y * min(0.15 / loud, 0.95 / np.abs(y).max())  # only the volume is changed
    pcm = (y * 32767).astype("<i2").tobytes()
    subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-f", "s16le", "-ar", str(RATE), "-ac", "1", "-i", "-",
                    "-map_metadata", "-1", "-fflags", "+bitexact", "-flags:a", "+bitexact",
                    *(["-b:a", "64k"] if path.endswith("mp3") else []), path], input=pcm, check=True)


sentences = lambda t: re.split(r"(?<=[.!?])\s+", t)
jobs, clips, missing = json.load(open(os.path.join(RAW, "jobs.json"))), {}, []
for name, lines in jobs.items():
    x = load(name)
    if x is None:
        missing.append(name)
        continue
    marks = len(lines) == 36
    parts = [len(sentences(t)) for t in lines]
    print(name, f"{len(x) / RATE:.1f} s,", len(lines), "line(s)")
    if len(lines) == 1:
        runs = trim(speech(x))
        spans = [(runs[0][0], runs[-1][1])]
    else:
        pieces, spans, i = split(x, [t for line in lines for t in sentences(line)]), [], 0
        for n in parts:
            spans.append((pieces[i][0], pieces[i + n - 1][1]))
            i += n
    for i, (line, (a, b)) in enumerate(zip(lines, spans)):
        if line.startswith("~"):  # only there so the other lines sound natural
            continue
        key = line[0] if marks else line
        file = f"char-{key}.wav" if marks else f"{name}{'-' + str(i + 1) if len(lines) > 1 else ''}.mp3"
        save(cut(x, a, b, *((3, 4) if marks else (4, 8))), os.path.join(ROOT, file))
        clips[key] = file
        print(f"   {(b - a) / 100:.2f} s  {key}")
json.dump(clips, open(os.path.join(ROOT, "clips.json"), "w"), indent=1)
print(len(clips), "clips;", "missing: " + ", ".join(missing) if missing else "nothing missing")
