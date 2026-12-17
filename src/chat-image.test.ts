import { afterEach, describe, expect, it, vi } from 'vitest';

import {
    canReencode,
    detectImageType,
    fitSize,
    IMAGE_MAX_EDGE,
    IMAGE_QUALITY,
    isAllowedImageType,
    isAnimatedImage,
    keepsOriginal,
    outputTypes,
    pickUploadFile,
    PNG_KEEP_BYTES,
    readImageType,
    readImageHeader,
    shrinkImage,
} from './chat-image.ts';

const MB = 1024 * 1024;

function chunk(type: string, length: number): number[] {
    return [0, 0, 0, length, ...Array.from(type, char => char.charCodeAt(0)), ...Array.from({ length }, () => 0), 0, 0, 0, 0];
}

function png(...chunks: number[][]): Uint8Array {
    return new Uint8Array([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, ...chunks.flat()]);
}

function webp(kind: string, flags = 0): Uint8Array {
    const ascii = (text: string) => Array.from(text, char => char.charCodeAt(0));

    return new Uint8Array([...ascii('RIFF'), 0, 0, 0, 0, ...ascii('WEBP'), ...ascii(kind), 10, 0, 0, 0, flags, 0, 0, 0]);
}

const u16be = (value: number) => [value >> 8, value & 0xFF];
const u16le = (value: number) => [value & 0xFF, value >> 8];
const u32le = (value: number) => [...u16le(value & 0xFFFF), ...u16le(value >>> 16)];
const u24le = (value: number) => [value & 0xFF, (value >> 8) & 0xFF, value >> 16];
const ascii = (text: string) => Array.from(text, char => char.charCodeAt(0));

/** A PNG signature, IHDR, an optional iCCP of `iccBytes`, then the start of IDAT; padded to `bytes`. */
function pngHeader(width: number, height: number, bytes = 64, { iccBytes = 0 } = {}): Uint8Array {
    const icc = iccBytes > 0 ? 12 + iccBytes : 0;
    const out = new Uint8Array(Math.max(bytes, 45 + icc));
    const view = new DataView(out.buffer);

    out.set([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 13, ...ascii('IHDR')]);
    view.setUint32(16, width);
    view.setUint32(20, height);
    if (icc) {
        view.setUint32(33, iccBytes);
        out.set(ascii('iCCP'), 37);
    }
    out.set(ascii('IDAT'), 33 + icc + 4);

    return out;
}

/** A RIFF WebP header of the given kind; `riffSize` defaults to the array's own size. */
function webpHeader(kind: 'VP8X' | 'VP8 ' | 'VP8L', payload: number[], { riffSize, bytes = 0 }: { riffSize?: number; bytes?: number } = {}): Uint8Array {
    const head = [...ascii('RIFF'), 0, 0, 0, 0, ...ascii('WEBP'), ...ascii(kind), ...u32le(kind === 'VP8X' ? 10 : 100), ...payload];
    const out = new Uint8Array(Math.max(bytes, head.length));

    out.set(head);
    out.set(u32le((riffSize ?? out.length) - 8), 4);

    return out;
}

/** SOI, an APP1 (EXIF) segment of `exifBytes`, optional ICC APP2 segments, then a frame header; padded to `bytes`. */
function jpegHeader(width: number, height: number, { exifBytes = 100, marker = 0xC0, precision = 8, iccSegments = 0, extra = [] as number[], bytes = 0 } = {}): Uint8Array {
    const icc = Array.from({ length: iccSegments }, (_, index) => [0xFF, 0xE2, 0xFF, 0xFF, ...ascii('ICC_PROFILE\0'), index + 1, iccSegments, ...Array.from({ length: 0xFFFF - 2 - 14 }, () => 0)]).flat();
    const head = [0xFF, 0xD8, 0xFF, 0xE1, ...u16be(exifBytes + 2), ...Array.from({ length: exifBytes }, () => 0), ...icc, ...extra, 0xFF, 0xFF, 0xFF, marker, 0, 17, precision, ...u16be(height), ...u16be(width), 3];
    const out = new Uint8Array(Math.max(bytes, head.length));

    out.set(head);

    return out;
}

