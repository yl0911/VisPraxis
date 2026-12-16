from pathlib import Path

from PIL import Image, ImageDraw


ROOT = Path(__file__).parents[1]
OUTPUT = ROOT / "apps" / "desktop" / "src-tauri" / "icons" / "icon.ico"
SCALE = 4


def scaled(points: list[tuple[int, int]]) -> list[tuple[int, int]]:
    return [(x * SCALE, y * SCALE) for x, y in points]


image = Image.new("RGBA", (256 * SCALE, 256 * SCALE), "#102018")
draw = ImageDraw.Draw(image)
draw.rounded_rectangle((34 * SCALE, 34 * SCALE, 222 * SCALE, 222 * SCALE), radius=44 * SCALE, fill="#9bc9a9")
draw.polygon(scaled([(72, 79), (103, 79), (128, 168), (153, 79), (184, 79), (146, 201), (110, 201)]), fill="#173526")
draw.rectangle((144 * SCALE, 79 * SCALE, 173 * SCALE, 201 * SCALE), fill="#f4faf6")
draw.rounded_rectangle((159 * SCALE, 79 * SCALE, 228 * SCALE, 155 * SCALE), radius=36 * SCALE, fill="#f4faf6")
draw.rounded_rectangle((173 * SCALE, 104 * SCALE, 199 * SCALE, 131 * SCALE), radius=12 * SCALE, fill="#9bc9a9")
image = image.resize((256, 256), Image.Resampling.LANCZOS)
OUTPUT.parent.mkdir(parents=True, exist_ok=True)
image.save(OUTPUT, format="ICO", sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)])
print(OUTPUT)
