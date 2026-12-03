import {
  BarcodeFormat,
  BinaryBitmap,
  DecodeHintType,
  HTMLCanvasElementLuminanceSource,
  HybridBinarizer,
  MultiFormatReader,
} from '@zxing/library';

export interface BarcodeBar {
  x: number;
  width: number;
  isGuard?: boolean;
}

export interface EncodedBarcode {
  format: 'EAN_13' | 'CODE_128';
  value: string;
  modules: number[]; // 1 = black bar, 0 = white space
  guardIndices?: Set<number>;
}

// ============================================================================
// ISO/IEC 15420: EAN-13 Encoding Tables
// ============================================================================
const EAN13_PARITY_PATTERNS = [
  'LLLLLL', // 0
  'LLGLGG', // 1
  'LLGGLG', // 2
  'LLGGGL', // 3
  'LGLLGG', // 4
  'LGGLLG', // 5
  'LGGGLL', // 6
  'LGLGLG', // 7
  'LGLGGL', // 8
  'LGGLGL', // 9
];

const EAN_L_CODES = [
  '0001101', '0011001', '0010011', '0111101', '0100011',
  '0110001', '0101111', '0111011', '0110111', '0001011',
];

const EAN_G_CODES = [
  '0100111', '0110011', '0011011', '0100001', '0011101',
  '0111001', '0000101', '0010001', '0001001', '0010111',
];

const EAN_R_CODES = [
  '1110010', '1100110', '1101100', '1000010', '1011100',
  '1001110', '1010000', '1000100', '1001000', '1110100',
];

export function computeEan13CheckDigit(first12: string): string {
  let sum = 0;
  for (let i = 0; i < 12; i++) {
    const digit = parseInt(first12[i], 10);
    sum += i % 2 === 0 ? digit : digit * 3;
  }
  const check = (10 - (sum % 10)) % 10;
  return String(check);
}

export function isValidEan13(digits13: string): boolean {
  if (!/^\d{13}$/.test(digits13)) return false;
  return computeEan13CheckDigit(digits13.slice(0, 12)) === digits13[12];
}

export function generateValidIsbn13(): string {
  const randomBody = Math.floor(100000000 + Math.random() * 900000000).toString(); // 9 digits
  const first12 = `978${randomBody}`;
  const check = computeEan13CheckDigit(first12);
  return `978-${randomBody.slice(0, 4)}-${randomBody.slice(4, 9)}-${check}`;
}

function encodeEan13(digits13: string): EncodedBarcode {
  const firstDigit = parseInt(digits13[0], 10);
  const parity = EAN13_PARITY_PATTERNS[firstDigit];
  const modules: number[] = [];
  const guardIndices = new Set<number>();

  const pushPattern = (pattern: string, isGuard = false) => {
    for (let i = 0; i < pattern.length; i++) {
      const bit = pattern[i] === '1' ? 1 : 0;
      if (isGuard && bit === 1) {
        guardIndices.add(modules.length);
      }
      modules.push(bit);
    }
  };

  // Left guard: 101
  pushPattern('101', true);

  // Left 6 digits (digits 1..6)
  for (let i = 0; i < 6; i++) {
    const d = parseInt(digits13[i + 1], 10);
    pushPattern(parity[i] === 'L' ? EAN_L_CODES[d] : EAN_G_CODES[d]);
  }

  // Center guard: 01010
  pushPattern('01010', true);

  // Right 6 digits (digits 7..12)
  for (let i = 7; i < 13; i++) {
    const d = parseInt(digits13[i], 10);
    pushPattern(EAN_R_CODES[d]);
  }

  // Right guard: 101
  pushPattern('101', true);

  return {
    format: 'EAN_13',
    value: digits13,
    modules,
    guardIndices,
  };
}

