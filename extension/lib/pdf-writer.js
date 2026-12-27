/**
 * Pure-JS, zero-dependency PDF 1.4 generator with smart whitespace page breaks.
 * Runs 100% locally in-browser (and in Node.js for tests). Zero external libraries or network calls.
 */

import { sanitizeMetadataText, sanitizeMetadataUrl } from './pii-engine.js';
import { blobToUint8Array, formatTimestamp } from './utils.js';

const PAGE_SIZES_PT = {
  a4: { width: 595.28, height: 841.89 },
  letter: { width: 612, height: 792 },
  legal: { width: 612, height: 1008 }
};

// PDF 1.4 / Acrobat max user-space coordinate is 14,400 pt (200 inches).
const MAX_PDF_PAGE_PT = 14000;

const encoder = new TextEncoder();

// Windows-1252 / PDF WinAnsiEncoding code point map for 0x80..0x9F characters
const WIN_ANSI_EXT = new Map([
  [0x20ac, 0x80], [0x201a, 0x82], [0x0192, 0x83], [0x201e, 0x84], [0x2026, 0x85],
  [0x2020, 0x86], [0x2021, 0x87], [0x02c6, 0x88], [0x2030, 0x89], [0x0160, 0x8a],
  [0x2039, 0x8b], [0x0152, 0x8c], [0x017d, 0x8e], [0x2018, 0x91], [0x2019, 0x92],
  [0x201c, 0x93], [0x201d, 0x94], [0x2022, 0x95], [0x2013, 0x96], [0x2014, 0x97],
  [0x02dc, 0x98], [0x2122, 0x99], [0x0161, 0x9a], [0x203a, 0x9b], [0x0153, 0x9c],
  [0x017e, 0x9e], [0x0178, 0x9f]
]);

/**
 * Encode PDF literal string safely into pure 7-bit ASCII for /WinAnsiEncoding Type1 Helvetica.
 * Non-ASCII WinAnsi bytes (0x80..0xFF) are emitted as 3-digit PDF octal escapes (\ddd) so
 * UTF-8 TextEncoder preserves exact 1:1 byte offsets with zero mojibake.
 * @param {string} text
 * @returns {string}
 */
export function escapePdfString(text) {
  const normalized = String(text || '').replace(/[\r\n\t]+/g, ' ');
  let out = '';
  for (let i = 0; i < normalized.length; i++) {
    const code = normalized.charCodeAt(i);
    if (code === 0x5c) {
      out += '\\\\';
    } else if (code === 0x28) {
      out += '\\(';
    } else if (code === 0x29) {
      out += '\\)';
    } else if (code >= 0x20 && code <= 0x7e) {
      out += normalized[i];
    } else if (code >= 0xa0 && code <= 0xff) {
      out += '\\' + code.toString(8).padStart(3, '0');
    } else if (WIN_ANSI_EXT.has(code)) {
      out += '\\' + WIN_ANSI_EXT.get(code).toString(8).padStart(3, '0');
    } else {
      out += '?';
    }
  }
  return out;
}

/**
 * Compress an RGBA pixel buffer to a lossless PDF 1.4 FlateDecode RGB stream
 * using PNG Up row prediction (/Predictor 12, /Colors 3, /BitsPerComponent 8).
 * Produces razor-sharp text and code on both light and dark UIs with compact file sizes.
 *
 * @param {Uint8ClampedArray | Uint8Array} rgba
 * @param {number} width
 * @param {number} height
 * @returns {Promise<Uint8Array>}
 */