function file(bytes: Uint8Array | string, name: string, type: string): File {
    return new File([bytes as BlobPart], name, { type });
}

interface FakeCanvasOptions {
    alpha?: boolean;
    /** What the browser writes for each requested type. */
    writes?: (type: string) => string;
    encodedBytes?: number;
}

/** Stubs `createImageBitmap` and `OffscreenCanvas` the way a browser that supports them behaves. */
function fakeBrowser(width: number, height: number, { alpha = false, writes = type => type, encodedBytes = 10 }: FakeCanvasOptions = {}) {
    const canvases: Array<{ width: number; height: number; created: { width: number; height: number }; requests: Array<{ type?: string; quality?: number }> }> = [];
    const close = vi.fn();
    const decode = vi.fn(async () => ({ width, height, close }));

    class FakeOffscreenCanvas {
        requests: Array<{ type?: string; quality?: number }> = [];
        created: { width: number; height: number };

        constructor(public width: number, public height: number) {
            this.created = { width, height };
            canvases.push(this);
        }

        getContext() {
            return {
                drawImage: vi.fn(),
                getImageData: (_x: number, _y: number, w: number, h: number) => {
                    const data = new Uint8ClampedArray(w * h * 4).fill(255);

                    if (alpha) {
                        data[3] = 0;
                    }

                    return { data };
                },
            };
        }

        async convertToBlob(options: { type?: string; quality?: number }) {
            this.requests.push(options);

            return new Blob([new Uint8Array(encodedBytes)], { type: writes(options.type ?? 'image/png') });
        }
    }

    vi.stubGlobal('createImageBitmap', decode);
    vi.stubGlobal('OffscreenCanvas', FakeOffscreenCanvas);

    return { canvases, decode, close };
}

