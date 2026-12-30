"""Generate multi-size Windows ICO, tray PNG, and UI brand mark from logo-master.png.

Adds ~8% pure black (#000000) safety padding on all sides and subtle rounded
corners so the crown tip never clips on small taskbar, tray, or installer icons.
"""
from __future__ import annotations

from pathlib import Path
from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parents[1]
BRAND_DIR = ROOT / "assets" / "brand"
MASTER_PATH = BRAND_DIR / "logo-master.png"
ICO_PATH = ROOT / "assets" / "icon.ico"
TRAY_PATH = BRAND_DIR / "tray-icon.png"
MARK_PATH = BRAND_DIR / "logo-mark.png"
ICO_SIZES = [(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)]


def render_padded_square(src: Image.Image, size: int, pad_ratio: float = 0.08, radius_ratio: float = 0.14) -> Image.Image:
    canvas = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    bg = Image.new("RGBA", (size, size), (0, 0, 0, 255))

    inner = max(1, round(size * (1.0 - 2.0 * pad_ratio)))
    # Fit aspect ratio inside inner box (center-anchored)
    sw, sh = src.size
    scale = min(inner / sw, inner / sh)
    nw, nh = max(1, round(sw * scale)), max(1, round(sh * scale))
    resized = src.resize((nw, nh), Image.Resampling.LANCZOS)
    ox = (size - nw) // 2
    oy = (size - nh) // 2
    bg.paste(resized, (ox, oy), resized)

    radius = max(1, round(size * radius_ratio))
    mask = Image.new("L", (size, size), 0)
    draw = ImageDraw.Draw(mask)
    draw.rounded_rectangle((0, 0, size - 1, size - 1), radius=radius, fill=255)
    canvas.paste(bg, (0, 0), mask)
    return canvas


def main() -> None:
    if not MASTER_PATH.is_file():
        raise FileNotFoundError(f"Missing master logo: {MASTER_PATH}")
    src = Image.open(MASTER_PATH).convert("RGBA")

    # Build 256px master icon then save multi-size ICO explicitly
    icon_frames = [render_padded_square(src, w, pad_ratio=0.08, radius_ratio=0.14) for w, _ in ICO_SIZES]
    icon_frames[-1].save(
        ICO_PATH,
        format="ICO",
        sizes=ICO_SIZES,
        append_images=icon_frames[:-1],
    )

    tray_img = render_padded_square(src, 64, pad_ratio=0.08, radius_ratio=0.14)
    tray_img.save(TRAY_PATH, format="PNG")

    mark_img = render_padded_square(src, 256, pad_ratio=0.06, radius_ratio=0.16)
    mark_img.save(MARK_PATH, format="PNG")

    with Image.open(ICO_PATH) as check:
        print(f"ICO saved: {ICO_PATH} sizes={sorted(check.ico.sizes())}")
    print(f"Tray saved: {TRAY_PATH} size={tray_img.size}")
    print(f"Mark saved: {MARK_PATH} size={mark_img.size}")


if __name__ == "__main__":
    main()
