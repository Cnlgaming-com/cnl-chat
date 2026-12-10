/**
 * Shrinks a photo before upload: longest side at most `IMAGE_MAX_EDGE`, re-encoded as JPEG or WebP
 * at `IMAGE_QUALITY`. Phone photos (often 3-12 MB) usually end up at 0.5-2 MB, under the server's
 * 5 MB limit.
 *
 * A photo that already fits is sent as it is, without decoding it: a JPEG or WebP the server takes,
 * within its byte limit and `IMAGE_MAX_EDGE`, or such a PNG up to `PNG_KEEP_BYTES` (JPEG would blur
 * the text of a screenshot). A tall screenshot or panorama (one side at least `TALL_RATIO` times
 * the other) is only fitted to the server's own edge and pixel limits, so its text stays readable.
 *
 * Never fails: anything it can't or shouldn't re-encode (GIF, animation, SVG, a type the browser
 * can't decode, a browser without `createImageBitmap` or a canvas) is returned as it was.
 */

export const IMAGE_MAX_EDGE = 2560;
export const IMAGE_QUALITY = 0.85;
/** The Chat v2 server's limits, used when the transport doesn't say. */
export const SERVER_MAX_EDGE = 4096;
export const SERVER_MAX_PIXELS = 16_000_000;
/** A PNG up to this size that fits is sent as it is. */
export const PNG_KEEP_BYTES = 1024 * 1024;
/** Longest side over shortest from which an image counts as a tall screenshot or a panorama. */
export const TALL_RATIO = 2;

export type ImageOutputType = 'image/jpeg' | 'image/webp';

/** Bytes read from the start of a file to tell an animated PNG or WebP. */
const HEAD_BYTES = 1024 * 1024;

/** GIF and APNG may be animated; SVG and icons aren't photos. Re-encoding would lose something. */
const KEEP_AS_IS = new Set(['image/gif', 'image/apng', 'image/svg+xml', 'image/x-icon', 'image/vnd.microsoft.icon']);

export interface ShrinkImageOptions {
    /** The largest file the server takes. A file that already fits is kept if shrinking doesn't help. */
    maxBytes: number;
    /** Types the server takes. `undefined`: any. */
    allowedTypes?: string[] | undefined;
    maxEdge?: number;
    quality?: number;
    /** The longest side the server takes. Default `SERVER_MAX_EDGE`. */
    serverMaxEdge?: number | undefined;
    /** The most pixels the server takes. Default `SERVER_MAX_PIXELS`. */
    serverMaxPixels?: number | undefined;
}

export interface ImageSize {
    width: number;
    height: number;
}

/** Limits `fitSize` applies. */
export interface FitLimits {
    maxEdge?: number;
    serverMaxEdge?: number | undefined;
    serverMaxPixels?: number | undefined;
}

/** A type worth trying to re-encode. The browser may still fail to decode it; then it's kept. */
export function canReencode(mimeType: string): boolean {
    return mimeType.startsWith('image/') && !KEEP_AS_IS.has(mimeType);
}

/** An animated PNG (an `acTL` chunk before the image data) or an animated WebP (VP8X flag). */
export function isAnimatedImage(bytes: Uint8Array): boolean {
    const ascii = (start: number, length: number) => String.fromCharCode(...bytes.subarray(start, start + length));

    if (bytes.length >= 21 && ascii(0, 4) === 'RIFF' && ascii(8, 4) === 'WEBP') {
        return ascii(12, 4) === 'VP8X' && (bytes[20]! & 0x02) !== 0;
    }
    if (bytes.length >= 8 && bytes[0] === 0x89 && ascii(1, 3) === 'PNG') {
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

        for (let offset = 8; offset + 8 <= bytes.length;) {
            const type = ascii(offset + 4, 4);

            if (type === 'acTL') {
                return true;
            }
            if (type === 'IDAT' || type === 'IEND') {
                return false;
            }
            offset += 12 + view.getUint32(offset);
        }
    }

    return false;
}

/**
 * Width and height from the file's header, without decoding it: PNG, JPEG, WebP. `undefined` for
 * any other type, or when the header isn't in `bytes`. Before EXIF rotation, which never changes the
 * longest side.
 */
