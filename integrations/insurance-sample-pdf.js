'use strict';
// One-page landscape PDF for an Insurance Campaign 1 sample list.
// Pure JavaScript (pdf-lib, standard Helvetica): no browser, no external PDF
// service, nothing written to disk. Text is drawn in the PDF's WinAnsi
// encoding, so every cell is first reduced to characters that encoding has.
// The layout shrinks the type until every row fits on the one page; it never
// drops a row.
const { PDFDocument, StandardFonts, rgb, PDFString } = require('pdf-lib');

const PAGE = Object.freeze({ width: 792, height: 612 });   // US Letter, landscape
const MARGIN = 36;
const COLORS = Object.freeze({
  brand: rgb(0.04, 0.15, 0.27), text: rgb(0.13, 0.15, 0.18), muted: rgb(0.40, 0.43, 0.47),
  rule: rgb(0.82, 0.85, 0.89), head: rgb(0.92, 0.94, 0.97), zebra: rgb(0.97, 0.98, 0.99), link: rgb(0.05, 0.33, 0.70),
});
const FONT_SIZES = Object.freeze([10, 9.5, 9, 8.5, 8, 7.5, 7, 6.5]);
const MAX_CELL_LINES = 2;

const WINANSI_MAP = [[/[‘’‚‛′]/g, "'"], [/[“”„‟″]/g, '"'],
  [/[‐-―−]/g, '-'], [/…/g, '...'], [/[  -   ]/g, ' '], [/•/g, '-'],
  [/[™®©]/g, '']];
/** The text reduced to what the standard fonts can draw (printable ASCII and Latin-1). */
function pdfSafe(value) {
  let text = String(value == null ? '' : value);
  for (const [pattern, replacement] of WINANSI_MAP) text = text.replace(pattern, replacement);
  return text.replace(/[^\x20-\x7E\xA0-\xFF]/g, '').replace(/\s+/g, ' ').trim();
}

/** Word-wrap to `width`; the last allowed line ends with "..." when text remains. */
function wrap(text, font, size, width, maxLines = MAX_CELL_LINES) {
  const words = pdfSafe(text).split(' ').filter(Boolean);
  const lines = [];
  let current = '';
  const fits = value => font.widthOfTextAtSize(value, size) <= width;
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i];
    const next = current ? `${current} ${word}` : word;
    if (fits(next)) { current = next; continue; }
    if (current) lines.push(current);
    current = word;
    while (!fits(current) && current.length > 1) {        // a single word wider than the cell
      let cut = current.length - 1;
      while (cut > 1 && !fits(current.slice(0, cut))) cut -= 1;
      lines.push(current.slice(0, cut));
      current = current.slice(cut);
    }
    if (lines.length >= maxLines) { current = ''; lines.length = maxLines; markCut(lines, font, size, width); return lines; }
  }
  if (current) lines.push(current);
  if (lines.length > maxLines) { lines.length = maxLines; markCut(lines, font, size, width); }
  return lines;
}

function markCut(lines, font, size, width) {
  let last = lines[lines.length - 1];
  while (last && font.widthOfTextAtSize(`${last}...`, size) > width) last = last.slice(0, -1).trimEnd();
  lines[lines.length - 1] = `${last}...`;
}

function layout({ fonts, columns, rows, size, tableWidth }) {
  const pad = size * 0.55;
  const lineHeight = size * 1.25;
  const widths = columns.map(column => column.width * tableWidth);
  const cells = rows.map(row => columns.map((column, index) => {
    const value = column.link ? (row[column.key]?.label || '') : row[column.key];
    return wrap(value, fonts.regular, size, widths[index] - 2 * pad);
  }));
  const heights = cells.map(row => Math.max(1, ...row.map(lines => lines.length)) * lineHeight + 2 * pad);
  const headerLines = columns.map((column, index) => wrap(column.label, fonts.bold, size, widths[index] - 2 * pad));
  const headerHeight = Math.max(1, ...headerLines.map(lines => lines.length)) * lineHeight + 2 * pad;
  return { pad, lineHeight, widths, cells, heights, headerLines, headerHeight,
    total: headerHeight + heights.reduce((sum, height) => sum + height, 0) };
}

/**
 * spec: { title, preparedFor, dateLabel, columns: [{ label, key, width (share), link? }],
 *         rows: [...], footer, signature, createdAt (Date) }
 * Returns { bytes: Uint8Array, fontSize }.
 */