export async function encodeRgbaToFlateRgb(rgba, width, height) {
  const rowRgbBytes = width * 3;
  const stride = rowRgbBytes + 1;
  const raw = new Uint8Array(height * stride);
  let prevRgbRow = null;

  for (let y = 0; y < height; y++) {
    const outRow = y * stride;
    raw[outRow] = 2; // PNG Up filter (Predictor 12)
    const rgbaRow = y * width * 4;
    const curRgbRow = new Uint8Array(rowRgbBytes);

    for (let x = 0, src = rgbaRow, dst = 0; x < width; x++, src += 4, dst += 3) {
      const a = rgba[src + 3];
      if (a === 255) {
        curRgbRow[dst] = rgba[src];
        curRgbRow[dst + 1] = rgba[src + 1];
        curRgbRow[dst + 2] = rgba[src + 2];
      } else if (a === 0) {
        curRgbRow[dst] = 255;
        curRgbRow[dst + 1] = 255;
        curRgbRow[dst + 2] = 255;
      } else {
        const inv = 255 - a;
        curRgbRow[dst] = Math.round((rgba[src] * a + 255 * inv) / 255);
        curRgbRow[dst + 1] = Math.round((rgba[src + 1] * a + 255 * inv) / 255);
        curRgbRow[dst + 2] = Math.round((rgba[src + 2] * a + 255 * inv) / 255);
      }
    }

    if (prevRgbRow === null) {
      raw.set(curRgbRow, outRow + 1);
    } else {
      for (let i = 0; i < rowRgbBytes; i++) {
        raw[outRow + 1 + i] = (curRgbRow[i] - prevRgbRow[i]) & 0xff;
      }
    }
    prevRgbRow = curRgbRow;
  }

  const cs = new CompressionStream('deflate');
  const writer = cs.writable.getWriter();
  const reader = cs.readable.getReader();

  const readAll = (async () => {
    const chunks = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.length;
    }
    const out = new Uint8Array(total);
    let pos = 0;
    for (const c of chunks) {
      out.set(c, pos);
      pos += c.length;
    }
    return out;
  })();

  const writeAll = (async () => {
    const CHUNK = 1024 * 1024;
    for (let off = 0; off < raw.length; off += CHUNK) {
      await writer.write(raw.subarray(off, Math.min(raw.length, off + CHUNK)));
    }
    await writer.close();
  })();

  const [compressed] = await Promise.all([readAll, writeAll]);
  return compressed;
}

/**
 * Score how busy a horizontal pixel row is using trimmed neighbor-delta RMS.
 * Dropping up to 6 sharp column-border jumps makes clean dark/light gaps between text
 * score near 0 even on 3-pane dashboards and IDE layouts with vertical sidebar dividers,
 * while still rejecting short single-word text and code lines.
 */
function scoreRowActivity(rgba, width, height, y, stepX) {
  const rowOffset = y * width * 4;
  const diffs = [];
  let prevIdx = rowOffset;

  for (let x = stepX; x < width; x += stepX) {
    const idx = rowOffset + x * 4;
    const d =
      (Math.abs(rgba[idx] - rgba[prevIdx]) +
        Math.abs(rgba[idx + 1] - rgba[prevIdx + 1]) +
        Math.abs(rgba[idx + 2] - rgba[prevIdx + 2])) /
      3;
    diffs.push(d);
    prevIdx = idx;
  }

  if (diffs.length === 0) return 0;

  const dropCount = diffs.length > 48 ? 6 : diffs.length > 16 ? 4 : 0;
  if (dropCount > 0) {
    diffs.sort((a, b) => a - b);
  }
  const usable = Math.max(1, diffs.length - dropCount);
  let sqSum = 0;
  for (let i = 0; i < usable; i++) {
    const d = diffs[i];
    sqSum += d * d;
  }
  const horizRms = Math.sqrt(sqSum / usable);

  // Small vertical continuity check so a 1px horizontal <hr> divider is penalized vs real blank margin
  let vertPenalty = 0;
  if (y > 0 && y < height - 1) {
    const upOffset = (y - 1) * width * 4;
    let vSum = 0;
    let vCount = 0;
    for (let x = 0; x < width; x += stepX * 2) {
      const i = rowOffset + x * 4;
      const u = upOffset + x * 4;
      vSum +=
        (Math.abs(rgba[i] - rgba[u]) +
          Math.abs(rgba[i + 1] - rgba[u + 1]) +
          Math.abs(rgba[i + 2] - rgba[u + 2])) /
        3;
      vCount++;
    }
    vertPenalty = (vSum / Math.max(1, vCount)) * 0.35;
  }

  return horizRms + vertPenalty;
}

/**
 * Compute smart page break Y positions (in image pixels) so paginated PDFs avoid
 * slicing straight through lines of text whenever a clean whitespace gap exists nearby.
 *
 * @param {Uint8ClampedArray | Uint8Array} rgba - RGBA pixel buffer
 * @param {number} width - Image width in pixels
 * @param {number} height - Image height in pixels
 * @param {number} targetSliceHeight - Nominal page slice height in pixels
 * @param {{ searchBandRatio?: number, varianceThreshold?: number }} [opts]
 * @returns {Array<{ startY: number, endY: number }>}
 */
