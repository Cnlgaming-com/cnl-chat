import { afterEach, describe, expect, it, vi } from 'vitest';

import { canReencode, IMAGE_MAX_EDGE, IMAGE_QUALITY, isAnimatedImage, outputTypes, pickUploadFile, scaledSize, shrinkImage } from './chat-image.ts';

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

    it('caps the longest side at 2560 px and never enlarges', () => {
        expect(IMAGE_MAX_EDGE).toBe(2560);
        expect(scaledSize(4000, 3000)).toEqual({ width: 2560, height: 1920, resized: true });
        expect(scaledSize(3000, 6000)).toEqual({ width: 1280, height: 2560, resized: true });
        expect(scaledSize(2560, 1000)).toEqual({ width: 2560, height: 1000, resized: false });
        expect(scaledSize(800, 600)).toEqual({ width: 800, height: 600, resized: false });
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
        const result = await shrinkImage(file('x'.repeat(5000), 'logo.png', 'image/png'), { maxBytes: 5 * MB });

        expect(browser.canvases[0]?.requests.map(request => request.type)).toEqual(['image/webp']);
        expect(result.type).toBe('image/webp');
        expect(result.name).toBe('logo.webp');
    });

    it('writes an opaque PNG as JPEG', async () => {
        fakeBrowser(1000, 1000);

        expect((await shrinkImage(file('x'.repeat(5000), 'shot.png', 'image/png'), { maxBytes: 5 * MB })).type).toBe('image/jpeg');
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
        fakeBrowser(800, 600, { encodedBytes: 9000 });

        const original = file('x'.repeat(5000), 'small.jpg', 'image/jpeg');

        expect(await shrinkImage(original, { maxBytes: 5 * MB })).toBe(original);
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
