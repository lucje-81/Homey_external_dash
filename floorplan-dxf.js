'use strict';

// Floor plans from a DXF drawing (frontend/js/floorplan.js): the drawing is kept, its layers are listed, and a sharp
// SVG is made of the layers chosen, with the lines in one colour (or the drawing's own colours) and its texts.
// The library draws lines, arcs, circles, polylines, splines and blocks; texts (TEXT, MTEXT) are added here.

const { Helper, toSVG } = require('dxf');

const LINE_COLOURS = { light: '#e3e7ee', dark: '#23262d' };
// layers left out at first: dimensions, hatching, furniture
const OFF_AT_FIRST = /dim|maat|bemat|hatch|arce?r|furn|meubel|meubil|mobil/i;

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
// MTEXT carries formatting codes: \P is a new line, {\fArial|b0;...} a font, \H2.5; a height, and so on
const plainText = (s) => String(s ?? '')
  .replace(/\\P/g, ' ')
  .replace(/\\[A-Za-z][^;\\{}]*;/g, '')
  .replace(/\\[~ ]/g, ' ')
  .replace(/[{}]/g, '')
  .replace(/%%[cdp]/gi, (m) => ({ '%%c': 'Ø', '%%d': '°', '%%p': '±' }[m.toLowerCase()]))
  .trim();

function layersOf(contents) {
  const parsed = new Helper(contents).parsed;
  const counts = new Map();
  for (const entity of parsed.entities ?? []) counts.set(entity.layer ?? '0', (counts.get(entity.layer ?? '0') ?? 0) + 1);
  return [...counts.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([name, count]) => ({ name, count, on: !OFF_AT_FIRST.test(name) }));
}

function render(contents, { layers, lines }) {
  const parsed = new Helper(contents).parsed;
  const keep = new Set(Array.isArray(layers) ? layers : []);
  parsed.entities = (parsed.entities ?? []).filter((entity) => keep.has(entity.layer ?? '0'));
  if (parsed.entities.length === 0) throw Object.assign(new Error('Geen lijnen in de gekozen lagen'), { status: 400 });
  let svg = toSVG(parsed);
  const box = svg.match(/viewBox="([-\d.e]+) ([-\d.e]+) ([-\d.e]+) ([-\d.e]+)"/);
  if (!box) throw new Error('De tekening kon niet omgezet worden');
  let [x, y, width, height] = box.slice(1).map(Number);
  if (!(width > 0 && height > 0)) throw Object.assign(new Error('De gekozen lagen hebben geen lijnen om te tekenen'), { status: 400 });
  // a little room around it
  const pad = Math.max(width, height) * 0.02;
  x -= pad; y -= pad; width += pad * 2; height += pad * 2;
  const colour = LINE_COLOURS[lines];
  if (colour) svg = svg.replace(/<g stroke="[^"]*">/g, '<g>').replace('<g stroke="#000000"', `<g stroke="${colour}"`);
  // its own size (in pixels), so it has a shape as an <img>; the lines a little thicker
  const px = 2400;
  svg = svg
    .replace(/viewBox="[^"]*"/, `viewBox="${x} ${y} ${width} ${height}"`)
    .replace('width="100%" height="100%"', `width="${px}" height="${Math.round(px * height / width)}"`)
    .replace('stroke-width="0.1%"', 'stroke-width="0.16%" stroke-linecap="round" stroke-linejoin="round"');
  // the texts: not mirrored like the lines (y goes down in SVG)
  const texts = [];
  for (const entity of parsed.entities) {
    if (entity.type !== 'TEXT' && entity.type !== 'MTEXT') continue;
    const text = plainText(entity.string ?? entity.text);
    const size = entity.textHeight ?? entity.nominalTextHeight ?? entity.height;
    if (!text || !(size > 0) || !Number.isFinite(entity.x) || !Number.isFinite(entity.y)) continue;
    const rotation = Number(entity.rotation) || 0;
    const tx = entity.x, ty = -entity.y;
    texts.push(`<text x="${tx}" y="${ty}" font-size="${size}"${rotation ? ` transform="rotate(${-rotation} ${tx} ${ty})"` : ''}>${esc(text)}</text>`);
  }
  const fill = colour ?? '#8a909c';
  const textGroup = texts.length ? `<g fill="${fill}" stroke="none" font-family="Helvetica, Arial, sans-serif">${texts.join('')}</g>` : '';
  // dark lines: on white paper
  const paper = lines === 'dark' ? `<rect x="${x}" y="${y}" width="${width}" height="${height}" fill="#ffffff"/>` : '';
  svg = svg.replace(/(<svg[^>]*>)/, `$1${paper}`).replace(/<\/svg>\s*$/, `${textGroup}</svg>`);
  return svg;
}

module.exports = { layersOf, render };