export function computeSmartPageSlices(rgba, width, height, targetSliceHeight, opts = {}) {
  const nominal = Math.max(100, Math.floor(targetSliceHeight));
  if (height <= nominal) {
    return [{ startY: 0, endY: height }];
  }

  const searchBandRatio = opts.searchBandRatio ?? 0.1;
  const varianceThreshold = opts.varianceThreshold ?? 14;
  const stepX = Math.max(1, Math.floor(width / 180));
  const slices = [];
  let cursorY = 0;

  while (cursorY < height) {
    // Absorb tiny <= 4% trailing tails into the final page to avoid awkward orphan pages
    if (height - cursorY <= Math.ceil(nominal * 1.04)) {
      slices.push({ startY: cursorY, endY: height });
      break;
    }
    const nominalEnd = cursorY + nominal;
    if (nominalEnd >= height) {
      slices.push({ startY: cursorY, endY: height });
      break;
    }

    const searchBand = Math.min(Math.floor(nominal * searchBandRatio), nominal - 60);
    const minSearchY = Math.max(cursorY + 60, nominalEnd - searchBand);

    let bestY = nominalEnd;
    let bestScore = Infinity;

    for (let y = nominalEnd; y >= minSearchY; y -= 2) {
      const v = scoreRowActivity(rgba, width, height, y, stepX);
      const distancePenalty = ((nominalEnd - y) / Math.max(1, searchBand)) * 2.5;
      const score = v + distancePenalty;
      if (v <= varianceThreshold && score < bestScore) {
        bestScore = score;
        bestY = y;
        if (v < 1.2) break;
      }
    }

    slices.push({ startY: cursorY, endY: bestY });
    cursorY = bestY;
  }

  return slices;
}

/**
 * Compute uniform fixed-height slices (when Smart Break is disabled).
 */
export function computeFixedPageSlices(height, targetSliceHeight) {
  const nominal = Math.max(100, Math.floor(targetSliceHeight));
  const slices = [];
  let cursorY = 0;
  while (cursorY < height) {
    const endY = Math.min(height, cursorY + nominal);
    slices.push({ startY: cursorY, endY });
    cursorY = endY;
  }
  return slices;
}

/**
 * Build a spec-compliant PDF 1.4 binary Uint8Array from lossless FlateDecode (/Predictor 12)
 * or JPEG (/DCTDecode) page specs while scrubbing metadata, header, and footer PII.
 * Pure function: runs identically in browser and Node.js.
 */
