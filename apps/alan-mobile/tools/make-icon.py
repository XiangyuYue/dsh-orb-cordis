"""Derive the 阿岚 launcher icons from tools/app-icon-source.png.

The source art comes with its own rounded corners (transparent outside the squircle).
HarmonyOS then masks the icon with its own squircle, so shipping that file as-is leaves
four transparent wedges under the mask. This script fits the background gradient on the
opaque border ring and extrapolates it over the transparent corners, so the artwork is
full-bleed, then emits 512x512 PNGs into both resource directories.
"""

from __future__ import annotations

import sys
from pathlib import Path

import numpy as np
from PIL import Image, ImageFilter

SIZE = 512
# The artwork only lives near the centre, so the outer fifth of the frame is pure background.
RING_START = 0.74


def design(x: np.ndarray, y: np.ndarray) -> np.ndarray:
    """Basis for a smooth 2-D surface: a gradient with a gentle vignette needs 4th order."""
    return np.stack(
        [np.ones_like(x), x, y, x * x, y * y, x * y,
         x ** 3, y ** 3, x * x * y, x * y * y,
         x ** 4, y ** 4, x ** 2 * y ** 2],
        axis=-1,
    )


def flatten(im: Image.Image) -> Image.Image:
    """Fill every transparent pixel with the background gradient around it."""
    rgba = np.array(im.convert("RGBA"))
    height, width = rgba.shape[:2]
    # Only fully opaque pixels carry real colour: the source's anti-aliased squircle rim is
    # straight-alpha black, so keeping it would draw a dark arc around the icon.
    opaque = (rgba[:, :, 3] >= 254).astype(np.uint8) * 255
    known = np.array(Image.fromarray(opaque).filter(ImageFilter.MinFilter(5))) > 0
    if known.all():
        return im.convert("RGB")
    yy, xx = np.mgrid[0:height, 0:width]
    xn = (xx - (width - 1) / 2.0) / (width / 2.0)
    yn = (yy - (height - 1) / 2.0) / (height / 2.0)
    ring = known & (np.maximum(np.abs(xn), np.abs(yn)) > RING_START)
    basis_all = design(xn, yn)
    basis_ring = design(xn[ring], yn[ring])
    filled = rgba[:, :, :3].astype(np.float32).copy()
    for channel in range(3):
        samples = rgba[:, :, channel][ring].astype(np.float32)
        coefficients, *_ = np.linalg.lstsq(basis_ring, samples, rcond=None)
        predicted = (basis_all @ coefficients).astype(np.float32)
        filled[:, :, channel] = np.where(known, filled[:, :, channel], predicted)
    # A hair of blur along the old squircle edge hides the transition between real and
    # extrapolated pixels; it never touches the artwork itself.
    blurred = np.array(
        Image.fromarray(np.clip(filled, 0, 255).astype(np.uint8)).filter(ImageFilter.GaussianBlur(2.0))
    ).astype(np.float32)
    band = np.array(
        Image.fromarray((~known).astype(np.uint8) * 255).filter(ImageFilter.MaxFilter(9))
    ) > 0
    filled = np.where(band[:, :, None], blurred, filled)
    return Image.fromarray(np.clip(filled, 0, 255).astype(np.uint8), mode="RGB")


def main(source: Path, targets: list[Path]) -> int:
    if not source.exists():
        print(f"missing source: {source}", file=sys.stderr)
        return 1
    icon = flatten(Image.open(source)).resize((SIZE, SIZE), Image.LANCZOS)
    for target in targets:
        target.parent.mkdir(parents=True, exist_ok=True)
        icon.save(target, format="PNG", optimize=True)
        print(f"wrote {target}")
    return 0


if __name__ == "__main__":
    root = Path(__file__).resolve().parent
    sys.exit(main(root / "app-icon-source.png", [Path(argument) for argument in sys.argv[1:]]))
