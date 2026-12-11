# Screenshots and GIF

Replace `docs/screenshot.png` with a real capture before publishing.

## Still screenshot

1. Start the app (`docker compose up -d` or local PHP — see README).
2. Open the swipe feed with demo cards (`?demo=1` if needed).
3. Capture the phone-sized viewport (Chrome DevTools device mode works).
4. Save as `docs/screenshot.png` (recommended ~1170×2532 or a cropped 800×1600).

## Short GIF (optional)

```bash
# Example with ffmpeg after recording a screen capture movie
ffmpeg -i capture.mov -vf "fps=12,scale=400:-1:flags=lanczos" -loop 0 docs/demo.gif
```

Or use [LICEcap](https://www.cockos.com/licecap/) / QuickTime + conversion.
Keep the GIF under ~3 MB for GitHub README.