// ============================================================================
// ISO/IEC 15417: Code 128B Encoding Table (Values 0..106)
// ============================================================================
const CODE128_PATTERNS = [
  '11011001100', '11001101100', '11001100110', '10010011000', '10010001100',
  '10001001100', '10011001000', '10011000100', '10001100100', '11001001000',
  '11001000100', '11000100100', '10110011100', '10011011100', '10011001110',
  '10111001100', '10011101100', '10011100110', '11001110010', '11001011100',
  '11001001110', '11011100100', '11001110100', '11101101110', '11101001100',
  '11100101100', '11100100110', '11101100100', '11100110100', '11100110010',
  '11011011000', '11011000110', '11000110110', '10100011000', '10001011000',
  '10001000110', '10110001000', '10001101000', '10001100010', '11010001000',
  '11000101000', '11000100010', '10110111000', '10110001110', '10001101110',
  '10111011000', '10111000110', '10001110110', '11101110110', '11010001110',
  '11000101110', '11011101000', '11011100010', '11011101110', '11101011000',
  '11101000110', '11100010110', '11101101000', '11101100010', '11100011010',
  '11101111010', '11001000010', '11110001010', '10100110000', '10100001100',
  '10010110000', '10010000110', '10000101100', '10000100110', '10110010000',
  '10110000100', '10011010000', '10011000010', '10000110100', '10000110010',
  '11000010010', '11001010000', '11110111010', '11000010100', '10001111010',
  '10100111100', '10010111100', '10010011110', '10111100100', '10011110100',
  '10011110010', '11110100100', '11110010100', '11110010010', '11011011110',
  '11011110110', '11110110110', '10101111000', '10100011110', '10001011110',
  '10111101000', '10111100010', '11110101000', '11110100010', '10111011110',
  '10111101110', '11101011110', '11110101110', '11010000100', '11010010000',
  '11010011100',
];
const CODE128_STOP_PATTERN = '1100011101011';

function encodeCode128B(rawText: string): EncodedBarcode {
  // Sanitize to printable ASCII 32..126
  const safeText = (rawText || 'STJUDE-0').replace(/[^\x20-\x7E]/g, '').slice(0, 32) || 'STJUDE-0';
  const startCodeB = 104;
  const codes: number[] = [startCodeB];

  let checksum = startCodeB;
  for (let i = 0; i < safeText.length; i++) {
    const val = safeText.charCodeAt(i) - 32;
    codes.push(val);
    checksum += val * (i + 1);
  }
  codes.push(checksum % 103);

  const modules: number[] = [];
  const guardIndices = new Set<number>();

  codes.forEach((code, idx) => {
    const pattern = CODE128_PATTERNS[code];
    const isEdge = idx === 0;
    for (let i = 0; i < pattern.length; i++) {
      const bit = pattern[i] === '1' ? 1 : 0;
      if (isEdge && bit === 1) guardIndices.add(modules.length);
      modules.push(bit);
    }
  });

  // Stop pattern
  for (let i = 0; i < CODE128_STOP_PATTERN.length; i++) {
    const bit = CODE128_STOP_PATTERN[i] === '1' ? 1 : 0;
    if (bit === 1) guardIndices.add(modules.length);
    modules.push(bit);
  }

  return {
    format: 'CODE_128',
    value: safeText,
    modules,
    guardIndices,
  };
}

/**
 * Encodes an ISBN or library identifier into real ISO-compliant EAN-13 or Code 128B modules.
 */
export function encodeBarcode(input: string): EncodedBarcode {
  const trimmed = (input || '').trim();
  const digitsOnly = trimmed.replace(/[^0-9]/g, '');

  // If 13 digits with valid EAN-13 checksum (standard ISBN-13), render true EAN-13
  if (digitsOnly.length === 13 && isValidEan13(digitsOnly)) {
    return encodeEan13(digitsOnly);
  }

  // If 12 digits, append check digit and render true EAN-13
  if (digitsOnly.length === 12) {
    return encodeEan13(digitsOnly + computeEan13CheckDigit(digitsOnly));
  }

  // Otherwise render true Code-128B (supports ISBN-10, call numbers, STJUDE IDs, or non-checksum 13-digit strings)
  const cleanCode = trimmed.replace(/[^0-9A-Za-z\-./]/g, '') || '9780000000002';
  return encodeCode128B(cleanCode);
}