export function buildPdfFromImages(pages, meta = {}) {
  if (!pages || pages.length === 0) {
    throw new Error('Cannot build PDF with zero pages');
  }

  const chunks = [];
  let byteOffset = 0;
  const pushBytes = (bytes) => {
    chunks.push(bytes);
    byteOffset += bytes.length;
  };
  const pushText = (str) => {
    const buf = new Uint8Array(str.length);
    for (let i = 0; i < str.length; i++) {
      buf[i] = str.charCodeAt(i) & 0xff;
    }
    pushBytes(buf);
  };

  pushText('%PDF-1.4\n');
  pushBytes(new Uint8Array([0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));

  const totalObjects = 4 + pages.length * 3;
  const offsets = new Array(totalObjects + 1).fill(0);

  const startObj = (id) => {
    offsets[id] = byteOffset;
    pushText(`${id} 0 obj\n`);
  };
  const endObj = () => {
    pushText('endobj\n');
  };

  // Obj 1: Catalog
  startObj(1);
  pushText('<< /Type /Catalog /Pages 2 0 R >>\n');
  endObj();

  // Obj 2: Pages
  const pageObjIds = pages.map((_, i) => 5 + i * 3 + 2);
  startObj(2);
  pushText(
    `<< /Type /Pages /Kids [${pageObjIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pages.length} >>\n`
  );
  endObj();

  // Obj 3: Standard Helvetica Font
  startObj(3);
  pushText('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>\n');
  endObj();

  // Obj 4: Document Info (guard against NaN / Invalid Date timestamps)
  let d = new Date(meta.createdAt ?? Date.now());
  if (Number.isNaN(d.getTime())) {
    d = new Date();
  }
  const pad = (n) => String(n).padStart(2, '0');
  const pdfDate =
    `D:${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}` +
    `${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`;

  const scrubMeta = meta.scrubMetadata !== false;
  const rawDocTitle = meta.title || 'DOMScrub Capture';
  const safeDocTitle = (scrubMeta ? sanitizeMetadataText(rawDocTitle) : rawDocTitle).trim() || 'DOMScrub Capture';

  startObj(4);
  pushText(
    `<< /Title (${escapePdfString(safeDocTitle)}) ` +
      `/Creator (DOMScrub Offline Browser Extension) ` +
      `/Producer (DOMScrub Pure-JS Smart PDF Writer) ` +
      `/CreationDate (${pdfDate}) >>\n`
  );
  endObj();

  // Per-page objects
  for (let i = 0; i < pages.length; i++) {
    const p = pages[i];
    const imgObjId = 5 + i * 3;
    const contentObjId = imgObjId + 1;
    const pageObjId = imgObjId + 2;
    const imgBytes = p.imageBytes || p.jpegBytes;
    const filter = p.filter || 'DCTDecode';
    const w = Math.round(p.imgWidth);
    const h = Math.round(p.imgHeight);
    const decodeParms =
      filter === 'FlateDecode' && p.predictor
        ? ` /DecodeParms << /Predictor ${p.predictor} /Colors 3 /BitsPerComponent 8 /Columns ${w} >>`
        : '';

    startObj(imgObjId);
    pushText(
      `<< /Type /XObject /Subtype /Image /Width ${w} /Height ${h} ` +
        `/ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /${filter}${decodeParms} /Length ${imgBytes.length} >>\n` +
        `stream\n`
    );
    pushBytes(imgBytes);
    pushText('\nendstream\n');
    endObj();

    const commands = [];
    commands.push('q');
    commands.push(
      `${p.drawW.toFixed(2)} 0 0 ${p.drawH.toFixed(2)} ${p.drawX.toFixed(2)} ${p.drawY.toFixed(2)} cm`
    );
    commands.push('/Im0 Do');
    commands.push('Q');

    const safeHeader = p.headerText
      ? scrubMeta
        ? sanitizeMetadataText(p.headerText)
        : p.headerText
      : '';
    if (safeHeader) {
      const yTop = p.pageHeightPt - 15;
      commands.push('BT');
      commands.push('/F1 8 Tf');
      commands.push('0.42 0.45 0.50 rg');
      commands.push(`1 0 0 1 ${Math.max(16, p.drawX).toFixed(2)} ${yTop.toFixed(2)} Tm`);
      commands.push(`(${escapePdfString(safeHeader)}) Tj`);
      commands.push('ET');
    }

    const safeFooterLeft = p.footerLeft
      ? scrubMeta
        ? sanitizeMetadataUrl(p.footerLeft)
        : p.footerLeft
      : '';
    if (safeFooterLeft) {
      commands.push('BT');
      commands.push('/F1 8 Tf');
      commands.push('0.42 0.45 0.50 rg');
      commands.push(`1 0 0 1 ${Math.max(16, p.drawX).toFixed(2)} 10 Tm`);
      commands.push(`(${escapePdfString(safeFooterLeft)}) Tj`);
      commands.push('ET');
    }

    if (p.footerRight) {
      const approxTextW = p.footerRight.length * 4.4;
      const rightX = Math.max(16, p.pageWidthPt - Math.max(16, p.drawX) - approxTextW);
      commands.push('BT');
      commands.push('/F1 8 Tf');
      commands.push('0.42 0.45 0.50 rg');
      commands.push(`1 0 0 1 ${rightX.toFixed(2)} 10 Tm`);
      commands.push(`(${escapePdfString(p.footerRight)}) Tj`);
      commands.push('ET');
    }

    const streamBytes = encoder.encode(commands.join('\n') + '\n');
    startObj(contentObjId);
    pushText(`<< /Length ${streamBytes.length} >>\nstream\n`);
    pushBytes(streamBytes);
    pushText('endstream\n');
    endObj();

    startObj(pageObjId);
    pushText(
      `<< /Type /Page /Parent 2 0 R ` +
        `/MediaBox [0 0 ${p.pageWidthPt.toFixed(2)} ${p.pageHeightPt.toFixed(2)}] ` +
        `/Resources << /XObject << /Im0 ${imgObjId} 0 R >> /Font << /F1 3 0 R >> >> ` +
        `/Contents ${contentObjId} 0 R >>\n`
    );
    endObj();
  }

  const xrefOffset = byteOffset;
  pushText(`xref\n0 ${totalObjects + 1}\n`);
  pushText('0000000000 65535 f \n');
  for (let id = 1; id <= totalObjects; id++) {
    const padded = String(offsets[id]).padStart(10, '0');
    pushText(`${padded} 00000 n \n`);
  }

  pushText(
    `trailer\n<< /Size ${totalObjects + 1} /Root 1 0 R /Info 4 0 R >>\n` +
      `startxref\n${xrefOffset}\n%%EOF\n`
  );

  const out = new Uint8Array(byteOffset);
  let pos = 0;
  for (const chunk of chunks) {
    out.set(chunk, pos);
    pos += chunk.length;
  }
  return out;
}

/** Backward-compatible alias */
export const buildPdfFromJpegs = buildPdfFromImages;

/**
 * Preview how many PDF pages a canvas will produce with the selected PDF options.
 */
export function estimatePdfPageCount(imgWidth, imgHeight, options = {}) {
  const layout = options.layout || 'a4';
  if (layout === 'continuous') return 1;

  const base = PAGE_SIZES_PT[layout] || PAGE_SIZES_PT.a4;
  const landscape = options.orientation === 'landscape';
  const pageW = landscape ? base.height : base.width;
  const pageH = landscape ? base.width : base.height;
  const margin = Number(options.marginPt ?? 24);
  const headerFooterExtra = options.includeHeaderFooter ? 16 : 0;

  const contentW = Math.max(40, pageW - margin * 2);
  const contentH = Math.max(40, pageH - Math.max(margin, headerFooterExtra) * 2);
  const pxPerPt = imgWidth / contentW;
  const slicePxH = Math.max(100, contentH * pxPerPt);

  return Math.max(1, Math.ceil(imgHeight / slicePxH));
}

/**
 * Encode a page-sized HTMLCanvasElement either as lossless FlateDecode RGB (sharpest for text and dark UI)
 * or high-quality JPEG (compact for photo-heavy pages or giant single continuous pages).
 */
async function encodeCanvasForPdf(sliceCanvas, quality = 'lossless', jpegQuality = 0.95) {
  const pixelCount = sliceCanvas.width * sliceCanvas.height;
  const canUseLossless =
    quality === 'lossless' &&
    typeof CompressionStream === 'function' &&
    pixelCount <= 20_000_000;

  if (canUseLossless) {
    const sctx = sliceCanvas.getContext('2d', { willReadFrequently: true });
    const { data } = sctx.getImageData(0, 0, sliceCanvas.width, sliceCanvas.height);
    const imageBytes = await encodeRgbaToFlateRgb(data, sliceCanvas.width, sliceCanvas.height);
    return { imageBytes, filter: 'FlateDecode', predictor: 12 };
  }

  const blob = await new Promise((resolve, reject) => {
    sliceCanvas.toBlob(
      (b) => (b ? resolve(b) : reject(new Error('Failed to encode PDF page image'))),
      'image/jpeg',
      jpegQuality
    );
  });
  return { imageBytes: await blobToUint8Array(blob), filter: 'DCTDecode' };
}

/**
 * Export an HTMLCanvasElement to a local PDF Blob.
 */
export async function exportCanvasToPdf(sourceCanvas, options = {}) {
  const layout = options.layout || 'continuous';
  const orientation = options.orientation || 'portrait';
  const marginPt = Number(options.marginPt ?? (layout === 'continuous' ? 0 : 24));
  const smartBreaks = options.smartBreaks !== false;
  const includeHeaderFooter = Boolean(options.includeHeaderFooter);
  const quality = options.quality || 'lossless';
  const jpegQuality = Number(options.jpegQuality ?? 0.95);
  const scrubMeta = options.scrubMetadata !== false;
  const rawTitle = options.title || 'DOMScrub Capture';
  const rawUrl = options.url || '';
  const title = (scrubMeta ? sanitizeMetadataText(rawTitle) : rawTitle).trim() || 'DOMScrub Capture';
  const url = rawUrl ? (scrubMeta ? sanitizeMetadataUrl(rawUrl) : rawUrl) : '';
  const createdAt = options.createdAt || Date.now();

  const imgW = sourceCanvas.width;
  const imgH = sourceCanvas.height;

  const encodeSlice = async (sy, sh) => {
    const sliceCanvas = document.createElement('canvas');
    sliceCanvas.width = imgW;
    sliceCanvas.height = sh;
    const sctx = sliceCanvas.getContext('2d', { alpha: false, willReadFrequently: true });
    sctx.fillStyle = '#ffffff';
    sctx.fillRect(0, 0, imgW, sh);
    sctx.drawImage(sourceCanvas, 0, sy, imgW, sh, 0, 0, imgW, sh);
    return encodeCanvasForPdf(sliceCanvas, quality, jpegQuality);
  };

  const truncate = (str, max) => (str.length > max ? str.slice(0, max - 3) + '...' : str);
  const footerDate = formatTimestamp(createdAt);

  if (layout === 'continuous') {
    const headerExtra = includeHeaderFooter ? 24 : 0;
    const footerExtra = includeHeaderFooter ? 22 : 0;
    const topPad = Math.max(marginPt, headerExtra);
    const bottomPad = Math.max(marginPt, footerExtra);

    let drawW = 595.28 - marginPt * 2;
    let drawH = (imgH / imgW) * drawW;

    const maxDrawH = MAX_PDF_PAGE_PT - topPad - bottomPad;
    if (drawH > maxDrawH) {
      const shrink = maxDrawH / drawH;
      drawH = maxDrawH;
      drawW *= shrink;
    }

    const pageW = drawW + marginPt * 2;
    const pageH = drawH + topPad + bottomPad;

    const encoded = await encodeSlice(0, imgH);
    const pdfBytes = buildPdfFromImages(
      [
        {
          ...encoded,
          imgWidth: imgW,
          imgHeight: imgH,
          pageWidthPt: pageW,
          pageHeightPt: pageH,
          drawX: marginPt,
          drawY: bottomPad,
          drawW,
          drawH,
          headerText: includeHeaderFooter ? truncate(title, 90) : '',
          footerLeft: includeHeaderFooter ? truncate(url || 'Local capture', 75) : '',
          footerRight: includeHeaderFooter ? footerDate : ''
        }
      ],
      { title, createdAt, scrubMetadata: scrubMeta }
    );

    return {
      blob: new Blob([pdfBytes], { type: 'application/pdf' }),
      pageCount: 1
    };
  }

  const base = PAGE_SIZES_PT[layout] || PAGE_SIZES_PT.a4;
  const isLandscape = orientation === 'landscape';
  const pageW = isLandscape ? base.height : base.width;
  const pageH = isLandscape ? base.width : base.height;

  const topPad = Math.max(marginPt, includeHeaderFooter ? 26 : 0);
  const bottomPad = Math.max(marginPt, includeHeaderFooter ? 24 : 0);
  const sidePad = marginPt;

  const contentW = Math.max(40, pageW - sidePad * 2);
  const contentH = Math.max(40, pageH - topPad - bottomPad);

  const pxPerPt = imgW / contentW;
  const targetSlicePxH = Math.floor(contentH * pxPerPt);

  let slices;
  if (smartBreaks && imgH > targetSlicePxH) {
    const sctx = sourceCanvas.getContext('2d', { willReadFrequently: true });
    const imgData = sctx.getImageData(0, 0, imgW, imgH);
    slices = computeSmartPageSlices(imgData.data, imgW, imgH, targetSlicePxH);
  } else {
    slices = computeFixedPageSlices(imgH, targetSlicePxH);
  }

  const pdfPages = [];
  for (let i = 0; i < slices.length; i++) {
    const { startY, endY } = slices[i];
    const sh = Math.max(1, endY - startY);
    const encoded = await encodeSlice(startY, sh);
    const rawDrawH = sh / pxPerPt;
    const fitScale = rawDrawH > contentH ? contentH / rawDrawH : 1;
    const drawW = contentW * fitScale;
    const drawH = rawDrawH * fitScale;
    const drawX = sidePad + (contentW - drawW) / 2;
    const drawY = pageH - topPad - drawH;

    pdfPages.push({
      ...encoded,
      imgWidth: imgW,
      imgHeight: sh,
      pageWidthPt: pageW,
      pageHeightPt: pageH,
      drawX,
      drawY,
      drawW,
      drawH,
      headerText: includeHeaderFooter ? truncate(title, 78) : '',
      footerLeft: includeHeaderFooter ? truncate(url || footerDate, 68) : '',
      footerRight: includeHeaderFooter ? `Page ${i + 1} of ${slices.length}  |  ${footerDate}` : ''
    });
  }

  const pdfBytes = buildPdfFromImages(pdfPages, { title, createdAt, scrubMetadata: scrubMeta });
  return {
    blob: new Blob([pdfBytes], { type: 'application/pdf' }),
    pageCount: pdfPages.length
  };
}

/**
 * Export full-resolution multi-strip captures (for ultra-tall pages that exceeded single-canvas
 * limits) directly into a razor-sharp paginated PDF at full native DPR width, baking Auto-PII
 * redactions and Studio annotations irreversibly onto every slice via renderOverlays.
 */
export async function exportHdStripsToPdf(hdSource, options = {}) {
  const layout = options.layout === 'continuous' ? 'a4' : options.layout || 'a4';
  const orientation = options.orientation || 'portrait';
  const marginPt = Number(options.marginPt ?? 24);
  const smartBreaks = options.smartBreaks !== false;
  const includeHeaderFooter = Boolean(options.includeHeaderFooter);
  const quality = options.quality || 'lossless';
  const jpegQuality = Number(options.jpegQuality ?? 0.95);
  const scrubMeta = options.scrubMetadata !== false;
  const rawTitle = options.title || 'DOMScrub Capture';
  const rawUrl = options.url || '';
  const title = (scrubMeta ? sanitizeMetadataText(rawTitle) : rawTitle).trim() || 'DOMScrub Capture';
  const url = rawUrl ? (scrubMeta ? sanitizeMetadataUrl(rawUrl) : rawUrl) : '';
  const createdAt = options.createdAt || Date.now();

  const { strips, width: fullW, height: fullH, crop = null, renderOverlays = null } = hdSource;
  const regionX = crop ? Math.max(0, Math.round(crop.x)) : 0;
  const regionY = crop ? Math.max(0, Math.round(crop.y)) : 0;
  const imgW = crop ? Math.max(1, Math.min(Math.round(crop.width), fullW - regionX)) : fullW;
  const imgH = crop ? Math.max(1, Math.min(Math.round(crop.height), fullH - regionY)) : fullH;

  const base = PAGE_SIZES_PT[layout] || PAGE_SIZES_PT.a4;
  const isLandscape = orientation === 'landscape';
  const pageW = isLandscape ? base.height : base.width;
  const pageH = isLandscape ? base.width : base.height;

  const topPad = Math.max(marginPt, includeHeaderFooter ? 26 : 0);
  const bottomPad = Math.max(marginPt, includeHeaderFooter ? 24 : 0);
  const sidePad = marginPt;

  const contentW = Math.max(40, pageW - sidePad * 2);
  const contentH = Math.max(40, pageH - topPad - bottomPad);

  const pxPerPt = imgW / contentW;
  const targetSlicePxH = Math.max(100, Math.floor(contentH * pxPerPt));

  const bmpCache = new Map();
  const getStripBitmap = async (idx) => {
    if (bmpCache.has(idx)) return bmpCache.get(idx);
    if (bmpCache.size >= 2) {
      const oldestKey = bmpCache.keys().next().value;
      const oldBmp = bmpCache.get(oldestKey);
      if (oldBmp && typeof oldBmp.close === 'function') oldBmp.close();
      bmpCache.delete(oldestKey);
    }
    const bmp = await createImageBitmap(strips[idx].blob);
    bmpCache.set(idx, bmp);
    return bmp;
  };

  const compositeBand = async (relStartY, bandH) => {
    const absStartY = regionY + relStartY;
    const absEndY = absStartY + bandH;
    const canvas = document.createElement('canvas');
    canvas.width = imgW;
    canvas.height = bandH;
    const ctx = canvas.getContext('2d', { alpha: false, willReadFrequently: true });
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, imgW, bandH);

    for (let s = 0; s < strips.length; s++) {
      const st = strips[s];
      const stTop = st.y;
      const stBottom = st.y + st.height;
      if (stBottom <= absStartY || stTop >= absEndY) continue;

      const ovTop = Math.max(absStartY, stTop);
      const ovBottom = Math.min(absEndY, stBottom);
      const ovH = ovBottom - ovTop;
      if (ovH <= 0) continue;

      const bmp = await getStripBitmap(s);
      ctx.drawImage(
        bmp,
        regionX,
        ovTop - stTop,
        imgW,
        ovH,
        0,
        ovTop - absStartY,
        imgW,
        ovH
      );
    }

    if (typeof renderOverlays === 'function') {
      renderOverlays(ctx, { x: regionX, y: absStartY, width: imgW, height: bandH });
    }
    return canvas;
  };

  const truncate = (str, max) => (str.length > max ? str.slice(0, max - 3) + '...' : str);
  const footerDate = formatTimestamp(createdAt);

  try {
    const slices = [];
    if (!smartBreaks || imgH <= targetSlicePxH) {
      slices.push(...computeFixedPageSlices(imgH, targetSlicePxH));
    } else {
      const stepX = Math.max(1, Math.floor(imgW / 180));
      let cursorY = 0;
      while (cursorY < imgH) {
        if (imgH - cursorY <= Math.ceil(targetSlicePxH * 1.04)) {
          slices.push({ startY: cursorY, endY: imgH });
          break;
        }
        const nominalEnd = cursorY + targetSlicePxH;
        if (nominalEnd >= imgH) {
          slices.push({ startY: cursorY, endY: imgH });
          break;
        }

        const searchBand = Math.min(Math.floor(targetSlicePxH * 0.1), targetSlicePxH - 60);
        const minSearchY = Math.max(cursorY + 60, nominalEnd - searchBand);
        const bandH = nominalEnd - minSearchY + 1;
        const bandCanvas = await compositeBand(minSearchY, bandH);
        const bandData = bandCanvas
          .getContext('2d', { willReadFrequently: true })
          .getImageData(0, 0, imgW, bandH).data;

        let bestY = nominalEnd;
        let bestScore = Infinity;
        for (let localY = bandH - 1; localY >= 0; localY -= 2) {
          const v = scoreRowActivity(bandData, imgW, bandH, localY, stepX);
          const distPenalty = ((bandH - 1 - localY) / Math.max(1, bandH)) * 2.5;
          const score = v + distPenalty;
          if (v <= 14 && score < bestScore) {
            bestScore = score;
            bestY = minSearchY + localY;
            if (v < 1.2) break;
          }
        }

        slices.push({ startY: cursorY, endY: bestY });
        cursorY = bestY;
      }
    }

    const pdfPages = [];
    for (let i = 0; i < slices.length; i++) {
      const { startY, endY } = slices[i];
      const sh = Math.max(1, endY - startY);
      const pageCanvas = await compositeBand(startY, sh);
      const encoded = await encodeCanvasForPdf(pageCanvas, quality, jpegQuality);

      const rawDrawH = sh / pxPerPt;
      const fitScale = rawDrawH > contentH ? contentH / rawDrawH : 1;
      const drawW = contentW * fitScale;
      const drawH = rawDrawH * fitScale;
      const drawX = sidePad + (contentW - drawW) / 2;
      const drawY = pageH - topPad - drawH;

      pdfPages.push({
        ...encoded,
        imgWidth: imgW,
        imgHeight: sh,
        pageWidthPt: pageW,
        pageHeightPt: pageH,
        drawX,
        drawY,
        drawW,
        drawH,
        headerText: includeHeaderFooter ? truncate(title, 78) : '',
        footerLeft: includeHeaderFooter ? truncate(url || footerDate, 68) : '',
        footerRight: includeHeaderFooter ? `Page ${i + 1} of ${slices.length}  |  ${footerDate}` : ''
      });
    }

    const pdfBytes = buildPdfFromImages(pdfPages, { title, createdAt, scrubMetadata: scrubMeta });
    return {
      blob: new Blob([pdfBytes], { type: 'application/pdf' }),
      pageCount: pdfPages.length
    };
  } finally {
    for (const bmp of bmpCache.values()) {
      if (bmp && typeof bmp.close === 'function') bmp.close();
    }
    bmpCache.clear();
  }
}
