# Panna

Free, private PDF editor and toolkit. Everything runs in the browser (pdf.js renders, pdf-lib writes), so files never leave the device.

## Tools
- **Edit PDF**: edit existing text in its original font, add text, whiteout, highlight, freehand draw, boxes, circles, lines, images, undo/redo, zoom
  - Whiteout can **match the background**: patterned, tinted or textured paper (and scans) carries on through the box instead of a flat colour
  - **Erase permanently**: the text and picture pixels under a whiteout are taken out of the file, not just covered (scanned pictures are repainted; lines edited on a scan are erased this way too)
- **Fill & Sign**: fill AcroForm fields in place (text, checkbox, radio, dropdown), optional "lock form" (flatten), signatures drawn, typed or uploaded (white background removed)
- **Merge**, **Split** (ranges / every N pages / picked pages, ZIP output), **Organize** (reorder, rotate, duplicate, delete, blank pages, add PDFs, extract), **Rotate**
- **Compress** (lossless, or rasterise at 150/100 DPI; refuses to hand back a bigger file)
- **Watermark** (centred or tiled, live preview), **Page numbers** (6 positions, 4 formats)
- **Overlay PDF**: box any part of a page in one PDF and lay it over (or under) chosen pages of another, at any position and size. It's copied as real PDF content, so text stays sharp and keeps its font. Text outside the box is taken out of the copy, not just hidden.
- **Crop PDF**: drag a box, type margins in mm, or trim each page's white edges automatically; crop every page, one page, or chosen pages. Cut-off text is removed from the file by default, not just hidden.
- **Images to PDF**, **PDF to images** (JPG/PNG, 72/150/300 DPI)

## Keeping the original font (src/editor/fonts.js)
pdf.js is opened with `fontExtraProperties: true`, which keeps each embedded font as an OpenType file whose
cmap maps Unicode. The editor shows edited text in that exact font, and the exporter re-embeds the same bytes
with pdf-lib + fontkit. Letters missing from the PDF's subset can come from the full font installed on the
computer (Local Font Access API, Chrome/Edge). Only if neither has a letter does it fall back to the nearest
standard font, and the user is told which letters.

## Develop
```
npm install
npm run dev      # http://localhost:5181
npm run build    # static site in dist/, deploy anywhere
node scripts/make-test-pdf.mjs out.pdf   # sample with embedded fonts, form fields, rotated page
```

## Removing the original text (src/editor/redact.js)
When "Edit text" replaces or deletes a line, saving takes the original glyphs out of the page's content
stream (glyph by glyph, with equal-width gaps so nothing else moves). The page is then rendered with and
without the removal; if a single pixel cluster differs, that page keeps the covered-only version and the
user is told which lines are still in the file. Text inside form XObjects or in unusual font encodings is
left covered rather than guessed at.

## Text that is really a picture (src/editor/ocr.js)
Some PDFs store text as images (scans, or HTML-to-PDF tools that rasterise faded text). Clicking such
text reads every picture on the page with Tesseract OCR, in the browser (engine + English data ship in
public/ocr; nothing is uploaded), and turns each line into a clickable line. Editing one covers it with a
colour-matched box and redraws it in the PDF's main font at the measured size. The old picture stays in
the file under the cover, and the save message says so.

## Live
https://illusionist-creator.github.io/panna/ (every push to master redeploys via GitHub Actions)

## Known limits
- Password-protected PDFs open for viewing but can't be changed.
- Fonts stored as Type3 (drawn shapes) can't be reused, so a standard font stands in and the user is warned.
