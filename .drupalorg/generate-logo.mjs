#!/usr/bin/env node
// Generate the Drupal.org / Project Browser project logo for the Cinatra module.
//
// SOURCE OF TRUTH: the Cinatra design system. The logo is the decided Cinatra
// mark (design assets/logo/next/mark.compact.svg: the mark master with
// relative path commands, same geometry), ink only: the mark in the ink of the
// master (#000) on a full-bleed WHITE (#ffffff) square. No brand colour, no
// gold. The path is the same one the module widget draws (js/cinatra-widget.js
// LOGO_MARK). Square corners, no border: Project Browser applies its own mask
// and renders the tile on its own surface.
//
// OUTPUT (committed alongside this script under .drupalorg/images/):
//   logo.png      512x512, PNG, no animation, <=10 KB (pngquant ~80% quality)
//   logo_svg.txt  the vector master (Project Browser reads this for crisp SVG)
//
// Copy both outputs to the repo root after each run (logo.png / logo_svg.txt
// MUST live at the repo root on the default branch for Project Browser):
//   cp .drupalorg/images/logo.png      ./logo.png
//   cp .drupalorg/images/logo_svg.txt  ./logo_svg.txt
//
// Run:  CINATRA_DESIGN_NODE_MODULES=/absolute/path/to/node_modules \
//         node .drupalorg/generate-logo.mjs
//
// Deps: `sharp`, from the brand tooling. This module is NOT inside a
// package that declares sharp, so a bare `import sharp from "sharp"` cannot be
// resolved here, and ESM does NOT honour NODE_PATH for bare specifiers. Point
// CINATRA_DESIGN_NODE_MODULES at a node_modules directory that has run
// `npm install` and provides sharp; this script resolves sharp from there via
// createRequire. (If
// you instead `npm install sharp` somewhere reachable from this file, the env
// var is optional.) pngquant is shelled out to if present on PATH.