export function imageDimensions(bytes: Uint8Array): ImageSize | undefined {
    const ascii = (start: number, length: number) => String.fromCharCode(...bytes.subarray(start, start + length));
    const size = (width: number, height: number) => (width > 0 && height > 0 ? { width, height } : undefined);
    const u16be = (offset: number) => (bytes[offset]! << 8) | bytes[offset + 1]!;
    const u16le = (offset: number) => bytes[offset]! | (bytes[offset + 1]! << 8);
    const u24le = (offset: number) => u16le(offset) | (bytes[offset + 2]! << 16);

    if (bytes.length >= 24 && bytes[0] === 0x89 && ascii(1, 3) === 'PNG' && ascii(12, 4) === 'IHDR') {
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

        return size(view.getUint32(16), view.getUint32(20));
    }
    if (bytes.length >= 30 && ascii(0, 4) === 'RIFF' && ascii(8, 4) === 'WEBP') {
        const kind = ascii(12, 4);

        if (kind === 'VP8X') {
            return size(u24le(24) + 1, u24le(27) + 1);
        }
        if (kind === 'VP8 ' && bytes[23] === 0x9D && bytes[24] === 0x01 && bytes[25] === 0x2A) {
            return size(u16le(26) & 0x3FFF, u16le(28) & 0x3FFF);
        }
        if (kind === 'VP8L' && bytes[20] === 0x2F) {
            const bits = bytes[21]! | (bytes[22]! << 8) | (bytes[23]! << 16) | (bytes[24]! << 24);

            return size((bits & 0x3FFF) + 1, ((bits >>> 14) & 0x3FFF) + 1);
        }

        return undefined;
    }
    if (bytes.length >= 4 && bytes[0] === 0xFF && bytes[1] === 0xD8) {
        for (let offset = 2; offset + 9 <= bytes.length;) {
            if (bytes[offset] !== 0xFF) {
                return undefined;
            }

            const marker = bytes[offset + 1]!;

            if (marker === 0xFF) {
                offset += 1; // Fill byte.
                continue;
            }
            if (marker === 0x01 || (marker >= 0xD0 && marker <= 0xD7)) {
                offset += 2; // No length.
                continue;
            }
            // SOF0..SOF15, except DHT (C4), JPG (C8) and DAC (CC).
            if (marker >= 0xC0 && marker <= 0xCF && marker !== 0xC4 && marker !== 0xC8 && marker !== 0xCC) {
                return size(u16be(offset + 7), u16be(offset + 5));
            }
            if (marker === 0xD9 || marker === 0xDA) {
                return undefined;
            }
            offset += 2 + u16be(offset + 2);
        }
    }

    return undefined;
}

/**
 * The size to upload at, never enlarged: the longest side at most `maxEdge`, or for a tall
 * screenshot or panorama the server's own edge limit; and never over the server's pixel limit.
 */
export function fitSize(width: number, height: number, limits: FitLimits = {}): { width: number; height: number; resized: boolean } {
    const { maxEdge = IMAGE_MAX_EDGE, serverMaxEdge = SERVER_MAX_EDGE, serverMaxPixels = SERVER_MAX_PIXELS } = limits;
    const longest = Math.max(width, height);
    const tall = longest >= TALL_RATIO * Math.min(width, height);
    const edge = tall ? serverMaxEdge : Math.min(maxEdge, serverMaxEdge);
    const scale = Math.min(1, edge / longest, Math.sqrt(serverMaxPixels / (width * height)));

    if (scale >= 1) {
        return { width, height, resized: false };
    }

    let fitted = { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };

    // Rounding up may land a few pixels over the pixel limit: take them off the longer side.
    while (fitted.width * fitted.height > serverMaxPixels && Math.max(fitted.width, fitted.height) > 1) {
        fitted = fitted.width >= fitted.height ? { ...fitted, width: fitted.width - 1 } : { ...fitted, height: fitted.height - 1 };
    }

    return { ...fitted, resized: true };
}

/**
 * Whether to send the file as it is: the server takes its type and size, it needs no resizing,
 * and re-encoding can't help (JPEG and WebP are already compressed; a small PNG is kept sharp).
 */
export function keepsOriginal(file: Pick<Blob, 'size' | 'type'>, size: ImageSize, options: ShrinkImageOptions): boolean {
    const { maxBytes, allowedTypes } = options;

    if ((allowedTypes && !allowedTypes.includes(file.type)) || file.size > maxBytes || fitSize(size.width, size.height, options).resized) {
        return false;
    }

    return file.type === 'image/jpeg' || file.type === 'image/webp' || (file.type === 'image/png' && file.size <= PNG_KEEP_BYTES);
}

/**
 * Types to try, best first. Transparency needs WebP (JPEG would turn it black); an opaque image
 * tries JPEG first, which every browser can encode. Only types the server takes are offered.
 */
export function outputTypes(hasAlpha: boolean, allowedTypes?: string[]): ImageOutputType[] {
    const candidates: ImageOutputType[] = hasAlpha ? ['image/webp'] : ['image/jpeg', 'image/webp'];

    return allowedTypes ? candidates.filter(type => allowedTypes.includes(type)) : candidates;
}