/**
 * Generates proportional, scannable SVG `<rect>` bar coordinates for any ISBN or ID.
 * Automatically reserves quiet zones on both ends so optical readers lock on cleanly.
 */
export function generateBarcodeBars(isbn: string, totalWidth = 260): BarcodeBar[] {
  const encoded = encodeBarcode(isbn);
  const moduleCount = encoded.modules.length;
  // Reserve 10% quiet zone on each side (at least ~18px on 260px width)
  const quietZone = Math.max(14, totalWidth * 0.08);
  const usableWidth = Math.max(40, totalWidth - quietZone * 2);
  const moduleWidth = usableWidth / moduleCount;

  const bars: BarcodeBar[] = [];
  let i = 0;

  while (i < moduleCount) {
    if (encoded.modules[i] === 1) {
      const start = i;
      let isGuard = false;
      while (i < moduleCount && encoded.modules[i] === 1) {
        if (encoded.guardIndices?.has(i)) isGuard = true;
        i++;
      }
      const runLength = i - start;
      bars.push({
        x: Number((quietZone + start * moduleWidth).toFixed(2)),
        width: Number((runLength * moduleWidth).toFixed(2)),
        isGuard,
      });
    } else {
      i++;
    }
  }

  return bars;
}

/**
 * Renders a crisp, high-contrast scannable barcode onto an HTMLCanvasElement.
 * Suitable for both PNG download and self-verification decoding.
 */
export function renderBarcodeToCanvas(
  code: string,
  labelText?: string,
  width = 640,
  height = 200
): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return canvas;

  // Solid crisp white background (critical for quiet zone detection)
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, width, height);

  const encoded = encodeBarcode(code);
  const moduleCount = encoded.modules.length;
  const quietZone = Math.round(width * 0.1);
  const usableWidth = width - quietZone * 2;
  const moduleWidth = usableWidth / moduleCount;

  const barTop = 24;
  const barHeight = labelText ? height - 66 : height - 48;

  ctx.fillStyle = '#000000';
  let i = 0;
  while (i < moduleCount) {
    if (encoded.modules[i] === 1) {
      const start = i;
      while (i < moduleCount && encoded.modules[i] === 1) i++;
      const x = Math.floor(quietZone + start * moduleWidth);
      const w = Math.max(1, Math.ceil((i - start) * moduleWidth));
      ctx.fillRect(x, barTop, w, barHeight);
    } else {
      i++;
    }
  }

  // Human-readable text underneath
  ctx.fillStyle = '#152922';
  ctx.font = 'bold 20px monospace';
  ctx.textAlign = 'center';
  const display = labelText || `${encoded.format === 'EAN_13' ? 'ISBN ' : ''}${encoded.value}`;
  ctx.fillText(display, width / 2, height - 18);

  return canvas;
}

export function renderBarcodeToDataUrl(code: string, labelText?: string): string {
  return renderBarcodeToCanvas(code, labelText).toDataURL('image/png');
}

export function downloadBarcodePng(code: string, title?: string): void {
  const label = title ? `${code} · ${title.slice(0, 26)}` : code;
  const url = renderBarcodeToDataUrl(code, label);
  const link = document.createElement('a');
  link.href = url;
  const safeName = (code || 'barcode').replace(/[^0-9a-zA-Z_-]/g, '');
  link.download = `barcode-${safeName}.png`;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
}