import { writeFileSync, mkdirSync, statSync, unlinkSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";

const here = dirname(fileURLToPath(import.meta.url));
const outDir = join(here, "images");
mkdirSync(outDir, { recursive: true });

// ---- ink-only colours --------------------------------------------------------
const INK = "#000"; //      the fill of the mark master
const WHITE = "#ffffff"; // neutral white ground

// The decided mark, copied verbatim from design assets/logo/next/mark.compact.svg
// (viewBox 0 0 192 192, one evenodd path). Keeping it inline makes this script
// self-contained and deterministic; if the mark changes upstream, re-copy it.
const MARK_BOX = 192;
const MARK_PATH =
  "M191.97 93.64l-.23-4.7-.46-4.69-.69-4.66-.92-4.62-1.15-4.57-1.37-4.51-1.58-4.44-1.81-4.35-2.01-4.26-2.22-4.16-2.42-4.04-2.62-3.92-2.81-3.78-2.99-3.64-3.16-3.5-3.33-3.33-3.5-3.16-3.64-2.99-3.78-2.81-3.92-2.62-4.04-2.42-4.16-2.22-4.26-2.01-4.35-1.81-4.44-1.58-4.51-1.37-4.57-1.15-4.62-.92-4.66-.69-4.69-.46-4.7-.23h-4.72l-4.7.23-4.69.46-4.66.69-4.62.92-4.57 1.15-4.51 1.37-4.44 1.58-4.35 1.81-4.26 2.01-4.16 2.22-4.04 2.42-3.92 2.62-3.78 2.81-3.64 2.99-3.5 3.16-3.33 3.33-3.16 3.5-2.99 3.64-2.81 3.78-2.62 3.92-2.42 4.04-2.22 4.16-2.01 4.26-1.81 4.35-1.58 4.44-1.37 4.51-1.15 4.57-.92 4.62-.69 4.66-.46 4.69-.23 4.7v4.72l.23 4.7.2 2.35.58 4.68.8 4.64 1.29 5.55 14.04-1.68 8.05-.69 5.38-.23 3.74-.03 3.63.07 4.18.22 5.97.57 6.47.97 4.67.93 10.54 2.4 6.4 1.29 8.74 1.52 6.66.95 9.11 1.01 6.86.51 6.97.29 4.67.06 4.73-.06 7.07-.31 7.08-.6 7.03-.91 4.72-.79 6.53-1.31 6.18-1.46 14.5-3.99 3.98-1.01 4.84-.99 3.92-.54.8-4.06.37-2.32.58-4.68.2-2.35.23-4.7zM41.21 107.44l4.38-42.73.34-2.23.52-2.19.67-2.03.98-2.25 1.28-2.25 1.44-1.96 1.5-1.62 1.59-1.35 1.86-1.22 1.85-.88 1.31-.46 1.26-.32 1.42-.23 1.33-.1 23.2-.01 1.14.07 1.17.19 1.83.56 1.33.68 1.51 1.13.89.94 1.01 1.52.58 1.38.28 1.17.21 1.79.39 1 .41.58.52.5.93.54.69.2.71.07 30.5.01 2.1.14 1.55.24 2.12.56 1.45.58 1.46.8 1.3.94 1.04.97 1.06 1.27.93 1.48.81 1.71.66 1.99.54 2.59 5.55 44.59-.15 1.12-.48 1.04-.76.84-.99.57-1.98.44-4.61.7-6.48.67-.73-.06-1.03-.35-.88-.64-.67-.86-.3-.67-.17-.8-4.83-38.62-.16-.71-.29-.66-.41-.6-.52-.5-.94-.55-.69-.21-.72-.07-27.56-.01-2.64-.24-2.11-.44-1.8-.56-1.74-.73-1.42-.74-1.77-1.16-1.91-1.6-1.25-1.32-1.1-1.43-1.41-2.36-.46-.59-.9-.68-.69-.29-.73-.15-6.96-.02-1.09.16-1 .47-.56.47-.47.56-.48 1-.14.72-4.35 42.43-.29 1.15-.56.94-.51.52-.61.41-.67.28-1.08.17-6.44-.55-6.07-.69-.71-.21-.66-.34-.58-.47-.47-.57-.36-.66-.21-.71zM10.25 139.16l2.22 4.16 1.19 2.03 1.23 2.01 2.62 3.92 1.38 1.91 2.9 3.71 3.08 3.57 1.6 1.73 3.33 3.33 1.73 1.6 3.57 3.08 3.71 2.9 1.91 1.38 3.92 2.62 2.01 1.23 2.03 1.19 4.16 2.22 2.11 1.03 4.31 1.91 2.19.88 4.44 1.58 2.24.72 4.54 1.25 4.6 1.04 2.32.43 4.66.69 2.34.26 2.35.2 4.7.23h4.72l4.7-.23 2.35-.2 2.34-.26 4.66-.69 4.62-.92 2.3-.55 4.54-1.25 4.47-1.48 2.21-.82 2.19-.88 4.31-1.91 2.11-1.03 4.16-2.22 4.04-2.42 1.97-1.29 1.95-1.33 3.78-2.81 1.84-1.47 3.57-3.08 1.73-1.6 3.33-3.33 3.16-3.5 1.52-1.8 2.9-3.71 1.38-1.91 2.62-3.92 2.42-4.04 1.13-2.07 2.58-5.21-11.93 3.32-6.32 1.61-7.16 1.59-6.96 1.3-7.91 1.14-5.47.58-7.92.56-7.82.24-7.65-.05-7.71-.32-7.67-.58-9.87-1.09-9.61-1.42-7.01-1.25-6.84-1.38-10.74-2.44-3.62-.72-5.33-.81-5.17-.49-4.81-.21-6.25.06-5.87.35-5.56.55-8.54 1.05z";

// project-logo SVG: the mark spans 405 units (79% of the 512 canvas, the width
// of the earlier logo), centred on a full-bleed white square.
const MARK_SIZE = 405;
const OFFSET = (512 - MARK_SIZE) / 2;
const SCALE = (MARK_SIZE / MARK_BOX).toFixed(5);
const SVG =
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">` +
  `<rect width="512" height="512" fill="${WHITE}"/>` +
  `<g transform="translate(${OFFSET} ${OFFSET}) scale(${SCALE})">` +
  `<path fill="${INK}" fill-rule="evenodd" d="${MARK_PATH}"/></g>` +
  `</svg>`;

// ---- logo_svg.txt (vector master Project Browser can use) -------------------
// Written first: it needs nothing beyond node.
const svgTxtPath = join(outDir, "logo_svg.txt");
writeFileSync(svgTxtPath, SVG + "\n");
console.log("wrote", svgTxtPath);

// sharp is needed only for the raster below. Resolve it from the brand
// tooling's node_modules first (the canonical toolchain), then from this
// module's location.
const require = createRequire(import.meta.url);
const designModules = process.env.CINATRA_DESIGN_NODE_MODULES;
let sharp;
try {
  sharp = designModules ? require(join(designModules, "sharp")) : require("sharp");
} catch {
  console.error(
    "sharp not found: logo.png NOT written. Set CINATRA_DESIGN_NODE_MODULES to a node_modules that provides sharp and run again."
  );
  process.exit(1);
}

// ---- logo.png (512x512 raster) ----------------------------------------------
const rawPng = join(outDir, "logo.raw.png");
const finalPng = join(outDir, "logo.png");
const buf = await sharp(Buffer.from(SVG), { density: 300 }).resize(512, 512).png().toBuffer();
writeFileSync(rawPng, buf);

// Compress under Project Browser's 10 KB guidance with pngquant (lossy ~80%).
let finalBytes;
try {
  execFileSync("pngquant", ["--quality=70-90", "--strip", "--force", "--output", finalPng, rawPng]);
  finalBytes = statSync(finalPng).size;
  console.log("wrote", finalPng, "(pngquant)");
} catch (e) {
  // pngquant unavailable — fall back to the un-quantised PNG and warn.
  writeFileSync(finalPng, buf);
  finalBytes = buf.length;
  console.warn("pngquant not found — wrote un-quantised PNG; install pngquant to meet the <=10 KB guidance");
}
// remove the intermediate
try { unlinkSync(rawPng); } catch {}

const kb = (finalBytes / 1024).toFixed(2);
console.log(`logo.png: 512x512, ${finalBytes} bytes (${kb} KB)`);
if (finalBytes > 10 * 1024) {
  console.warn(`WARNING: logo.png is ${kb} KB, above the ~10 KB Project Browser guidance.`);
}
