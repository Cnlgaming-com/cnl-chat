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
/** The largest ICC profile the server keeps; a file with a larger one is refused. */
const SERVER_MAX_ICC_BYTES = 1024 * 1024;
/** A compressed PNG ICC profile above this might inflate past `SERVER_MAX_ICC_BYTES`: re-encode. */
const PNG_ICC_SAFE_BYTES = 256 * 1024;
/** JPEG frame types the server takes: baseline, extended sequential and progressive (Huffman). */
const JPEG_SERVER_FRAMES: ReadonlySet<number> = new Set([0xC0, 0xC1, 0xC2]);
/** 'ICC_PROFILE\0' plus sequence number and count, before each JPEG ICC chunk. */
const JPEG_ICC_OVERHEAD = 14;
const PNG_SIGNATURE = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];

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
    /**
     * Re-encode even a file that would be kept, and send the re-encoded copy: after the server
     * refused the original.
     */
    reencode?: boolean;
}

export interface ImageSize {
    width: number;
    height: number;
}

export interface ImageHeader extends ImageSize {
    /** From the file's bytes, not its name. */
    type: 'image/jpeg' | 'image/png' | 'image/webp';
    /** Whether the server's container checks would take the file as it is, as far as the header shows. */
    serverSafe: boolean;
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
 * The type, size and server-relevant facts of a PNG, JPEG or WebP, read from its first bytes
 * without decoding it. The type comes from the bytes, never from the file name. `undefined` for any
 * other format, or when the header isn't within `bytes`. Width and height are before EXIF
 * rotation, which never changes the longest side.
 *
 * `serverSafe` is false when the Chat v2 server would refuse the file as it is (its container
 * walker, `chat-v2.image-container.ts`): a JPEG frame type other than baseline, extended or
 * progressive, a sample precision other than 8 bits, an unsupported marker, an ICC profile over
 * 1 MiB, a WebP whose RIFF size runs past the file, or a header this reader can't vouch for. Such a
 * file is always re-encoded. Defects further into the file (a bad chunk CRC, a missing EOI) are not
 * seen here; `useImageDrafts` re-encodes and retries once when the server refuses an original.
 */
export function readImageHeader(bytes: Uint8Array, fileSize = bytes.length): ImageHeader | undefined {
    const ascii = (start: number, length: number) => String.fromCharCode(...bytes.subarray(start, start + length));
    const u16be = (offset: number) => (bytes[offset]! << 8) | bytes[offset + 1]!;
    const u32be = (offset: number) => ((bytes[offset]! << 24) >>> 0) + (bytes[offset + 1]! << 16) + (bytes[offset + 2]! << 8) + bytes[offset + 3]!;
    const u16le = (offset: number) => bytes[offset]! | (bytes[offset + 1]! << 8);
    const u24le = (offset: number) => u16le(offset) | (bytes[offset + 2]! << 16);
    const u32le = (offset: number) => u24le(offset) + ((bytes[offset + 3]! << 24) >>> 0);
    const header = (type: ImageHeader['type'], width: number, height: number, serverSafe: boolean): ImageHeader | undefined =>
        (width > 0 && height > 0 ? { type, width, height, serverSafe } : undefined);

    if (bytes.length >= 33 && PNG_SIGNATURE.every((byte, index) => bytes[index] === byte) && u32be(8) === 13 && ascii(12, 4) === 'IHDR') {
        // Walk the chunks before the image data: a large compressed ICC profile may inflate past
        // the server's 1 MiB. Image data not reached within `bytes`: can't vouch for it.
        let serverSafe = false;

        for (let offset = 33; offset + 8 <= bytes.length;) {
            const length = u32be(offset);
            const type = ascii(offset + 4, 4);

            if (type === 'IDAT') {
                serverSafe = true;
                break;
            }
            if (type === 'IEND' || (type === 'iCCP' && length > PNG_ICC_SAFE_BYTES)) {
                break;
            }
            offset += 12 + length;
        }

        return header('image/png', u32be(16), u32be(20), serverSafe);
    }
    if (bytes.length >= 25 && ascii(0, 4) === 'RIFF' && ascii(8, 4) === 'WEBP') {
        const kind = ascii(12, 4);
        const riffFits = 8 + u32le(4) <= fileSize;

        if (kind === 'VP8X' && bytes.length >= 30) {
            const hasIcc = (bytes[20]! & 0x20) !== 0;
            // The ICC profile, when there is one, is the chunk right after VP8X.
            const iccFits = !hasIcc || (bytes.length >= 38 && ascii(30, 4) === 'ICCP' && u32le(34) <= SERVER_MAX_ICC_BYTES);

            return header('image/webp', u24le(24) + 1, u24le(27) + 1, riffFits && u32le(16) === 10 && iccFits);
        }
        if (kind === 'VP8 ' && bytes.length >= 30 && bytes[23] === 0x9D && bytes[24] === 0x01 && bytes[25] === 0x2A) {
            return header('image/webp', u16le(26) & 0x3FFF, u16le(28) & 0x3FFF, riffFits);
        }
        if (kind === 'VP8L' && bytes[20] === 0x2F) {
            const bits = u32le(21);

            return header('image/webp', (bits & 0x3FFF) + 1, ((bits >>> 14) & 0x3FFF) + 1, riffFits);
        }

        return undefined;
    }
    if (bytes.length >= 4 && bytes[0] === 0xFF && bytes[1] === 0xD8) {
        let iccBytes = 0;
        let markersSafe = true;

        for (let offset = 2; offset + 4 <= bytes.length;) {
            if (bytes[offset] !== 0xFF) {
                return undefined;
            }

            const marker = bytes[offset + 1]!;

            if (marker === 0xFF) {
                offset += 1; // Fill byte.
                continue;
            }
            if (marker === 0x01 || (marker >= 0xD0 && marker <= 0xD7)) {
                offset += 2; // TEM and RST0..RST7 have no length.
                continue;
            }
            if (marker === 0xD9 || marker === 0xDA) {
                return undefined; // EOI or a scan before any frame header.
            }

            const length = u16be(offset + 2);

            if (length < 2) {
                return undefined;
            }
            // Markers the server refuses (another SOI, reserved and JPEG-extension markers).
            if (marker === 0xD8 || (marker >= 0x02 && marker <= 0xBF) || marker === 0xC8 || marker === 0xDE || marker === 0xDF || (marker >= 0xF0 && marker <= 0xFD)) {
                markersSafe = false;
            }
            if (marker === 0xE2 && length - 2 >= JPEG_ICC_OVERHEAD && ascii(offset + 4, 12) === 'ICC_PROFILE\0') {
                iccBytes += length - 2 - JPEG_ICC_OVERHEAD;
            }
            // SOF0..SOF15, except DHT (C4), JPG (C8) and DAC (CC).
            if (marker >= 0xC0 && marker <= 0xCF && marker !== 0xC4 && marker !== 0xC8 && marker !== 0xCC) {
                if (length < 8 || offset + 9 > bytes.length) {
                    return undefined;
                }

                const serverSafe = markersSafe
                    && iccBytes <= SERVER_MAX_ICC_BYTES
                    && JPEG_SERVER_FRAMES.has(marker)
                    && bytes[offset + 4] === 8;

                return header('image/jpeg', u16be(offset + 7), u16be(offset + 5), serverSafe);
            }
            offset += 2 + length;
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

    // Rounding up (or a side clamped to 1 px) may land over the pixel limit: trim the longer side.
    if (fitted.width * fitted.height > serverMaxPixels) {
        fitted = fitted.width >= fitted.height
            ? { ...fitted, width: Math.max(1, Math.floor(serverMaxPixels / fitted.height)) }
            : { ...fitted, height: Math.max(1, Math.floor(serverMaxPixels / fitted.width)) };
    }

    return { ...fitted, resized: true };
}

/**
 * Whether to send the file as it is: its bytes are the type it claims and one the server takes,
 * its container passes the server's checks as far as the header shows, it fits the server's byte
 * limit, it needs no resizing, and re-encoding can't help (JPEG and WebP are already compressed; a
 * small PNG is kept sharp).
 */
export function keepsOriginal(file: Pick<Blob, 'size' | 'type'>, header: ImageHeader, options: ShrinkImageOptions): boolean {
    const { maxBytes, allowedTypes } = options;

    if (!canSendAsIs(file, header, allowedTypes) || file.size > maxBytes || fitSize(header.width, header.height, options).resized) {
        return false;
    }

    return header.type !== 'image/png' || file.size <= PNG_KEEP_BYTES;
}

/** The original could reach the server unchanged: its real type, one the server takes, a safe container. */
function canSendAsIs(file: Pick<Blob, 'type'>, header: ImageHeader | undefined, allowedTypes: string[] | undefined): boolean {
    return !!header && header.serverSafe && header.type === file.type && (!allowedTypes || allowedTypes.includes(header.type));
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
 * Which file to upload. The re-encoded one when the original can't go up as it is (it had to be
 * resized, so it is over the server's edge or pixel limit however small; or its bytes are not a
 * type and container the server takes), when it's smaller, or when the original is too large to
 * send anyway; otherwise the original (re-encoding only cost quality).
 */
export function pickUploadFile<T extends Pick<Blob, 'size'>>(original: T, encoded: T | undefined, maxBytes: number, mustReplace = false): T {
    if (!encoded) {
        return original;
    }

    return mustReplace || encoded.size < original.size || original.size > maxBytes ? encoded : original;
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
async function readHead(file: Blob, length = HEAD_BYTES): Promise<Uint8Array> {
    const head = file.slice(0, length);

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

/**
 * The image type a file really is, from its first bytes (never its name or declared type):
 * JPEG, PNG, GIF, WebP, HEIC/HEIF, AVIF, BMP, TIFF or ICO. `undefined` for anything else (a PDF
 * renamed to `.jpg`, text, an unknown container). HEIC and HEIF are both reported as `image/heic`.
 */
export function detectImageType(bytes: Uint8Array): string | undefined {
    const ascii = (start: number, length: number) => String.fromCharCode(...bytes.subarray(start, start + length));

    if (bytes.length >= 3 && bytes[0] === 0xFF && bytes[1] === 0xD8 && bytes[2] === 0xFF) {
        return 'image/jpeg';
    }
    if (bytes.length >= 8 && PNG_SIGNATURE.every((byte, index) => bytes[index] === byte)) {
        return 'image/png';
    }
    if (bytes.length >= 6 && (ascii(0, 6) === 'GIF87a' || ascii(0, 6) === 'GIF89a')) {
        return 'image/gif';
    }
    if (bytes.length >= 12 && ascii(0, 4) === 'RIFF' && ascii(8, 4) === 'WEBP') {
        return 'image/webp';
    }
    if (bytes.length >= 12 && ascii(4, 4) === 'ftyp') {
        // The major brand, then the compatible brands to the end of the box (or of `bytes`).
        const size = ((bytes[0]! << 24) >>> 0) + (bytes[1]! << 16) + (bytes[2]! << 8) + bytes[3]!;
        const end = Math.min(bytes.length, size >= 16 ? size : bytes.length);
        const brands = [ascii(8, 4)];

        for (let offset = 16; offset + 4 <= end; offset += 4) {
            brands.push(ascii(offset, 4));
        }
        if (brands.some(brand => brand === 'avif' || brand === 'avis')) {
            return 'image/avif';
        }
        if (brands.some(brand => ['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'hevm', 'hevs', 'mif1', 'msf1', 'heif', 'miaf'].includes(brand))) {
            return 'image/heic';
        }
    }
    if (bytes.length >= 18 && ascii(0, 2) === 'BM' && [12, 40, 52, 56, 64, 108, 124].includes(bytes[14]! | (bytes[15]! << 8) | (bytes[16]! << 16))) {
        return 'image/bmp';
    }
    if (bytes.length >= 4 && ((bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0x2A && bytes[3] === 0) || (bytes[0] === 0x4D && bytes[1] === 0x4D && bytes[2] === 0 && bytes[3] === 0x2A))) {
        return 'image/tiff';
    }
    if (bytes.length >= 4 && bytes[0] === 0 && bytes[1] === 0 && bytes[2] === 1 && bytes[3] === 0) {
        return 'image/x-icon';
    }

    return undefined;
}

/** `detectImageType` of a file, reading only its first bytes. */
export async function readImageType(file: Blob): Promise<string | undefined> {
    return detectImageType(await readHead(file, 64));
}

/**
 * Whether an image of the real type `detected` is on the server's list of types. HEIC and HEIF are
 * one family. No list: any detected image type is allowed.
 */
export function isAllowedImageType(detected: string, allowedTypes: readonly string[] | undefined): boolean {
    if (!allowedTypes) {
        return true;
    }

    const family = (type: string) => (type === 'image/heif' ? 'image/heic' : type);

    return allowedTypes.some(type => family(type) === family(detected));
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

        const header = readImageHeader(head, file.size);

        if (!options.reencode && header && keepsOriginal(file, header, options)) {
            return file;
        }

        // Photos from phones are often stored sideways with an EXIF rotation: draw them upright.
        bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });

        const size = fitSize(bitmap.width, bitmap.height, options);
        const mustReplace = size.resized || !!options.reencode || !canSendAsIs(file, header, allowedTypes);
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

        return pickUploadFile(file, encoded, maxBytes, mustReplace);
    }
    catch {
        return file;
    }
    finally {
        bitmap?.close();
        target?.release();
    }
}