async function renderSamplePdf(spec) {
  const { columns, rows } = spec;
  if (!Array.isArray(rows) || !rows.length) throw new Error('sample PDF needs at least one row');
  const share = columns.reduce((sum, column) => sum + column.width, 0);
  if (Math.abs(share - 1) > 0.001) throw new Error('sample PDF column widths must add up to 1');
  const createdAt = spec.createdAt instanceof Date ? spec.createdAt : new Date();
  const doc = await PDFDocument.create();
  doc.setTitle(pdfSafe(spec.title));
  doc.setAuthor('ScaleLab AI');
  doc.setCreator('ScaleLab AI');
  doc.setProducer('ScaleLab AI');
  doc.setSubject(pdfSafe(spec.preparedFor));
  doc.setCreationDate(createdAt);
  doc.setModificationDate(createdAt);
  const fonts = { regular: await doc.embedFont(StandardFonts.Helvetica), bold: await doc.embedFont(StandardFonts.HelveticaBold) };
  const page = doc.addPage([PAGE.width, PAGE.height]);
  const tableWidth = PAGE.width - 2 * MARGIN;
  const draw = (text, x, y, size, font = fonts.regular, color = COLORS.text) => page.drawText(pdfSafe(text), { x, y, size, font, color });

  // Header: brand, date, title, prepared for.
  let y = PAGE.height - MARGIN - 16;
  draw('ScaleLab AI', MARGIN, y, 17, fonts.bold, COLORS.brand);
  if (spec.dateLabel) {
    const dateText = pdfSafe(spec.dateLabel);
    draw(dateText, PAGE.width - MARGIN - fonts.regular.widthOfTextAtSize(dateText, 9), y + 4, 9, fonts.regular, COLORS.muted);
  }
  y -= 10;
  page.drawLine({ start: { x: MARGIN, y }, end: { x: PAGE.width - MARGIN, y }, thickness: 1.2, color: COLORS.brand });
  y -= 24;
  draw(spec.title, MARGIN, y, 15, fonts.bold, COLORS.text);
  y -= 17;
  draw(spec.preparedFor, MARGIN, y, 10.5, fonts.regular, COLORS.muted);
  y -= 14;

  // Footer block (bottom up): signature, then the source note.
  const footerSize = 7.5;
  const footerLines = wrap(spec.footer || '', fonts.regular, footerSize, tableWidth, 3);
  const footerTop = MARGIN + 14 + footerLines.length * footerSize * 1.3 + 6;

  // Table: the largest type size at which every row fits between header and footer.
  const available = y - footerTop - 6;
  let grid = null;
  for (const size of FONT_SIZES) {
    grid = { size, ...layout({ fonts, columns, rows, size, tableWidth }) };
    if (grid.total <= available) break;
  }
  if (grid.total > available) throw new Error('sample PDF rows do not fit on one page');
  const { size, pad, lineHeight, widths, cells, heights, headerLines, headerHeight } = grid;
  const xs = widths.reduce((acc, width, index) => { acc.push(index ? acc[index - 1] + widths[index - 1] : MARGIN); return acc; }, []);
  const baseline = top => top - pad - size * 0.85;

  page.drawRectangle({ x: MARGIN, y: y - headerHeight, width: tableWidth, height: headerHeight, color: COLORS.head });
  headerLines.forEach((lines, index) => lines.forEach((line, n) => draw(line, xs[index] + pad, baseline(y) - n * lineHeight, size, fonts.bold, COLORS.brand)));
  y -= headerHeight;
  rows.forEach((row, r) => {
    const height = heights[r];
    if (r % 2 === 1) page.drawRectangle({ x: MARGIN, y: y - height, width: tableWidth, height, color: COLORS.zebra });
    columns.forEach((column, index) => {
      const color = column.link ? COLORS.link : COLORS.text;
      cells[r][index].forEach((line, n) => draw(line, xs[index] + pad, baseline(y) - n * lineHeight, size, fonts.regular, color));
      const url = column.link ? String(row[column.key]?.url || '') : '';
      if (/^https:\/\//.test(url) && cells[r][index].length) {
        const textWidth = Math.max(...cells[r][index].map(line => fonts.regular.widthOfTextAtSize(line, size)));
        const annotation = doc.context.register(doc.context.obj({
          Type: 'Annot', Subtype: 'Link', Border: [0, 0, 0],
          Rect: [xs[index] + pad, y - height + pad, xs[index] + pad + textWidth, y - pad],
          A: { Type: 'Action', S: 'URI', URI: PDFString.of(url) },
        }));
        page.node.addAnnot(annotation);
      }
    });
    y -= height;
    page.drawLine({ start: { x: MARGIN, y }, end: { x: PAGE.width - MARGIN, y }, thickness: 0.4, color: COLORS.rule });
  });

  let fy = MARGIN + 14 + (footerLines.length - 1) * footerSize * 1.3;
  for (const line of footerLines) { draw(line, MARGIN, fy, footerSize, fonts.regular, COLORS.muted); fy -= footerSize * 1.3; }
  draw(spec.signature || '', MARGIN, MARGIN, 8.5, fonts.bold, COLORS.brand);
  const bytes = await doc.save({ useObjectStreams: false });
  return { bytes, fontSize: size };
}

module.exports = { PAGE, renderSamplePdf, pdfSafe, wrap };
