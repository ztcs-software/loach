"""Assemble recorded frames into an animated WebP.

Each frame after the first stores only what changed since the previous one,
lossy, with blending off, so it fully replaces that area: no stale residue
builds up the way it does with libwebp's own animation encoder (through ffmpeg
or Pillow). Small status areas far from the main change (the context bar, the
chat title, the Stop button's pulse) may lag up to LAG_MS rather than widen
every frame's rectangle; frames of 0 ms, which browsers may stretch to 100 ms,
are never written. Corners are rounded and transparent, with a faint 1px edge,
like a window.

    python encode.py <framesDir> <out.webp> [quality]
"""
import io
import json
import struct
import sys
from pathlib import Path

import numpy as np
from PIL import Image

frames_dir = Path(sys.argv[1])
out = Path(sys.argv[2])
quality = int(sys.argv[3]) if len(sys.argv) > 3 else 90
RADIUS = 16  # output px
EDGE_ALPHA = 0.10  # white edge line opacity
KEYFRAME_EVERY_MS = 15000  # a full frame now and then wipes the patchwork of lossy rects

meta = json.loads((frames_dir / "frames.json").read_text())


def window_mask(w, h, r):
    """Alpha (0..1, antialiased) for a rounded rectangle, and its 1px edge ring."""
    ys, xs = np.mgrid[0:h, 0:w].astype(np.float32) + 0.5

    def coverage(inset):
        rr = r - inset
        cx = np.clip(xs, inset + rr, w - inset - rr)
        cy = np.clip(ys, inset + rr, h - inset - rr)
        d = np.sqrt((xs - cx) ** 2 + (ys - cy) ** 2)
        inside_round = np.clip(rr - d + 0.5, 0, 1)
        inside_rect = (
            np.clip(xs - inset + 0.5, 0, 1)
            * np.clip(w - inset - xs + 0.5, 0, 1)
            * np.clip(ys - inset + 0.5, 0, 1)
            * np.clip(h - inset - ys + 0.5, 0, 1)
        )
        return np.minimum(inside_round, np.clip(inside_rect, 0, 1))

    outer = coverage(0.0)
    inner = coverage(1.0)
    return outer, np.clip(outer - inner, 0, 1)


def finish(rgb, alpha, edge):
    f = rgb.astype(np.float32)
    f = f * (1 - edge[..., None] * EDGE_ALPHA) + 255 * edge[..., None] * EDGE_ALPHA
    a = (alpha * 255).round().astype(np.uint8)
    return np.dstack([f.round().clip(0, 255).astype(np.uint8), a])


def chunks(data):
    """Yield (fourcc, payload) of a RIFF WEBP file."""
    assert data[:4] == b"RIFF" and data[8:12] == b"WEBP"
    i = 12
    while i < len(data):
        tag = data[i : i + 4]
        size = struct.unpack("<I", data[i + 4 : i + 8])[0]
        yield tag, data[i + 8 : i + 8 + size]
        i += 8 + size + (size & 1)


def chunk(tag, payload):
    pad = b"\0" if len(payload) & 1 else b""
    return tag + struct.pack("<I", len(payload)) + payload + pad


def u24(n):
    return struct.pack("<I", n)[:3]


def encode_rect(rgba):
    """Bitstream chunks (ALPH? + VP8) for one rectangle."""
    img = Image.fromarray(rgba, "RGBA")
    if rgba[..., 3].min() == 255:
        img = img.convert("RGB")
    buf = io.BytesIO()
    img.save(buf, "WEBP", quality=quality, method=6, alpha_quality=100, exact=True)
    parts = [chunk(t, p) for t, p in chunks(buf.getvalue()) if t in (b"ALPH", b"VP8 ", b"VP8L")]
    return b"".join(parts)


GAP = 40  # px of unchanged rows/columns that separate two changed regions
LAG_MS = 240  # longest a small secondary region (say, the context bar) may lag
STRIP_PX = 40  # a secondary region this short (a status line) may lag,
SPOT_PX = 8_000  # and so may one this small (the Stop button's pulse)