describe('image shrink decisions', () => {
    it('re-encodes photos, but never GIF, SVG or icons', () => {
        expect(canReencode('image/jpeg')).toBe(true);
        expect(canReencode('image/png')).toBe(true);
        expect(canReencode('image/webp')).toBe(true);
        expect(canReencode('image/heic')).toBe(true);
        expect(canReencode('image/gif')).toBe(false);
        expect(canReencode('image/apng')).toBe(false);
        expect(canReencode('image/svg+xml')).toBe(false);
        expect(canReencode('application/pdf')).toBe(false);
    });

    it('tells animated PNG and WebP from still ones', () => {
        expect(isAnimatedImage(png(chunk('IHDR', 13), chunk('acTL', 8), chunk('IDAT', 4)))).toBe(true);
        expect(isAnimatedImage(png(chunk('IHDR', 13), chunk('IDAT', 4), chunk('IEND', 0)))).toBe(false);
        expect(isAnimatedImage(webp('VP8X', 0x02))).toBe(true);
        expect(isAnimatedImage(webp('VP8X', 0x10))).toBe(false);
        expect(isAnimatedImage(webp('VP8 '))).toBe(false);
        expect(isAnimatedImage(new Uint8Array([0xFF, 0xD8, 0xFF]))).toBe(false);
    });

    it('caps the longest side of a photo at 2560 px and never enlarges', () => {
        expect(IMAGE_MAX_EDGE).toBe(2560);
        expect(fitSize(4000, 3000)).toEqual({ width: 2560, height: 1920, resized: true });
        expect(fitSize(3000, 4000)).toEqual({ width: 1920, height: 2560, resized: true });
        expect(fitSize(4000, 2250)).toEqual({ width: 2560, height: 1440, resized: true });
        expect(fitSize(2560, 1440)).toEqual({ width: 2560, height: 1440, resized: false });
        expect(fitSize(800, 600)).toEqual({ width: 800, height: 600, resized: false });
    });

    it('fits a tall screenshot or panorama only to the server\'s limits', () => {
        // A phone screenshot is about 1:2.2: it already fits and keeps every pixel.
        expect(fitSize(1170, 2532)).toEqual({ width: 1170, height: 2532, resized: false });
        expect(fitSize(1080, 3800)).toEqual({ width: 1080, height: 3800, resized: false });
        // Was 460 x 2560; now as tall as the server takes.
        expect(fitSize(1080, 6000)).toEqual({ width: 737, height: 4096, resized: true });
        expect(fitSize(12000, 3000)).toEqual({ width: 4096, height: 1024, resized: true });
        expect(fitSize(1280, 2560, { serverMaxEdge: 2000 })).toEqual({ width: 1000, height: 2000, resized: true });
    });

    it('never goes over the server\'s pixel limit', () => {
        expect(fitSize(4000, 2000, { serverMaxPixels: 4_000_000 })).toEqual({ width: 2828, height: 1414, resized: true });
        expect(fitSize(2000, 1000, { serverMaxPixels: 1_000_000 })).toEqual({ width: 1414, height: 707, resized: true });

        const odd = fitSize(3001, 1001, { serverMaxPixels: 999_999 });

        expect(odd.width * odd.height).toBeLessThanOrEqual(999_999);
        // A side clamped to 1 px: trimmed in one step, within the limit.
        expect(fitSize(1, 65535, { serverMaxEdge: 4096, serverMaxPixels: 500 })).toEqual({ width: 1, height: 500, resized: true });
    });

    it('reads type, width and height from PNG, JPEG and WebP headers', () => {
        expect(readImageHeader(pngHeader(1170, 2532))).toEqual({ type: 'image/png', width: 1170, height: 2532, serverSafe: true });
        expect(readImageHeader(jpegHeader(4032, 3024))).toEqual({ type: 'image/jpeg', width: 4032, height: 3024, serverSafe: true });
        // A progressive JPEG behind a 60 KB EXIF block.
        expect(readImageHeader(jpegHeader(800, 600, { exifBytes: 60_000, marker: 0xC2 }))).toEqual({ type: 'image/jpeg', width: 800, height: 600, serverSafe: true });

        const bits = 1279 | (719 << 14);

        expect(readImageHeader(webpHeader('VP8X', [0, 0, 0, 0, ...u24le(1999), ...u24le(999)]))).toEqual({ type: 'image/webp', width: 2000, height: 1000, serverSafe: true });
        expect(readImageHeader(webpHeader('VP8 ', [0, 0, 0, 0x9D, 0x01, 0x2A, ...u16le(640), ...u16le(480)]))).toEqual({ type: 'image/webp', width: 640, height: 480, serverSafe: true });
        // A complete solid-colour lossless WebP is 28 bytes.
        expect(readImageHeader(webpHeader('VP8L', [0x2F, ...u32le(bits), 0, 0, 0]))).toEqual({ type: 'image/webp', width: 1280, height: 720, serverSafe: true });
    });

    it('reads no size from other or cut-off headers', () => {
        expect(readImageHeader(new TextEncoder().encode('GIF89a and more bytes here'))).toBeUndefined();
        expect(readImageHeader(jpegHeader(800, 600).subarray(0, 40))).toBeUndefined();
        expect(readImageHeader(pngHeader(800, 600).subarray(0, 20))).toBeUndefined();
        expect(readImageHeader(pngHeader(0, 600))).toBeUndefined();
        // A frame header too short to hold a size.
        expect(readImageHeader(new Uint8Array([0xFF, 0xD8, 0xFF, 0xC0, 0, 2, 8, 0, 100, 0, 100, 3]))).toBeUndefined();
        // A scan before any frame header.
        expect(readImageHeader(new Uint8Array([0xFF, 0xD8, 0xFF, 0xDA, 0, 8, 0, 0, 0, 0, 0, 0]))).toBeUndefined();
    });

    it('flags what the server would refuse as it is', () => {
        const unsafe = (bytes: Uint8Array, fileSize?: number) => readImageHeader(bytes, fileSize)?.serverSafe;

        // Lossless, arithmetic-coded and 12-bit JPEG.
        expect(unsafe(jpegHeader(800, 600, { marker: 0xC3 }))).toBe(false);
        expect(unsafe(jpegHeader(800, 600, { marker: 0xC9 }))).toBe(false);
        expect(unsafe(jpegHeader(800, 600, { marker: 0xC1, precision: 12 }))).toBe(false);
        expect(unsafe(jpegHeader(800, 600, { marker: 0xC1 }))).toBe(true);
        // An ICC profile over 1 MiB in 17 APP2 chunks of 64 KiB; 16 chunks (under 1 MiB) are fine.
        expect(unsafe(jpegHeader(800, 600, { iccSegments: 17 }))).toBe(false);
        expect(unsafe(jpegHeader(800, 600, { iccSegments: 16 }))).toBe(true);
        // A marker the server refuses (JPEG extension 0xF0).
        expect(unsafe(jpegHeader(800, 600, { extra: [0xFF, 0xF0, 0, 4, 0, 0] }))).toBe(false);
        // A PNG ICC profile that could inflate past 1 MiB; image data not within the bytes read.
        expect(unsafe(pngHeader(800, 600, 0, { iccBytes: 300_000 }))).toBe(false);
        expect(unsafe(pngHeader(800, 600, 0, { iccBytes: 100_000 }))).toBe(true);
        expect(unsafe(pngHeader(800, 600).subarray(0, 40))).toBe(false);
        // A WebP whose RIFF size runs past the file, a VP8X of the wrong size, an ICC profile over 1 MiB.
        expect(unsafe(webpHeader('VP8 ', [0, 0, 0, 0x9D, 0x01, 0x2A, ...u16le(640), ...u16le(480)], { riffSize: 5000 }), 4000)).toBe(false);
        const wrongVp8x = webpHeader('VP8X', [0, 0, 0, 0, ...u24le(99), ...u24le(99)]);

        wrongVp8x.set(u32le(12), 16);
        expect(unsafe(wrongVp8x)).toBe(false);
        expect(unsafe(webpHeader('VP8X', [0x20, 0, 0, 0, ...u24le(99), ...u24le(99), ...ascii('ICCP'), ...u32le(2 * MB)]))).toBe(false);
        expect(unsafe(webpHeader('VP8X', [0x20, 0, 0, 0, ...u24le(99), ...u24le(99), ...ascii('ICCP'), ...u32le(3000)]))).toBe(true);
    });

    it('keeps a file that already fits and that re-encoding can\'t improve', () => {
        const limits = { maxBytes: 5 * MB, allowedTypes: ['image/jpeg', 'image/png', 'image/webp'] };
        const blob = (type: string, size: number) => ({ type, size });
        const head = (type: 'image/jpeg' | 'image/png' | 'image/webp', width: number, height: number, serverSafe = true) => ({ type, width, height, serverSafe });

        expect(keepsOriginal(blob('image/jpeg', 2 * MB), head('image/jpeg', 2560, 1920), limits)).toBe(true);
        expect(keepsOriginal(blob('image/webp', 2 * MB), head('image/webp', 1170, 3000), limits)).toBe(true);
        expect(keepsOriginal(blob('image/png', PNG_KEEP_BYTES), head('image/png', 1170, 2532), limits)).toBe(true);
        // A larger PNG is worth trying as JPEG; the smaller file still wins.
        expect(keepsOriginal(blob('image/png', PNG_KEEP_BYTES + 1), head('image/png', 1170, 2532), limits)).toBe(false);
        expect(keepsOriginal(blob('image/jpeg', 5 * MB + 1), head('image/jpeg', 800, 600), limits)).toBe(false);
        expect(keepsOriginal(blob('image/jpeg', MB), head('image/jpeg', 4032, 3024), limits)).toBe(false);
        expect(keepsOriginal(blob('image/webp', MB), head('image/webp', 800, 600), { ...limits, allowedTypes: ['image/jpeg'] })).toBe(false);
        // Bytes that aren't the type the file claims (a WebP or PNG named .jpg), or a container the server refuses.
        expect(keepsOriginal(blob('image/jpeg', MB), head('image/webp', 800, 600), limits)).toBe(false);
        expect(keepsOriginal(blob('image/jpeg', 3 * MB), head('image/png', 1170, 2532), limits)).toBe(false);
        expect(keepsOriginal(blob('image/jpeg', MB), head('image/jpeg', 800, 600, false), limits)).toBe(false);
    });

    it('keeps transparency as WebP, never JPEG', () => {
        expect(outputTypes(true)).toEqual(['image/webp']);
        expect(outputTypes(false)).toEqual(['image/jpeg', 'image/webp']);
        expect(outputTypes(true, ['image/jpeg', 'image/png'])).toEqual([]);
        expect(outputTypes(false, ['image/png', 'image/webp'])).toEqual(['image/webp']);
    });

    it('keeps the original unless the new file is smaller or the original is too large', () => {
        const original = { size: 3 * MB };

        expect(pickUploadFile(original, undefined, 5 * MB)).toBe(original);
        expect(pickUploadFile(original, { size: MB }, 5 * MB)).toEqual({ size: MB });
        expect(pickUploadFile(original, { size: 4 * MB }, 5 * MB)).toBe(original);
        expect(pickUploadFile({ size: 8 * MB }, { size: 9 * MB }, 5 * MB)).toEqual({ size: 9 * MB });
    });

    it('always takes the re-encoded file when the image had to be resized', () => {
        // The original is over the server's edge or pixel limit, so it would be refused however small.
        expect(pickUploadFile({ size: MB }, { size: 2 * MB }, 5 * MB, true)).toEqual({ size: 2 * MB });
        expect(pickUploadFile({ size: MB }, { size: 2 * MB }, 5 * MB, false)).toEqual({ size: MB });
    });
});

