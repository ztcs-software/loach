"""Decode every frame of the WebP and compare it with the frame it came from.

Fails when the frame counts differ, or when a frame that stays on screen for
LAG_MS or longer differs from its source by more than lossy coding explains:
a region the encoder left stale.

    python verify.py <framesDir> <file.webp>
"""
import json
import sys
from pathlib import Path

import numpy as np
from PIL import Image

LAG_MS = 240  # encode.py may let small status areas lag this long
BIG = 48  # per-channel error past ordinary lossy coding
MAX_BIG_PX = 1000  # q90 text edges reach a few hundred such pixels

frames_dir, webp = Path(sys.argv[1]), sys.argv[2]
meta = json.loads((frames_dir / "frames.json").read_text())
im = Image.open(webp)
if im.n_frames != len(meta):
    sys.exit(f"{webp}: {im.n_frames} frames, recorded {len(meta)}")

worst_lag, worst_held = (0, None), (0, None)
for i, f in enumerate(meta):
    im.seek(i)
    im.load()
    # Inset past the rounded corners and the edge line encode.py adds.
    got = np.asarray(im.convert("RGBA"))[24:-24, 24:-24, :3].astype(int)
    want = np.asarray(Image.open(frames_dir / f["file"]).convert("RGB"))[24:-24, 24:-24].astype(int)
    big = int((np.abs(got - want).max(axis=2) > BIG).sum())
    if f["ms"] >= LAG_MS:
        worst_held = max(worst_held, (big, i))
    else:
        worst_lag = max(worst_lag, (big, i))

print(f"{webp}: {len(meta)} frames match the recording; worst held frame {worst_held[0]} px off, "
      f"worst short frame {worst_lag[0]} px off (lagging status areas)")
if worst_held[0] > MAX_BIG_PX:
    sys.exit(f"frame {worst_held[1]} stays on screen but {worst_held[0]} px differ from the recording")
