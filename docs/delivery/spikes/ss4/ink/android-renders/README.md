# Android renders (part B drops files here)

For each fixture render `<fixture>.png` (same names as `out/ts/`): `dense-page`, `highlighter`, `shapes`, and `note20-p0` (page 0 of `fixtures/big-note20.json`).

- Size: the fixture's `width` x `height` in px at 1x (794x1123 for the pages, 750x1200 for `shapes`), opaque white background.
- Feed the fixture's raw points (x, y, t ms, pressure, tilt, orientation) to `androidx.ink` as stylus `StrokeInput`s with the stock brush for the stroke's `brush` field
  (`pressure-pen` -> `StockBrushes.pressurePen()`, `marker` -> `marker()`, `highlighter` -> `highlighter()`), the stroke's `size` and colour (`auto` = black, `#rrggbbaa` = colour with alpha), and `strokeUnitLengthCm = 2.54/96`.
- Draw strokes in `startTime` order, no anti-aliasing tricks, no paper background.
- Then `node diff.mjs` compares them with `out/ts/` and `out/wasm/` and writes `out/diff/`.