describe('shrinkImage', () => {
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('returns the original where the browser has no createImageBitmap', async () => {
        vi.stubGlobal('createImageBitmap', undefined);

        const photo = file('jpeg-bytes', 'a.jpg', 'image/jpeg');

        expect(await shrinkImage(photo, { maxBytes: 5 * MB })).toBe(photo);
    });

    it('returns the original where there is no canvas to draw on', async () => {
        fakeBrowser(4000, 3000);
        vi.stubGlobal('OffscreenCanvas', undefined);
        // jsdom's canvas has no 2D context, like a browser with canvas switched off.
        vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);

        const photo = file('jpeg-bytes', 'a.jpg', 'image/jpeg');

        expect(await shrinkImage(photo, { maxBytes: 5 * MB })).toBe(photo);
    });

    it('draws an upright photo at 2560 px and writes JPEG at 85%', async () => {
        const browser = fakeBrowser(4000, 3000);
        const photo = file('x'.repeat(5000), 'IMG_0001.HEIC.jpeg', 'image/jpeg');

        const result = await shrinkImage(photo, { maxBytes: 5 * MB, allowedTypes: ['image/jpeg', 'image/png', 'image/webp'] });

        expect(browser.decode).toHaveBeenCalledWith(photo, { imageOrientation: 'from-image' });
        expect(browser.canvases[0]?.created).toEqual({ width: 2560, height: 1920 });
        expect(browser.canvases[0]?.requests).toEqual([{ type: 'image/jpeg', quality: IMAGE_QUALITY }]);
        expect(result).not.toBe(photo);
        expect(result.type).toBe('image/jpeg');
        expect(result.name).toBe('IMG_0001.HEIC.jpg');
        expect(result.size).toBe(10);
        expect(browser.close).toHaveBeenCalled();
    });

    it('writes a transparent PNG as WebP', async () => {
        const browser = fakeBrowser(1000, 1000, { alpha: true });
        const result = await shrinkImage(file('x'.repeat(PNG_KEEP_BYTES + 1), 'logo.png', 'image/png'), { maxBytes: 5 * MB });

        expect(browser.canvases[0]?.requests.map(request => request.type)).toEqual(['image/webp']);
        expect(result.type).toBe('image/webp');
        expect(result.name).toBe('logo.webp');
    });

    it('writes an opaque PNG as JPEG', async () => {
        fakeBrowser(1000, 1000);

        expect((await shrinkImage(file('x'.repeat(PNG_KEEP_BYTES + 1), 'shot.png', 'image/png'), { maxBytes: 5 * MB })).type).toBe('image/jpeg');
    });

    it('keeps a transparent PNG when the server takes no WebP', async () => {
        fakeBrowser(1000, 1000, { alpha: true });

        const original = file('x'.repeat(5000), 'logo.png', 'image/png');

        expect(await shrinkImage(original, { maxBytes: 5 * MB, allowedTypes: ['image/jpeg', 'image/png'] })).toBe(original);
    });

    it('keeps a transparent PNG when the browser can\'t write WebP', async () => {
        // Older Safari answers a WebP request with PNG.
        fakeBrowser(1000, 1000, { alpha: true, writes: () => 'image/png' });

        const original = file('x'.repeat(5000), 'logo.png', 'image/png');

        expect(await shrinkImage(original, { maxBytes: 5 * MB })).toBe(original);
    });

    it('keeps the original when re-encoding doesn\'t make it smaller', async () => {
        fakeBrowser(800, 600, { encodedBytes: PNG_KEEP_BYTES + 2 });

        const original = file(pngHeader(800, 600, PNG_KEEP_BYTES + 1), 'big.png', 'image/png');

        expect(await shrinkImage(original, { maxBytes: 5 * MB })).toBe(original);
    });

    it('sends a photo that already fits as it is, without decoding it', async () => {
        const browser = fakeBrowser(1600, 1200);
        const photo = file(jpegHeader(1600, 1200, { bytes: 300_000 }), 'IMG_0002.jpg', 'image/jpeg');
        const shot = file(pngHeader(1170, 2532, 500_000), 'Screenshot.png', 'image/png');
        const allowedTypes = ['image/jpeg', 'image/png', 'image/webp'];

        expect(await shrinkImage(photo, { maxBytes: 5 * MB, allowedTypes })).toBe(photo);
        expect(await shrinkImage(shot, { maxBytes: 5 * MB, allowedTypes })).toBe(shot);
        expect(browser.decode).not.toHaveBeenCalled();
        expect(browser.canvases).toHaveLength(0);
    });

    it('re-encodes a file whose bytes it can\'t vouch for, even into a larger file', async () => {
        // A BMP, HEIC or broken file named .jpg: the browser may decode it, the server won't take it.
        const browser = fakeBrowser(800, 600, { encodedBytes: 9000 });
        const photo = file('x'.repeat(5000), 'small.jpg', 'image/jpeg');
        const result = await shrinkImage(photo, { maxBytes: 5 * MB });

        expect(browser.decode).toHaveBeenCalled();
        expect(result).not.toBe(photo);
        expect(result.size).toBe(9000);
    });

    it('re-encodes a WebP or PNG named .jpg instead of sending it as JPEG', async () => {
        fakeBrowser(1200, 800, { encodedBytes: 400_000 });

        const webp = file(webpHeader('VP8 ', [0, 0, 0, 0x9D, 0x01, 0x2A, ...u16le(1200), ...u16le(800)], { bytes: 300_000 }), 'banner.jpg', 'image/jpeg');
        const result = await shrinkImage(webp, { maxBytes: 5 * MB, allowedTypes: ['image/jpeg', 'image/png'] });

        expect(result).not.toBe(webp);
        expect(result.type).toBe('image/jpeg');
    });

    it('re-encodes a JPEG the server would refuse as it is', async () => {
        const browser = fakeBrowser(1600, 1200, { encodedBytes: 2 * MB });
        const lossless = file(jpegHeader(1600, 1200, { marker: 0xC3, bytes: MB }), 'scan.jpg', 'image/jpeg');
        const result = await shrinkImage(lossless, { maxBytes: 5 * MB });

        expect(browser.decode).toHaveBeenCalled();
        expect(result).not.toBe(lossless);
    });

    it('re-encodes on request a file it would otherwise keep', async () => {
        fakeBrowser(1600, 1200, { encodedBytes: 400_000 });

        const photo = file(jpegHeader(1600, 1200, { bytes: 300_000 }), 'IMG_0004.jpg', 'image/jpeg');

        expect(await shrinkImage(photo, { maxBytes: 5 * MB })).toBe(photo);

        const result = await shrinkImage(photo, { maxBytes: 5 * MB, reencode: true });

        expect(result).not.toBe(photo);
        expect(result.size).toBe(400_000);
    });

    it('keeps a WebP and a tall screenshot over 2560 px that already fit', async () => {
        const browser = fakeBrowser(1, 1);
        const webp = file(webpHeader('VP8X', [0, 0, 0, 0, ...u24le(1599), ...u24le(1199)], { bytes: 200_000 }), 'a.webp', 'image/webp');
        const tall = file(jpegHeader(1170, 3800, { bytes: 900_000 }), 'Long.jpg', 'image/jpeg');

        expect(await shrinkImage(webp, { maxBytes: 5 * MB })).toBe(webp);
        expect(await shrinkImage(tall, { maxBytes: 5 * MB })).toBe(tall);
        expect(browser.decode).not.toHaveBeenCalled();
    });

    it('still shrinks a phone photo that is under the byte limit', async () => {
        const browser = fakeBrowser(4032, 3024);
        const photo = file(jpegHeader(4032, 3024, { bytes: 3 * MB }), 'IMG_0003.jpg', 'image/jpeg');

        const result = await shrinkImage(photo, { maxBytes: 5 * MB });

        expect(browser.canvases[0]?.created).toEqual({ width: 2560, height: 1920 });
        expect(result).not.toBe(photo);
    });

    it('fits a tall screenshot to the server\'s edge instead of 2560 px', async () => {
        const browser = fakeBrowser(1080, 6000);
        const shot = file(pngHeader(1080, 6000, 2 * MB), 'Long.png', 'image/png');

        await shrinkImage(shot, { maxBytes: 5 * MB });

        expect(browser.canvases[0]?.created).toEqual({ width: 737, height: 4096 });
    });

    it('uses the server limits the transport passes', async () => {
        const browser = fakeBrowser(1080, 6000);

        await shrinkImage(file(pngHeader(1080, 6000, 2 * MB), 'Long.png', 'image/png'), { maxBytes: 5 * MB, serverMaxEdge: 3000, serverMaxPixels: 16_000_000 });

        expect(browser.canvases[0]?.created).toEqual({ width: 540, height: 3000 });
    });

    it('sends the resized copy even when it is larger than the original', async () => {
        fakeBrowser(6000, 4000, { encodedBytes: 9000 });

        const original = file('x'.repeat(5000), 'huge.jpg', 'image/jpeg');
        const result = await shrinkImage(original, { maxBytes: 5 * MB });

        expect(result).not.toBe(original);
        expect(result.size).toBe(9000);
    });

    it('frees the OffscreenCanvas memory once done', async () => {
        const browser = fakeBrowser(4000, 3000);

        await shrinkImage(file('x'.repeat(5000), 'a.jpg', 'image/jpeg'), { maxBytes: 5 * MB });

        expect(browser.canvases[0]).toMatchObject({ width: 0, height: 0 });
    });

    it('frees the <canvas> memory once done, also when encoding fails', async () => {
        const drawn: HTMLCanvasElement[] = [];

        fakeBrowser(4000, 3000);
        vi.stubGlobal('OffscreenCanvas', undefined);
        vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
            drawn.push(this);

            return {
                drawImage: vi.fn(),
                getImageData: (_x: number, _y: number, w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4).fill(255) }),
            } as unknown as CanvasRenderingContext2D;
        } as unknown as HTMLCanvasElement['getContext']);
        const toBlob = vi.spyOn(HTMLCanvasElement.prototype, 'toBlob')
            .mockImplementationOnce((callback, type) => callback(new Blob([new Uint8Array(10)], { type: type ?? 'image/png' })))
            .mockImplementationOnce(() => {
                throw new Error('encoder crashed');
            });

        await shrinkImage(file('x'.repeat(5000), 'a.jpg', 'image/jpeg'), { maxBytes: 5 * MB });
        await shrinkImage(file('x'.repeat(5000), 'b.jpg', 'image/jpeg'), { maxBytes: 5 * MB });

        expect(toBlob).toHaveBeenCalledTimes(2);
        expect(drawn).toHaveLength(2);
        drawn.forEach(canvas => expect([canvas.width, canvas.height]).toEqual([0, 0]));
    });

    it('never touches GIF or animated WebP', async () => {
        const browser = fakeBrowser(1000, 1000);
        const gif = file('GIF89a', 'a.gif', 'image/gif');
        const animated = file(webp('VP8X', 0x02), 'a.webp', 'image/webp');

        expect(await shrinkImage(gif, { maxBytes: 5 * MB })).toBe(gif);
        expect(await shrinkImage(animated, { maxBytes: 5 * MB })).toBe(animated);
        expect(browser.decode).not.toHaveBeenCalled();
    });

    it('returns the original when the browser can\'t decode it', async () => {
        fakeBrowser(1000, 1000).decode.mockRejectedValueOnce(new DOMException('The source image could not be decoded.', 'InvalidStateError'));

        const original = file('not-really-an-image', 'a.heic', 'image/heic');

        expect(await shrinkImage(original, { maxBytes: 5 * MB })).toBe(original);
    });
});

