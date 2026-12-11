const { execFile } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');

const uploadDir = path.join(__dirname, '..', '..', 'uploads', 'products');
const MAX_BYTES = 15 * 1024 * 1024;
const MAX_OUTPUT = 20 * 1024 * 1024;
let active = 0;

function imageError(message, status = 400) {
  return Object.assign(new Error(message), { status });
}

// Inspect the actual bytes, not the filename or client-supplied MIME type.
// Only raster image coders are enabled here; no SVG, PDF or remote URLs.
function detectFormat(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 12) return null;
  const ascii = (start, end) => bytes.toString('ascii', start, end);
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'JPEG';
  if (bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) return 'PNG';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'WEBP';
  if (['GIF87a', 'GIF89a'].includes(ascii(0, 6))) return 'GIF';
  if (ascii(0, 2) === 'BM') return 'BMP';
  if (['49492a00', '4d4d002a', '49492b00', '4d4d002b'].includes(bytes.subarray(0, 4).toString('hex'))) return 'TIFF';
  if (bytes.subarray(0, 4).equals(Buffer.from([0,0,1,0]))) return 'ICO';
  if (ascii(4, 8) === 'ftyp') {
    const boxSize = bytes.readUInt32BE(0);
    const brands = [ascii(8, 12)];
    for (let i = 16; i + 4 <= Math.min(boxSize, bytes.length, 256); i += 4) brands.push(ascii(i, i + 4));
    if (brands.some(b => ['avif', 'avis'].includes(b))) return 'AVIF';
    if (brands.some(b => ['heic','heix','hevc','hevx','heim','heis','hevm','hevs','mif1','msf1'].includes(b))) return 'HEIC';
  }
  return null;
}

function encodeWebp(bytes, format) {
  // ImageMagick 6: convert; ImageMagick 7: magick (or its convert alias).
  const candidates = [...new Set([
    process.env.IMAGE_MAGICK_BIN,
    '/usr/bin/magick', '/usr/bin/convert',
    '/usr/local/bin/magick', '/usr/local/bin/convert',
    'magick', 'convert',
  ].filter(Boolean))];
  const args = [
    '-limit', 'thread', '2', '-limit', 'memory', '128MiB',
    '-limit', 'map', '256MiB', '-limit', 'disk', '256MiB',
    '-limit', 'width', '16000', '-limit', 'height', '16000',
    '-limit', 'area', '64MP', '-limit', 'time', '30',
    `${format}:-[0]`, '-auto-orient', '-colorspace', 'sRGB',
    '-resize', '1800x1800>', '-strip', '-quality', '85',
    '-define', 'webp:method=4', 'webp:-',
  ];
  function run(executable) {
    return new Promise((resolve, reject) => {
      const child = execFile(executable, args, {
        encoding: 'buffer', maxBuffer: MAX_OUTPUT, timeout: 35000, windowsHide: true,
      }, (err, stdout, stderr) => {
        if (err) {
          console.error('[ProductImage] Converter failed:', executable, err.code,
            String(stderr || err.message).slice(0, 1000));
          return reject(err);
        }
        if (detectFormat(stdout) !== 'WEBP') return reject(imageError('WebP conversion failed.', 500));
        resolve(stdout);
      });
      if (child.stdin) {
        child.stdin.on('error', () => {});
        child.stdin.end(bytes);
      }
    });
  }
  return (async () => {
    for (const executable of candidates) {
      try {
        return await run(executable);
      } catch (err) {
        if (err.code === 'ENOENT' || err.code === 'EACCES' || err.code === 'ENOTDIR') continue;
        if (err.status) throw err;
        throw imageError('Unable to convert this image. It may be damaged, too large, or unsupported by the server. Try JPG or PNG.');
      }
    }
    console.error('[ProductImage] No executable ImageMagick found. Checked:', candidates);
    throw imageError('Image converter unavailable. Contact the server administrator.', 503);
  })();
}

async function saveProductImage(bytes) {
  if (!Buffer.isBuffer(bytes) || !bytes.length) throw imageError('No image file uploaded.');
  if (bytes.length > MAX_BYTES) throw imageError('Image must be 15 MB or smaller.', 413);
  const format = detectFormat(bytes);
  if (!format) throw imageError('Unsupported image. Use JPG, PNG, WebP, GIF, BMP, TIFF, ICO, AVIF or HEIC/HEIF.', 415);
  if (active >= 2) throw imageError('Image converter is busy. Please try again.', 503);
  active++;
  try {
    const webp = await encodeWebp(bytes, format);
    const filename = `${randomUUID()}.webp`;
    await fs.mkdir(uploadDir, { recursive: true });
    // Only the fully converted WebP is persisted; the original stays in memory.
    await fs.writeFile(path.join(uploadDir, filename), webp, { flag: 'wx' });
    return filename;
  } finally {
    active--;
  }
}

module.exports = { saveProductImage, detectFormat, MAX_BYTES, uploadDir };
