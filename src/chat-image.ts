/**
 * Shrinks a photo before upload: longest side at most `IMAGE_MAX_EDGE`, re-encoded as JPEG or WebP
 * at `IMAGE_QUALITY`. Phone photos (often 3-12 MB) usually end up at 0.5-2 MB, under the server's
 * 5 MB limit.
 *
 * Never fails: anything it can't or shouldn't re-encode (GIF, animation, SVG, a type the browser
 * can't decode, a browser without `createImageBitmap` or a canvas) is returned as it was.
 */

export const IMAGE_MAX_EDGE = 2560;
export const IMAGE_QUALITY = 0.85;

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

/** The size to draw at: the longest side at most `maxEdge`, never enlarged. */
export function scaledSize(width: number, height: number, maxEdge = IMAGE_MAX_EDGE): { width: number; height: number; resized: boolean } {
    const longest = Math.max(width, height);

    if (longest <= maxEdge) {
        return { width, height, resized: false };
    }

    const scale = maxEdge / longest;

    return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)), resized: true };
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
    const { maxBytes, allowedTypes, maxEdge = IMAGE_MAX_EDGE, quality = IMAGE_QUALITY } = options;
    let bitmap: ImageBitmap | undefined;
    let target: DrawTarget | undefined;

    if (!canReencode(file.type) || typeof createImageBitmap !== 'function') {
        return file;
    }

    try {
        if (isAnimatedImage(await readHead(file))) {
            return file;
        }

        // Photos from phones are often stored sideways with an EXIF rotation: draw them upright.
        bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });

        const size = scaledSize(bitmap.width, bitmap.height, maxEdge);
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