describe('detectImageType', () => {
    const pad = (bytes: number[]) => new Uint8Array([...bytes, ...Array.from({ length: 24 }, () => 0)]);
    const box = (brand: string) => pad([0, 0, 0, 24, ...ascii('ftyp'), ...ascii(brand)]);

    it('names the real type from the first bytes', () => {
        expect(detectImageType(pad([0xFF, 0xD8, 0xFF, 0xE0]))).toBe('image/jpeg');
        expect(detectImageType(png())).toBe('image/png');
        expect(detectImageType(pad(ascii('GIF89a')))).toBe('image/gif');
        expect(detectImageType(pad(ascii('GIF87a')))).toBe('image/gif');
        expect(detectImageType(webp('VP8 '))).toBe('image/webp');
        expect(detectImageType(box('heic'))).toBe('image/heic');
        expect(detectImageType(box('mif1'))).toBe('image/heic');
        expect(detectImageType(box('avif'))).toBe('image/avif');
        expect(detectImageType(pad([0x49, 0x49, 0x2A, 0x00]))).toBe('image/tiff');
    });

    it('reads the compatible brands of an ftyp box, AVIF before HEIC', () => {
        const withBrands = (major: string, ...compatible: string[]) => pad([0, 0, 0, 16 + compatible.length * 4, ...ascii('ftyp'), ...ascii(major), 0, 0, 0, 0, ...compatible.flatMap(ascii)]);

        expect(detectImageType(withBrands('miaf'))).toBe('image/heic');
        expect(detectImageType(withBrands('miaf', 'heic'))).toBe('image/heic');
        expect(detectImageType(withBrands('mif1', 'avif'))).toBe('image/avif');
        expect(detectImageType(withBrands('mif1', 'heic', 'avis'))).toBe('image/avif');
        // Brands past the box's own size don't count.
        expect(detectImageType(withBrands('mp42', 'isom'))).toBeUndefined();
    });

    it('finds nothing in a PDF, text or an empty file, whatever the name says', () => {
        expect(detectImageType(pad(ascii('%PDF-1.7')))).toBeUndefined();
        expect(detectImageType(pad(ascii('BM is not a bitmap')))).toBeUndefined();
        expect(detectImageType(new TextEncoder().encode('hello'))).toBeUndefined();
        expect(detectImageType(new Uint8Array())).toBeUndefined();
        expect(detectImageType(box('mp42'))).toBeUndefined();
    });

    it('reads a file\'s own bytes, not its declared type', async () => {
        expect(await readImageType(new File([new TextEncoder().encode('%PDF-1.7 ...')], 'scan.jpg', { type: 'image/jpeg' }))).toBeUndefined();
        expect(await readImageType(new File([png() as BlobPart], 'shot.jpg', { type: 'image/jpeg' }))).toBe('image/png');
    });

    it('checks the real type against the server\'s list, HEIC and HEIF as one', () => {
        expect(isAllowedImageType('image/png', ['image/jpeg', 'image/png'])).toBe(true);
        expect(isAllowedImageType('image/gif', ['image/jpeg', 'image/png'])).toBe(false);
        expect(isAllowedImageType('image/heic', ['image/heif'])).toBe(true);
        expect(isAllowedImageType('image/gif', undefined)).toBe(true);
    });
});