def runs(idx, gap):
    """Split sorted indices into [start, end) runs broken by gaps over `gap`."""
    if idx.size == 0:
        return []
    cuts = np.flatnonzero(np.diff(idx) > gap)
    starts = np.r_[idx[0], idx[cuts + 1]]
    ends = np.r_[idx[cuts], idx[-1]] + 1
    return list(zip(starts.tolist(), ends.tolist()))


def regions(diff):
    """Changed regions as (x0, y0, x1, y1, changed pixel count)."""
    out = []
    for r0, r1 in runs(np.flatnonzero(diff.any(axis=1)), GAP):
        band = diff[r0:r1]
        for c0, c1 in runs(np.flatnonzero(band.any(axis=0)), GAP):
            sub = band[:, c0:c1]
            rr = np.flatnonzero(sub.any(axis=1))
            out.append((c0, r0 + rr[0], c1, r0 + rr[-1] + 1, int(sub.sum())))
    return out


def padded(x0, y0, x1, y1):
    pad = 6
    return max(0, x0 - pad) & ~1, max(0, y0 - pad) & ~1, min(W, x1 + pad), min(H, y1 + pad)


def union(rs):
    return min(r[0] for r in rs), min(r[1] for r in rs), max(r[2] for r in rs), max(r[3] for r in rs)


first = np.asarray(Image.open(frames_dir / meta[0]["file"]).convert("RGB"))
H, W = first.shape[:2]
alpha, edge = window_mask(W, H, RADIUS)

anmf = []
shown = None  # the source pixels a viewer has on screen
since_key = 0
pending_ms = 0
total_ms = 0
for n, f in enumerate(meta):
    raw = np.asarray(Image.open(frames_dir / f["file"]).convert("RGB"))
    total_ms += f["ms"]
    if shown is None or since_key >= KEYFRAME_EVERY_MS:
        rect = (0, 0, W, H)
        since_key = 0
        pending_ms = 0
    else:
        rs = regions(np.any(raw != shown, axis=2))
        if not rs:
            anmf[-1][1] += f["ms"]
            since_key += f["ms"]
            continue
        main = max(rs, key=lambda r: r[4])
        now = [
            r
            for r in rs
            if r is main or (r[3] - r[1] > STRIP_PX and (r[2] - r[0]) * (r[3] - r[1]) > SPOT_PX)
        ]
        if len(now) < len(rs) and pending_ms + f["ms"] <= LAG_MS:
            # Draw the real change now; small far-off ones (the context bar,
            # the chat title) ride along a few frames later.
            rect = padded(*union(now))
            pending_ms += f["ms"]
        else:
            rect = padded(*union(rs))
            pending_ms = 0
        since_key += f["ms"]
    x0, y0, x1, y1 = rect
    full = finish(raw[y0:y1, x0:x1], alpha[y0:y1, x0:x1], edge[y0:y1, x0:x1])
    anmf.append([(x0, y0, x1 - x0, y1 - y0, encode_rect(np.ascontiguousarray(full))), f["ms"]])
    if shown is None:
        shown = raw.copy()
    else:
        shown[y0:y1, x0:x1] = raw[y0:y1, x0:x1]
    if n % 100 == 0:
        print(f"encoding {n}/{len(meta)}", file=sys.stderr)

body = b""
body += chunk(b"VP8X", bytes([0x10 | 0x02, 0, 0, 0]) + u24(W - 1) + u24(H - 1))
body += chunk(b"ANIM", bytes([0, 0, 0, 0]) + struct.pack("<H", 0))
for (x, y, w, h, data), ms in anmf:
    # Flags: bit1 = do not blend, bit0 = dispose none.
    payload = u24(x // 2) + u24(y // 2) + u24(w - 1) + u24(h - 1) + u24(ms) + bytes([0b10]) + data
    body += chunk(b"ANMF", payload)
riff = b"RIFF" + struct.pack("<I", 4 + len(body)) + b"WEBP" + body
out.write_bytes(riff)
print(f"{out}: {len(riff) / 1e6:.2f} MB, {len(anmf)} frames, {total_ms / 1000:.1f} s, q{quality}")