// ============================================================================
// Real Multi-Pass Image Barcode Decoder (ZXing)
// ============================================================================
function createConfiguredReader(): MultiFormatReader {
  const reader = new MultiFormatReader();
  const hints = new Map();
  hints.set(DecodeHintType.TRY_HARDER, true);
  hints.set(DecodeHintType.POSSIBLE_FORMATS, [
    BarcodeFormat.EAN_13,
    BarcodeFormat.EAN_8,
    BarcodeFormat.UPC_A,
    BarcodeFormat.UPC_E,
    BarcodeFormat.CODE_128,
    BarcodeFormat.CODE_39,
    BarcodeFormat.ITF,
    BarcodeFormat.CODABAR,
    BarcodeFormat.QR_CODE,
  ]);
  reader.setHints(hints);
  return reader;
}

function tryDecodeCanvas(canvas: HTMLCanvasElement, reader: MultiFormatReader): string | null {
  try {
    const luminanceSource = new HTMLCanvasElementLuminanceSource(canvas);
    const binaryBitmap = new BinaryBitmap(new HybridBinarizer(luminanceSource));
    const result = reader.decode(binaryBitmap);
    return result.getText();
  } catch {
    return null;
  }
}

/**
 * Decodes a barcode from an image URL / Data URL / Object URL.
 * Runs multiple passes (native size, upscaled with white quiet padding, rotated 90deg, high contrast)
 * so real photos, phone screenshots, and downloaded barcode PNGs all decode reliably.
 */
export async function decodeBarcodeFromImage(imageSrc: string): Promise<string | null> {
  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const image = new Image();
    image.crossOrigin = 'anonymous';
    image.onload = () => resolve(image);
    image.onerror = (err) => reject(err);
    image.src = imageSrc;
  });

  const reader = createConfiguredReader();
  const maxDim = 1200;
  const scale = Math.min(2, maxDim / Math.max(img.width, img.height, 1));
  const targetW = Math.max(200, Math.round(img.width * scale));
  const targetH = Math.max(120, Math.round(img.height * scale));
  const pad = 32; // Extra white quiet zone border helps ZXing when cropped tightly

  // Pass 1: Scaled image with clean white quiet-zone padding
  const canvas = document.createElement('canvas');
  canvas.width = targetW + pad * 2;
  canvas.height = targetH + pad * 2;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(img, pad, pad, targetW, targetH);

  let decoded = tryDecodeCanvas(canvas, reader);
  if (decoded) return decoded;

  // Pass 2: High-contrast grayscale thresholded pass (helps low-contrast camera photos)
  const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const data = imgData.data;
  for (let i = 0; i < data.length; i += 4) {
    const gray = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
    const bw = gray < 135 ? 0 : 255;
    data[i] = bw;
    data[i + 1] = bw;
    data[i + 2] = bw;
  }
  const bwCanvas = document.createElement('canvas');
  bwCanvas.width = canvas.width;
  bwCanvas.height = canvas.height;
  const bwCtx = bwCanvas.getContext('2d');
  if (bwCtx) {
    bwCtx.putImageData(imgData, 0, 0);
    decoded = tryDecodeCanvas(bwCanvas, reader);
    if (decoded) return decoded;
  }

  // Pass 3: Rotate 90 degrees (in case photo was taken vertically)
  const rotCanvas = document.createElement('canvas');
  rotCanvas.width = canvas.height;
  rotCanvas.height = canvas.width;
  const rotCtx = rotCanvas.getContext('2d');
  if (rotCtx) {
    rotCtx.fillStyle = '#FFFFFF';
    rotCtx.fillRect(0, 0, rotCanvas.width, rotCanvas.height);
    rotCtx.translate(rotCanvas.width / 2, rotCanvas.height / 2);
    rotCtx.rotate(Math.PI / 2);
    rotCtx.drawImage(canvas, -canvas.width / 2, -canvas.height / 2);
    decoded = tryDecodeCanvas(rotCanvas, reader);
    if (decoded) return decoded;
  }

  return null;
}
