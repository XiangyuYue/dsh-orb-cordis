"""Draw the 阿岚 launcher icon: a glowing orb wrapped by a thin orbit, on an indigo-violet field.

Everything is rendered as a numpy distance field at 2x and downsampled, so the circle and the
orbit get clean antialiased edges without relying on PIL's aliased ellipse rasterizer.
"""

from __future__ import annotations

import sys
from pathlib import Path

import numpy as np
from PIL import Image

SIZE = 1024
SUPERSAMPLE = 2
TOP = np.array([0x4B, 0x4F, 0xE0], dtype=np.float32)
BOTTOM = np.array([0xA0, 0x6B, 0xF0], dtype=np.float32)
SPHERE_RADIUS = 0.225   # of the half canvas
ORBIT_RX = 0.47         # ellipse half axes, normalized
ORBIT_RY = 0.175
ORBIT_TILT_DEG = -19.0
ORBIT_WIDTH = 0.0075    # half thickness


def smoothstep(edge0: float, edge1: float, value: np.ndarray) -> np.ndarray:
    t = np.clip((value - edge0) / (edge1 - edge0), 0.0, 1.0)
    return t * t * (3.0 - 2.0 * t)


def render() -> Image.Image:
    size = SIZE * SUPERSAMPLE
    y, x = np.mgrid[0:size, 0:size].astype(np.float32)
    cx = cy = (size - 1) / 2.0
    dx = (x - cx) / (size / 2.0)
    dy = (y - cy) / (size / 2.0)
    radius = np.sqrt(dx * dx + dy * dy)

    # Background: diagonal gradient, eased so the middle does not read as a flat band.
    t = (x + y) / (2.0 * (size - 1))
    t = t * t * (3.0 - 2.0 * t)
    rgb = TOP[None, None, :] + (BOTTOM - TOP)[None, None, :] * t[:, :, None]
    rgb *= (1.0 - 0.10 * np.clip(radius / 1.35, 0.0, 1.0) ** 2)[:, :, None]

    # Glow behind the orb: this is what makes it read as a light source.
    glow = np.exp(-((radius / 0.52) ** 2)) * 0.20
    rgb = rgb + (255.0 - rgb) * glow[:, :, None]

    # Orbit: rotated ellipse ring, drawn first so the sphere covers the part behind it.
    angle = np.deg2rad(ORBIT_TILT_DEG)
    u = dx * np.cos(angle) + dy * np.sin(angle)
    v = -dx * np.sin(angle) + dy * np.cos(angle)
    ellipse = (u / ORBIT_RX) ** 2 + (v / ORBIT_RY) ** 2
    # Distance to the ellipse in normalized units, good enough for a thin constant-width ring.
    ring_distance = (np.sqrt(ellipse) - 1.0) * min(ORBIT_RX, ORBIT_RY)
    ring = (1.0 - smoothstep(ORBIT_WIDTH * 0.7, ORBIT_WIDTH * 1.45, np.abs(ring_distance))) * 0.92
    rgb = rgb + (255.0 - rgb) * ring[:, :, None]

    # The sphere: white, with the form carried by a gentle shade toward the lower rim.
    sphere = 1.0 - smoothstep(SPHERE_RADIUS - 0.0016, SPHERE_RADIUS + 0.0016, radius)
    inner = np.clip(radius / SPHERE_RADIUS, 0.0, 1.0)
    form = 1.0 - 0.055 * inner ** 2 - 0.075 * np.clip((dy / SPHERE_RADIUS + 1.0) / 2.0, 0.0, 1.0) ** 1.6
    sphere_color = 255.0 * form
    rgb = rgb * (1.0 - sphere[:, :, None]) + sphere_color[:, :, None] * sphere[:, :, None]

    image = Image.fromarray(np.clip(rgb, 0, 255).astype(np.uint8), mode="RGB")
    return image.resize((SIZE, SIZE), Image.LANCZOS)


def main(targets: list[Path]) -> int:
    icon = render()
    for target in targets:
        target.parent.mkdir(parents=True, exist_ok=True)
        icon.resize((512, 512), Image.LANCZOS).save(target, format="PNG", optimize=True)
        print(f"wrote {target}")
    return 0


if __name__ == "__main__":
    sys.exit(main([Path(argument) for argument in sys.argv[1:]]))