/**
 * Which file to upload. The re-encoded one when the image had to be resized (the original is over
 * the server's edge or pixel limit, so it would be refused however small), when it's smaller, or
 * when the original is too large to send anyway; otherwise the original (re-encoding only cost
 * quality).
 */
export function pickUploadFile<T extends Pick<Blob, 'size'>>(original: T, encoded: T | undefined, maxBytes: number, resized = false): T {
    if (!encoded) {
        return original;
    }

    return resized || encoded.size < original.size || original.size > maxBytes ? encoded : original;
}

function renamed(name: string, type: ImageOutputType): string {
    const extension = type === 'image/jpeg' ? 'jpg' : 'webp';
    const dot = name.lastIndexOf('.');

    return `${dot > 0 ? name.slice(0, dot) : name || 'photo'}.${extension}`;
}

type Canvas2D = OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;

interface DrawTarget {
    context: Canvas2D;
    encode: (type: ImageOutputType, quality: number) => Promise<Blob | null>;
    /** Frees the pixels at once (a 2560 px canvas holds about 26 MB) instead of at garbage collection. */
    release: () => void;
}

function releaser(canvas: { width: number; height: number }): () => void {
    return () => {
        canvas.width = 0;
        canvas.height = 0;
    };
}

function createDrawTarget(width: number, height: number): DrawTarget | undefined {
    if (typeof OffscreenCanvas === 'function') {
        const canvas = new OffscreenCanvas(width, height);
        const context = canvas.getContext('2d');

        if (!context) {
            releaser(canvas)();

            return undefined;
        }

        return { context, encode: (type, quality) => canvas.convertToBlob({ type, quality }), release: releaser(canvas) };
    }
    if (typeof document !== 'undefined') {
        const canvas = document.createElement('canvas');

        canvas.width = width;
        canvas.height = height;

        const context = canvas.getContext('2d');

        if (!context || typeof canvas.toBlob !== 'function') {
            releaser(canvas)();

            return undefined;
        }

        return { context, encode: (type, quality) => new Promise(resolve => canvas.toBlob(resolve, type, quality)), release: releaser(canvas) };
    }

    return undefined;
}

/** Any pixel not fully opaque. When the pixels can't be read, assume there may be transparency. */
function hasTransparency(context: Canvas2D, width: number, height: number): boolean {
    try {
        const { data } = context.getImageData(0, 0, width, height);

        for (let index = 3; index < data.length; index += 4) {
            if (data[index]! < 255) {
                return true;
            }
        }

        return false;
    }
    catch {
        return true;
    }
}

/** The file's first bytes. `FileReader` where `Blob.arrayBuffer` is missing (older browsers). */
async function readHead(file: Blob): Promise<Uint8Array> {
    const head = file.slice(0, HEAD_BYTES);

    if (typeof head.arrayBuffer === 'function') {
        return new Uint8Array(await head.arrayBuffer());
    }

    return new Promise((resolve, reject) => {
        const reader = new FileReader();

        reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
        reader.onerror = () => reject(reader.error);
        reader.readAsArrayBuffer(head);
    });
}

/** Returns the file to upload: a smaller re-encoded copy, or `file` itself. Never rejects. */
export async function shrinkImage(file: File, options: ShrinkImageOptions): Promise<File> {
    const { maxBytes, allowedTypes, quality = IMAGE_QUALITY } = options;
    let bitmap: ImageBitmap | undefined;
    let target: DrawTarget | undefined;

    if (!canReencode(file.type) || typeof createImageBitmap !== 'function') {
        return file;
    }

    try {
        const head = await readHead(file);

        if (isAnimatedImage(head)) {
            return file;
        }

        const header = imageDimensions(head);

        if (header && keepsOriginal(file, header, options)) {
            return file;
        }

        // Photos from phones are often stored sideways with an EXIF rotation: draw them upright.
        bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });

        if (!header && keepsOriginal(file, bitmap, options)) {
            return file;
        }

        const size = fitSize(bitmap.width, bitmap.height, options);
        target = createDrawTarget(size.width, size.height);

        if (!target) {
            return file;
        }

        target.context.drawImage(bitmap, 0, 0, size.width, size.height);

        const hasAlpha = file.type !== 'image/jpeg' && hasTransparency(target.context, size.width, size.height);
        let encoded: File | undefined;

        for (const type of outputTypes(hasAlpha, allowedTypes)) {
            const blob = await target.encode(type, quality);

            // A browser that can't write the type quietly writes PNG instead: try the next type.
            if (blob?.type === type) {
                encoded = new File([blob], renamed(file.name, type), { type, lastModified: file.lastModified });
                break;
            }
        }

        return pickUploadFile(file, encoded, maxBytes, size.resized);
    }
    catch {
        return file;
    }
    finally {
        bitmap?.close();
        target?.release();
    }
}
