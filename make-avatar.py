#!/usr/bin/env python3
"""Draw the Calmwater Perp Carry avatar: deep-teal disc, calm wave, rising tick.

Stdlib only — writes a 512x512 PNG by hand (zlib + struct), no PIL needed.
"""
import math
import struct
import zlib

SIZE = 512


def pixel(x, y):
    cx, cy = SIZE / 2, SIZE / 2
    dx, dy = (x - cx) / cx, (y - cy) / cy
    r = math.hypot(dx, dy)
    # Background: vertical deep-teal gradient.
    t = y / SIZE
    bg = (int(8 + 10 * t), int(47 + 30 * t), int(64 + 36 * t))
    if r > 0.98:
        return bg
    # Disc with a soft rim.
    disc = (13, 84, 102) if r < 0.92 else (24, 130, 148)
    # Calm wave band across the middle.
    wave_y = cy + 46 * math.sin((x / SIZE) * math.pi * 2.2)
    if abs(y - wave_y) < 13 and r < 0.9:
        return (94, 234, 212)
    wave2_y = cy + 86 + 34 * math.sin((x / SIZE) * math.pi * 2.2 + 1.1)
    if abs(y - wave2_y) < 8 and r < 0.88:
        return (45, 180, 175)
    # Rising tick line (the carry), upper half.
    tick_y = cy - 118 + (x / SIZE - 0.5) * -120
    if abs(y - tick_y) < 9 and 0.22 < x / SIZE < 0.8 and r < 0.9:
        return (250, 204, 21)
    # Moon dot.
    if math.hypot(x - SIZE * 0.72, y - SIZE * 0.26) < 26:
        return (240, 249, 255)
    return disc


def chunk(tag, data):
    body = tag + data
    return struct.pack(">I", len(data)) + body + struct.pack(">I", zlib.crc32(body) & 0xFFFFFFFF)


def main():
    rows = []
    for y in range(SIZE):
        row = bytearray([0])
        for x in range(SIZE):
            row.extend(pixel(x, y))
        rows.append(bytes(row))
    png = b"\x89PNG\r\n\x1a\n"
    png += chunk(b"IHDR", struct.pack(">IIBBBBB", SIZE, SIZE, 8, 2, 0, 0, 0))
    png += chunk(b"IDAT", zlib.compress(b"".join(rows), 9))
    png += chunk(b"IEND", b"")
    with open("avatar.png", "wb") as fh:
        fh.write(png)
    print(f"avatar.png {len(png)} bytes")


if __name__ == "__main__":
    main()
