export const MAX_IMAGE_SIZE = 8 * 1024 * 1024;
export const MAX_IMAGES = 6;

// Use the bytes for the served MIME type; filenames and client-supplied types
// are not reliable. Only inline raster formats are supported.
export function rasterImageType(h) {
  const ascii = (start, end) => String.fromCharCode(...h.subarray(start, end));
  if (h[0] === 0x89 && ascii(1, 4) === 'PNG' && h[4] === 13 &&
      h[5] === 10 && h[6] === 26 && h[7] === 10 && ascii(12, 16) === 'IHDR') return 'image/png';
  if (h[0] === 0xff && h[1] === 0xd8 && h[2] === 0xff) return 'image/jpeg';
  if (ascii(0, 6) === 'GIF87a' || ascii(0, 6) === 'GIF89a') return 'image/gif';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP' &&
      ['VP8 ', 'VP8L', 'VP8X'].includes(ascii(12, 16))) return 'image/webp';
  return null;
}

export async function sha256(input) {
  const digest = await crypto.subtle.digest('SHA-256', input);
  return Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, '0')).join('');
}
