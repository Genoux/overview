#!/usr/bin/env python3
"""Draws the app icon (the viewfinder) on a 32-cell grid and writes it to app/src-tauri/icons at whole-cell scales,
so every size stays sharp. Standard library only."""
import struct
import zlib
from pathlib import Path

GRID = 32
MARGIN, ARM, STROKE, CENTER = 6, 7, 4, 6
COLORS = {
    "t": (0x1D, 0x1E, 0x21), "tL": (0x2E, 0x2F, 0x33), "tD": (0x15, 0x16, 0x18),
    "m": (0x8D, 0x90, 0x96), "mL": (0xC0, 0xC3, 0xC8), "mD": (0x5F, 0x62, 0x68),
    "a": (0x88, 0x8F, 0xF7), "aL": (0xB4, 0xB9, 0xFF), "aD": (0x5C, 0x63, 0xD6),
}
SIZES = {"32x32.png": 1, "128x128.png": 4, "icon.png": 16}


def blank():
    return [[None] * GRID for _ in range(GRID)]


def rect(grid, x, y, width, height, tone):
    for row in range(y, y + height):
        for col in range(x, x + width):
            grid[row][col] = tone


def tile():
    grid, radius, middle = blank(), round(GRID * 0.18), (GRID - 1) / 2
    for y in range(GRID):
        for x in range(GRID):
            dx = max(0, abs(x - middle) - (middle - radius))
            dy = max(0, abs(y - middle) - (middle - radius))
            if dx * dx + dy * dy <= radius * radius:
                grid[y][x] = "t"
    for x in range(GRID):
        column = [y for y in range(GRID) if grid[y][x]]
        if column:
            grid[column[0]][x], grid[column[-1]][x] = "tL", "tD"
    return grid


def viewfinder():
    grid, far = blank(), GRID - MARGIN
    for x, y in [(MARGIN, MARGIN), (far - ARM, MARGIN), (MARGIN, far - ARM), (far - ARM, far - ARM)]:
        rect(grid, x, y if y == MARGIN else far - STROKE, ARM, STROKE, "m")
        rect(grid, x if x == MARGIN else far - STROKE, y, STROKE, ARM, "m")
    start = (GRID - CENTER) // 2
    rect(grid, start, start, CENTER, CENTER, "a")
    return grid


def bevel(grid):
    """The top cell of every vertical run is lit and the bottom one dark, as on the map's slabs."""
    def shade(x, y):
        tone = grid[y][x]
        if not tone:
            return None
        above = y > 0 and grid[y - 1][x] == tone
        below = y < GRID - 1 and grid[y + 1][x] == tone
        return tone + "L" if below and not above else tone + "D" if above and not below else tone
    return [[shade(x, y) for x in range(GRID)] for y in range(GRID)]


def png(pixels, scale):
    size = GRID * scale
    rows = b"".join(
        b"\x00" + b"".join(
            bytes(COLORS[pixels[y // scale][x // scale]] + (255,)) if pixels[y // scale][x // scale] else b"\x00\x00\x00\x00"
            for x in range(size))
        for y in range(size))
    chunk = lambda kind, data: struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))
    header = struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header) + chunk(b"IDAT", zlib.compress(rows, 9)) + chunk(b"IEND", b"")


def main():
    mark = bevel(viewfinder())
    pixels = [[mark[y][x] or cell for x, cell in enumerate(line)] for y, line in enumerate(tile())]
    folder = Path(__file__).resolve().parent.parent / "app" / "src-tauri" / "icons"
    for name, scale in SIZES.items():
        (folder / name).write_bytes(png(pixels, scale))
        print(f"{name}: {GRID * scale}px")


if __name__ == "__main__":
    main()
