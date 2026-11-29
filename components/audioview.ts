class Interval {
    constructor(public readonly start: number, public readonly end: number) {
        if (end < start) {
            throw new Error(
                `end must be greater than start, but got [${start}-${end}]`
            );
        }
    }

    public static unit(): Interval {
        return new Interval(0, 1);
    }

    public get range(): number {
        return this.end - this.start;
    }

    public pointToPercentage(location: number) {
        const relative = location - this.start;
        return relative / this.range;
    }

    public percentageToPoint(percentage: number) {
        return this.start + percentage * this.range;
    }
}

interface TimeUnits {
    seconds: number;
    samples: number;
    pixels: number;
}

interface LoudnessUnits {
    raw: number;
    pixels: number;
}

class IntervalMapping<T> {
    constructor(private readonly intervals: Record<keyof T, Interval>) {}

    public map(location: number, from: keyof T, to: keyof T) {
        const fromInterval = this.intervals[from];
        const toInterval = this.intervals[to];

        const percentage = fromInterval.pointToPercentage(location);
        const newLocation = toInterval.percentageToPoint(percentage);
        return newLocation;
    }
}

export type AudioLoadPhase = 'downloading' | 'decoding';

/**
 * `total` is `null` when the server doesn't send a `Content-Length` header,
 * in which case only the number of bytes received so far is known
 */
export type AudioLoadProgressCallback = (
    phase: AudioLoadPhase,
    loaded: number,
    total: number | null
) => void;

const fetchBinary = async (
    url: string,
    onProgress?: AudioLoadProgressCallback
): Promise<ArrayBuffer> => {
    const resp = await fetch(url);

    if (!resp.ok) {
        throw new Error(`Failed to fetch ${url}: ${resp.status}`);
    }

    if (onProgress === undefined || resp.body === null) {
        return resp.arrayBuffer();
    }

    const contentLength = parseInt(resp.headers.get('Content-Length') ?? '');
    const total = isNaN(contentLength) ? null : contentLength;

    const reader = resp.body.getReader();
    const chunks: Uint8Array[] = [];
    let loaded = 0;

    onProgress('downloading', 0, total);

    while (true) {
        const { done, value } = await reader.read();
        if (done) {
            break;
        }
        chunks.push(value);
        loaded += value.length;
        onProgress('downloading', loaded, total);
    }

    const result = new Uint8Array(loaded);
    let offset = 0;
    for (const chunk of chunks) {
        result.set(chunk, offset);
        offset += chunk.length;
    }
    return result.buffer;
};

const audioCache = {};

/**
 * Note that `onProgress` is only invoked for the request that actually
 * populates the cache;  callers that hit the cache share its promise, but
 * receive no progress updates.
 */
export const fetchAudio = async (
    url: string,
    context: AudioContext,
    onProgress?: AudioLoadProgressCallback
): Promise<AudioBuffer> => {
    const cached = audioCache[url];
    if (cached !== undefined) {
        return cached;
    }

    const audioBufferPromise = fetchBinary(url, onProgress).then(function (
        data
    ) {
        onProgress?.('decoding', data.byteLength, data.byteLength);
        return new Promise<AudioBuffer>(function (resolve, reject) {
            context.decodeAudioData(
                data,
                (buffer) => resolve(buffer),
                (error) => reject(error)
            );
        });
    });
    audioCache[url] = audioBufferPromise;

    // Don't cache failures, so that a subsequent attempt can retry
    audioBufferPromise.catch(() => {
        if (audioCache[url] === audioBufferPromise) {
            delete audioCache[url];
        }
    });

    return audioBufferPromise;
};

export const playAudio = async (
    url: string,
    context: AudioContext,
    start?: number,
    duration?: number
): Promise<AudioBufferSourceNode> => {
    const audioBuffer = await fetchAudio(url, context);
    const source = context.createBufferSource();
    source.buffer = audioBuffer;
    source.connect(context.destination);
    source.start(0, start, duration);
    return source;
};

// @ts-ignore
export const context = new (window.AudioContext || window.webkitAudioContext)();

/**
 * data url
 */

const safeParseInt = (
    value: string | null | undefined,
    defaultValue: number
): number => {
    if (value === null || value === undefined) {
        return defaultValue;
    }

    const parsed = parseInt(value);
    return isNaN(parsed) ? defaultValue : parsed;
};

type LoadingState =
    | { phase: 'idle' }
    | { phase: 'downloading'; loaded: number; total: number | null }
    | { phase: 'decoding' }
    | { phase: 'error'; message: string };

const formatMegabytes = (bytes: number): string =>
    (bytes / (1024 * 1024)).toFixed(1);

const clamp = (value: number, min: number, max: number): number => {
    if (value < min) {
        return min;
    }

    if (value > max) {
        return max;
    }

    return value;
};

/**
 * Iterative, in-place radix-2 FFT with precomputed twiddle factors and
 * bit-reversal table.  `size` must be a power of two.
 */
class FFT {
    private readonly cosTable: Float32Array;
    private readonly sinTable: Float32Array;
    private readonly reverse: Uint32Array;

    constructor(public readonly size: number) {
        if (size < 2 || (size & (size - 1)) !== 0) {
            throw new Error(`FFT size must be a power of two, but got ${size}`);
        }

        const half = size / 2;
        this.cosTable = new Float32Array(half);
        this.sinTable = new Float32Array(half);
        for (let i = 0; i < half; i++) {
            this.cosTable[i] = Math.cos((-2 * Math.PI * i) / size);
            this.sinTable[i] = Math.sin((-2 * Math.PI * i) / size);
        }

        const bits = Math.log2(size);
        this.reverse = new Uint32Array(size);
        for (let i = 0; i < size; i++) {
            let r = 0;
            for (let b = 0; b < bits; b++) {
                r = (r << 1) | ((i >> b) & 1);
            }
            this.reverse[i] = r;
        }
    }

    public transform(re: Float32Array, im: Float32Array) {
        const n = this.size;

        for (let i = 0; i < n; i++) {
            const j = this.reverse[i];
            if (j > i) {
                let tmp = re[i];
                re[i] = re[j];
                re[j] = tmp;
                tmp = im[i];
                im[i] = im[j];
                im[j] = tmp;
            }
        }

        for (let len = 2; len <= n; len <<= 1) {
            const halfLen = len >> 1;
            const step = n / len;
            for (let start = 0; start < n; start += len) {
                for (let k = 0; k < halfLen; k++) {
                    const wr = this.cosTable[k * step];
                    const wi = this.sinTable[k * step];
                    const a = start + k;
                    const b = a + halfLen;
                    const xr = re[b] * wr - im[b] * wi;
                    const xi = re[b] * wi + im[b] * wr;
                    re[b] = re[a] - xr;
                    im[b] = im[a] - xi;
                    re[a] += xr;
                    im[a] += xi;
                }
            }
        }
    }
}

const SPECTROGRAM_WINDOW_SIZE = 2048;
const SPECTROGRAM_MIN_DB = -90;
const SPECTROGRAM_MAX_DB = -10;
const SPECTROGRAM_MIN_FREQUENCY_HZ = 20;

const spectrogramFFT = new FFT(SPECTROGRAM_WINDOW_SIZE);

const hannWindow = (() => {
    const w = new Float32Array(SPECTROGRAM_WINDOW_SIZE);
    for (let i = 0; i < SPECTROGRAM_WINDOW_SIZE; i++) {
        w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / SPECTROGRAM_WINDOW_SIZE);
    }
    return w;
})();

// Scale so that a full-scale sinusoid peaks at roughly 0 dBFS
const hannNormalization =
    2 / hannWindow.reduce((acc, value) => acc + value, 0);

/**
 * 256-entry RGBA lookup table interpolated from a magma-like set of color
 * stops.  Alpha ramps up with intensity, so quiet regions let the
 * container's background show through.
 */
const spectrogramColormap = (() => {
    const stops: [number, number, number][] = [
        [0, 0, 4],
        [59, 15, 112],
        [140, 41, 129],
        [222, 73, 104],
        [254, 159, 109],
        [252, 253, 191],
    ];
    const lut = new Uint8ClampedArray(256 * 4);
    for (let i = 0; i < 256; i++) {
        const t = i / 255;
        const position = t * (stops.length - 1);
        const lower = Math.floor(position);
        const upper = Math.min(lower + 1, stops.length - 1);
        const frac = position - lower;
        for (let c = 0; c < 3; c++) {
            lut[i * 4 + c] =
                stops[lower][c] + (stops[upper][c] - stops[lower][c]) * frac;
        }
        lut[i * 4 + 3] = Math.min(1, t * 1.5) * 255;
    }
    return lut;
})();

const PEAK_BASE_BLOCK_SIZE = 64;

/**
 * Multi-resolution summary of a signal's peak absolute amplitude.
 *
 * `levels[0][j]` holds the max of |x| over samples
 * `[j * baseBlockSize, (j + 1) * baseBlockSize)`, and each subsequent level
 * halves the resolution, so `levels[k][j] = max(levels[k-1][2j],
 * levels[k-1][2j+1])`.  Total memory is roughly `2 * samples / baseBlockSize`
 * floats.
 */
class PeakPyramid {
    private readonly levels: Float32Array[] = [];

    constructor(
        private readonly samples: Float32Array,
        private readonly baseBlockSize: number = PEAK_BASE_BLOCK_SIZE
    ) {
        const numBlocks = Math.ceil(samples.length / baseBlockSize);
        let current = new Float32Array(numBlocks);

        for (let block = 0; block < numBlocks; block++) {
            const start = block * baseBlockSize;
            const end = Math.min(start + baseBlockSize, samples.length);
            current[block] = this.scanRaw(start, end);
        }
        this.levels.push(current);

        while (current.length > 1) {
            const next = new Float32Array(Math.ceil(current.length / 2));
            for (let j = 0; j < next.length; j++) {
                const left = current[2 * j];
                const right = 2 * j + 1 < current.length ? current[2 * j + 1] : 0;
                next[j] = left > right ? left : right;
            }
            this.levels.push(next);
            current = next;
        }
    }

    private scanRaw(start: number, end: number): number {
        // Note: Math.max/Math.abs compile to branchless instructions, and
        // are ~3x faster here than an equivalent `if`, which mispredicts
        // constantly on audio data
        const samples = this.samples;
        let peak = 0;
        for (let i = start; i < end; i++) {
            peak = Math.max(peak, Math.abs(samples[i]));
        }
        return peak;
    }

    /**
     * Exact max of |x| over samples `[start, end)`.  Ragged edges that
     * don't align with base blocks are scanned directly; the aligned
     * interior is covered by walking up the pyramid, which touches at most
     * two blocks per level.
     */
    public peak(start: number, end: number): number {
        const base = this.baseBlockSize;
        const s = Math.max(0, Math.floor(start));
        const e = Math.min(this.samples.length, Math.ceil(end));

        if (e <= s) {
            return 0;
        }

        const headEnd = Math.min(e, Math.ceil(s / base) * base);
        const tailStart = Math.max(headEnd, Math.floor(e / base) * base);

        let peak = Math.max(
            this.scanRaw(s, headEnd),
            this.scanRaw(tailStart, e)
        );

        let lo = headEnd / base;
        let hi = tailStart / base;

        for (let k = 0; lo < hi && k < this.levels.length; k++) {
            const level = this.levels[k];
            if (lo & 1) {
                peak = Math.max(peak, level[lo++]);
            }
            if (hi & 1) {
                peak = Math.max(peak, level[--hi]);
            }
            lo >>= 1;
            hi >>= 1;
        }

        return peak;
    }
}

const peakPyramidCache = new WeakMap<AudioBuffer, PeakPyramid>();

const getPeakPyramid = (buffer: AudioBuffer): PeakPyramid => {
    let pyramid = peakPyramidCache.get(buffer);
    if (pyramid === undefined) {
        pyramid = new PeakPyramid(buffer.getChannelData(0));
        peakPyramidCache.set(buffer, pyramid);
    }
    return pyramid;
};

// Upper bound on memory used to cache rendered spectrogram columns
const SPECTROGRAM_CACHE_BYTES = 32 * 1024 * 1024;

// Max time spent computing uncached spectrogram columns per animation
// frame;  any remaining columns are filled in on subsequent frames
const SPECTROGRAM_FRAME_BUDGET_MS = 8;

/**
 * Computes spectrogram columns (one pixel wide, `height` pixels tall, RGBA)
 * for a single combination of audio, zoom level and height, and keeps the
 * most recently used ones in an LRU cache.  Column `p` is the STFT frame
 * centered on whole-sound pixel `p`.  Frequency runs logarithmically from
 * SPECTROGRAM_MIN_FREQUENCY_HZ (bottom) to Nyquist (top).
 */
class SpectrogramColumns {
    // Map iteration order is insertion order, so the first key is always
    // the least-recently used
    private readonly columns = new Map<number, Uint8ClampedArray>();
    private readonly maxColumns: number;
    private readonly audioData: Float32Array;

    // The (fractional) FFT bin range covered by each pixel row
    private readonly rowBinLow: Float32Array;
    private readonly rowBinHigh: Float32Array;

    // Scratch space, reused across columns
    private readonly re = new Float32Array(SPECTROGRAM_WINDOW_SIZE);
    private readonly im = new Float32Array(SPECTROGRAM_WINDOW_SIZE);
    private readonly magnitudes = new Float32Array(SPECTROGRAM_WINDOW_SIZE / 2);

    constructor(
        public readonly buffer: AudioBuffer,
        public readonly totalPixels: number,
        public readonly height: number
    ) {
        this.audioData = buffer.getChannelData(0);
        this.maxColumns = Math.max(
            1,
            Math.floor(SPECTROGRAM_CACHE_BYTES / (height * 4))
        );

        const numBins = SPECTROGRAM_WINDOW_SIZE / 2;
        const sampleRate = buffer.sampleRate;
        const nyquist = sampleRate / 2;
        const binHz = sampleRate / SPECTROGRAM_WINDOW_SIZE;
        const minFrequency = Math.min(SPECTROGRAM_MIN_FREQUENCY_HZ, nyquist);
        const logMin = Math.log(minFrequency);
        const logRange = Math.log(nyquist) - logMin;

        // Row 0 is the top (highest frequency)
        this.rowBinLow = new Float32Array(height);
        this.rowBinHigh = new Float32Array(height);
        for (let row = 0; row < height; row++) {
            const fromBottom = height - 1 - row;
            const lowHz = Math.exp(logMin + (fromBottom / height) * logRange);
            const highHz = Math.exp(
                logMin + ((fromBottom + 1) / height) * logRange
            );
            this.rowBinLow[row] = lowHz / binHz;
            this.rowBinHigh[row] = Math.min(highHz / binHz, numBins - 1);
        }
    }

    public matches(
        buffer: AudioBuffer,
        totalPixels: number,
        height: number
    ): boolean {
        return (
            this.buffer === buffer &&
            this.totalPixels === totalPixels &&
            this.height === height
        );
    }

    /**
     * A previously-computed column, if it's still cached
     */
    public get(column: number): Uint8ClampedArray | undefined {
        const cached = this.columns.get(column);
        if (cached !== undefined) {
            // Move to the most-recently-used position
            this.columns.delete(column);
            this.columns.set(column, cached);
        }
        return cached;
    }

    public compute(column: number, centerSample: number): Uint8ClampedArray {
        const { re, im, magnitudes, audioData, rowBinLow, rowBinHigh } = this;
        const windowSize = SPECTROGRAM_WINDOW_SIZE;
        const numBins = windowSize / 2;
        const dbRange = SPECTROGRAM_MAX_DB - SPECTROGRAM_MIN_DB;
        const offset = centerSample - windowSize / 2;

        for (let i = 0; i < windowSize; i++) {
            const index = offset + i;
            const sample =
                index >= 0 && index < audioData.length ? audioData[index] : 0;
            re[i] = sample * hannWindow[i];
            im[i] = 0;
        }

        spectrogramFFT.transform(re, im);

        for (let bin = 0; bin < numBins; bin++) {
            magnitudes[bin] =
                Math.sqrt(re[bin] * re[bin] + im[bin] * im[bin]) *
                hannNormalization;
        }

        const result = new Uint8ClampedArray(this.height * 4);

        for (let row = 0; row < this.height; row++) {
            const low = rowBinLow[row];
            const high = rowBinHigh[row];
            const firstBin = Math.ceil(low);
            const lastBin = Math.floor(high);

            let peak = 0;
            if (lastBin >= firstBin) {
                // Row spans one or more whole bins; take the loudest
                for (let bin = firstBin; bin <= lastBin; bin++) {
                    if (magnitudes[bin] > peak) {
                        peak = magnitudes[bin];
                    }
                }
            } else {
                // Row is narrower than a bin (low frequencies); linearly
                // interpolate between the neighboring bins at its center
                const center = (low + high) / 2;
                const below = Math.floor(center);
                const above = Math.min(below + 1, numBins - 1);
                const frac = center - below;
                peak = magnitudes[below] * (1 - frac) + magnitudes[above] * frac;
            }

            const db = 20 * Math.log10(peak + 1e-12);
            const normalized = clamp((db - SPECTROGRAM_MIN_DB) / dbRange, 0, 1);
            const lutIndex = Math.round(normalized * 255) * 4;
            result[row * 4] = spectrogramColormap[lutIndex];
            result[row * 4 + 1] = spectrogramColormap[lutIndex + 1];
            result[row * 4 + 2] = spectrogramColormap[lutIndex + 2];
            result[row * 4 + 3] = spectrogramColormap[lutIndex + 3];
        }

        this.columns.set(column, result);
        while (this.columns.size > this.maxColumns) {
            const leastRecent = this.columns.keys().next().value;
            this.columns.delete(leastRecent);
        }

        return result;
    }
}

export type AudioViewMode = 'time-series' | 'spectrogram';

const parseViewMode = (value: string | null | undefined): AudioViewMode => {
    return value?.toLowerCase() === 'spectrogram' ? 'spectrogram' : 'time-series';
};

export class AudioView extends HTMLElement {
    public src: string | null;
    public buffer: AudioBuffer | null;
    public height: string | null;
    public samples: string | null;
    public scale: string | null;
    public controls: string | null;
    public color: string | null;
    public view: string | null;

    private isPlaying: boolean = false;
    private playingBuffer: AudioBufferSourceNode | null;
    private timeoutHandle: number | null;
    // Audio-clock time at which playback started, and the span of the sound
    // being played, both used to position the play-head
    private playStartContextTime: number = 0;
    private playStartSeconds: number = 0;
    private playEndSeconds: number = 0;
    private playheadFrame: number | null = null;
    private currentEndTimeSeconds: number | null;
    private loadingState: LoadingState = { phase: 'idle' };
    // Incremented on each `src` change, so that results from a stale load
    // are ignored
    private loadId: number = 0;
    // The pixel <-> time mapping and buffer used by the most recent render,
    // used to preserve scroll position across re-renders
    private renderedMapping: IntervalMapping<TimeUnits> | null = null;
    private renderedBuffer: AudioBuffer | null = null;
    private resizeObserver: ResizeObserver | null = null;
    // Persists across re-renders (e.g., toggling views) and is replaced
    // when the audio, zoom level or height changes
    private spectrogramColumns: SpectrogramColumns | null = null;
    private spectrogramScratch: HTMLCanvasElement | null = null;

    constructor() {
        super();
        this.src = null;
        this.buffer = null;
        this.height = '200';
        this.scale = '1';
        this.samples = '4096';
        this.isPlaying = false;
        this.playingBuffer = null;
        this.timeoutHandle = null;
        this.currentEndTimeSeconds = null;
        this.controls = null;
        this.color = '#ededed';
        this.view = null;
    }

    /**
     * Update the loading overlay in place, rather than re-rendering the whole
     * component, since progress events can arrive very frequently
     */
    private setLoadingState(state: LoadingState) {
        this.loadingState = state;

        const overlay: HTMLDivElement | null = this.shadowRoot?.querySelector(
            '.audio-view-loading'
        );
        if (!overlay) {
            // Not rendered yet; render() will pick up the current state
            return;
        }

        const label: HTMLDivElement = overlay.querySelector(
            '.audio-view-loading-label'
        );
        const track: HTMLDivElement = overlay.querySelector(
            '.audio-view-loading-track'
        );
        const bar: HTMLDivElement = overlay.querySelector(
            '.audio-view-loading-bar'
        );

        overlay.style.display = state.phase === 'idle' ? 'none' : 'flex';
        track.style.display = state.phase === 'error' ? 'none' : 'block';
        bar.classList.remove('indeterminate');
        // Cleared so that a width left over from the determinate download
        // phase can't override the indeterminate style's width
        bar.style.width = '';

        switch (state.phase) {
            case 'downloading':
                if (state.total !== null && state.total > 0) {
                    const pct = clamp(state.loaded / state.total, 0, 1) * 100;
                    label.textContent = `loading ${formatMegabytes(
                        state.loaded
                    )} / ${formatMegabytes(state.total)} MB`;
                    bar.style.width = `${pct.toFixed(1)}%`;
                } else {
                    label.textContent =
                        state.loaded > 0
                            ? `loading ${formatMegabytes(state.loaded)} MB`
                            : 'loading…';
                    bar.classList.add('indeterminate');
                }
                break;
            case 'decoding':
                label.textContent = 'decoding…';
                bar.classList.add('indeterminate');
                break;
            case 'error':
                label.textContent = state.message;
                break;
        }
    }

    private get viewMode(): AudioViewMode {
        return parseViewMode(this.view);
    }

    private get showControls(): boolean {
        if (this.controls === null || this.controls.toLowerCase() === 'false') {
            return false;
        }

        return true;
    }

    private deriveCurrentEndTimeSeconds(
        intervalMapping: IntervalMapping<TimeUnits>,
        container: HTMLDivElement
    ): number {
        const currentPixelPosition = container.scrollLeft;
        const currentVisiblePixels = this.parentElement.clientWidth;
        const endPixelPosition = currentPixelPosition + currentVisiblePixels;

        if (this.buffer !== null) {
            const totalDuration = this.buffer.duration;
            this.currentEndTimeSeconds = Math.min(
                intervalMapping.map(endPixelPosition, 'pixels', 'seconds'),
                totalDuration
            );
        } else {
            this.currentEndTimeSeconds = intervalMapping.map(
                endPixelPosition,
                'pixels',
                'seconds'
            );
        }

        return this.currentEndTimeSeconds;
    }

    /**
     * The canvas only covers the visible area (it's `position: sticky` inside
     * a spacer that's as wide as the whole sound).  This sizes its backing
     * store to the container's current CSS size times `devicePixelRatio`,
     * clears it, and installs a transform so that callers can draw in CSS
     * pixels, relative to the left edge of the visible area.
     */
    private prepareCanvas(
        shadow: ShadowRoot,
        container: HTMLDivElement,
        totalPixels: number
    ): {
        drawContext: CanvasRenderingContext2D;
        // First (whole-sound) pixel column that's visible
        startPixel: number;
        // Number of columns containing audio, which may be less than the
        // canvas width at the end of the sound
        width: number;
        height: number;
    } | null {
        const canvas: HTMLCanvasElement =
            shadow.querySelector('.audio-view-canvas');

        const cssWidth = container.clientWidth;
        const cssHeight = safeParseInt(this.height, 200);
        const dpr = window.devicePixelRatio || 1;

        canvas.style.width = `${cssWidth}px`;
        canvas.style.height = `${cssHeight}px`;

        const backingWidth = Math.round(cssWidth * dpr);
        const backingHeight = Math.round(cssHeight * dpr);
        // Assigning these clears the canvas (and resets its state), so only
        // do it when they actually change
        if (canvas.width !== backingWidth) {
            canvas.width = backingWidth;
        }
        if (canvas.height !== backingHeight) {
            canvas.height = backingHeight;
        }

        const drawContext = canvas.getContext('2d');
        drawContext.setTransform(dpr, 0, 0, dpr, 0, 0);
        drawContext.clearRect(0, 0, cssWidth, cssHeight);

        const startPixel = Math.max(0, Math.floor(container.scrollLeft));
        const width = Math.min(cssWidth, totalPixels - startPixel);

        if (width <= 0 || cssHeight <= 0) {
            return null;
        }

        return { drawContext, startPixel, width, height: cssHeight };
    }

    /**
     * Draw one bar per pixel column, whose height is the peak absolute
     * amplitude over all samples that column covers
     */
    private renderSamples(
        shadow: ShadowRoot,
        totalPixels: number,
        loudnessMapping: IntervalMapping<LoudnessUnits>,
        intervalMapping: IntervalMapping<TimeUnits>,
        container: HTMLDivElement
    ) {
        const viewport = this.prepareCanvas(shadow, container, totalPixels);
        if (viewport === null || this.buffer === null) {
            return;
        }

        const { drawContext, startPixel, width, height } = viewport;
        const pyramid = getPeakPyramid(this.buffer);
        const midline = height / 2;

        drawContext.fillStyle = this.color;
        drawContext.beginPath();

        for (let x = 0; x < width; x++) {
            const pixel = startPixel + x;
            const peak = pyramid.peak(
                intervalMapping.map(pixel, 'pixels', 'samples'),
                intervalMapping.map(pixel + 1, 'pixels', 'samples')
            );
            const barHeight = loudnessMapping.map(
                Math.min(peak, 1),
                'raw',
                'pixels'
            );
            if (barHeight > 0) {
                drawContext.rect(x, midline - barHeight / 2, 1, barHeight);
            }
        }

        // A single fill for all bars is much cheaper than a fillRect each
        drawContext.fill();
    }

    /**
     * Render the spectrogram for the visible region, one STFT frame per
     * pixel column.  Columns are cached, so scrolling only computes those
     * newly revealed.  Uncached columns are computed until the per-frame
     * time budget runs out;  any left over are drawn transparent for now.
     *
     * @returns `true` if every visible column was drawn, `false` if another
     * frame is needed to finish
     */
    private renderSpectrogram(
        shadow: ShadowRoot,
        totalPixels: number,
        intervalMapping: IntervalMapping<TimeUnits>,
        container: HTMLDivElement
    ): boolean {
        const viewport = this.prepareCanvas(shadow, container, totalPixels);
        if (viewport === null || this.buffer === null) {
            return true;
        }
        const { drawContext, startPixel, width, height } = viewport;

        if (
            this.spectrogramColumns === null ||
            !this.spectrogramColumns.matches(this.buffer, totalPixels, height)
        ) {
            this.spectrogramColumns = new SpectrogramColumns(
                this.buffer,
                totalPixels,
                height
            );
        }
        const columns = this.spectrogramColumns;

        const deadline = performance.now() + SPECTROGRAM_FRAME_BUDGET_MS;
        let complete = true;

        const image = new ImageData(width, height);
        const pixels = image.data;

        for (let col = 0; col < width; col++) {
            const pixel = startPixel + col;

            let column = columns.get(pixel);
            if (column === undefined) {
                if (performance.now() >= deadline) {
                    complete = false;
                    continue;
                }
                column = columns.compute(
                    pixel,
                    Math.floor(intervalMapping.map(pixel, 'pixels', 'samples'))
                );
            }

            for (let row = 0; row < height; row++) {
                const pixelIndex = (row * width + col) * 4;
                const columnIndex = row * 4;
                pixels[pixelIndex] = column[columnIndex];
                pixels[pixelIndex + 1] = column[columnIndex + 1];
                pixels[pixelIndex + 2] = column[columnIndex + 2];
                pixels[pixelIndex + 3] = column[columnIndex + 3];
            }
        }

        // The image is computed at CSS-pixel resolution, but the canvas's
        // backing store is scaled by devicePixelRatio.  putImageData ignores
        // transforms, so stage it on a scratch canvas and let drawImage
        // scale it up.
        if (this.spectrogramScratch === null) {
            this.spectrogramScratch = document.createElement('canvas');
        }
        const scratch = this.spectrogramScratch;
        if (scratch.width !== width) {
            scratch.width = width;
        }
        if (scratch.height !== height) {
            scratch.height = height;
        }
        scratch.getContext('2d').putImageData(image, 0, 0);
        drawContext.drawImage(scratch, 0, 0, width, height, 0, 0, width, height);

        return complete;
    }

    /**
     * @returns `true` if the view was fully drawn, `false` if it needs
     * another frame to finish
     */
    private renderView(
        shadow: ShadowRoot,
        totalPixels: number,
        loudnessMapping: IntervalMapping<LoudnessUnits>,
        intervalMapping: IntervalMapping<TimeUnits>,
        container: HTMLDivElement
    ): boolean {
        if (this.viewMode === 'spectrogram') {
            return this.renderSpectrogram(
                shadow,
                totalPixels,
                intervalMapping,
                container
            );
        }

        this.renderSamples(
            shadow,
            totalPixels,
            loudnessMapping,
            intervalMapping,
            container
        );
        return true;
    }

    private render() {
        let shadow: ShadowRoot | null = this.shadowRoot;

        if (!shadow) {
            shadow = this.attachShadow({ mode: 'open' });
        }

        // Re-rendering replaces the scroll container, so remember the time at
        // the left edge of the current view and restore it afterwards.  This
        // is only meaningful if we're still displaying the same audio.
        let restoreStartSeconds: number | null = null;
        const previousContainer: HTMLDivElement | null = shadow.querySelector(
            '.audio-view-container'
        );
        if (
            previousContainer !== null &&
            this.renderedMapping !== null &&
            this.renderedBuffer !== null &&
            this.renderedBuffer === this.buffer
        ) {
            restoreStartSeconds = this.renderedMapping.map(
                previousContainer.scrollLeft,
                'pixels',
                'seconds'
            );
        }

        const duration = this.buffer?.duration ?? 0;

        const secondsInterval = new Interval(0, duration);

        const samplerate = this.buffer?.sampleRate ?? 44100;

        const totalSamples = duration * samplerate;

        const samplesInterval = new Interval(0, totalSamples);

        const samplesPerBar = Math.floor(
            parseInt(this.scale) * safeParseInt(this.samples, 4096)
        );

        const totalPixels = Math.round(totalSamples / samplesPerBar);

        const pixelsInterval = new Interval(0, totalPixels);

        const intervalMapping = new IntervalMapping<TimeUnits>({
            seconds: secondsInterval,
            samples: samplesInterval,
            pixels: pixelsInterval,
        });

        const loudnessInterval = Interval.unit();
        const pixelHeightInterval = new Interval(
            0,
            safeParseInt(this.height, 200)
        );

        const loudnessMapping = new IntervalMapping<LoudnessUnits>({
            raw: loudnessInterval,
            pixels: pixelHeightInterval,
        });

        // TODO: There needs to be a separate canvas container
        shadow.innerHTML = `
            <style>
                .audio-view-wrapper {
                    position: relative;
                    width: 100%;
                }

                .audio-view-container {
                    width: 100%;
                    height: ${this.height}px;
                    overflow-x: ${this.showControls ? 'auto' : 'hidden'};
                    overflow-y: hidden;
                    position: relative;
                    border: solid 1px #eee;

                    background: radial-gradient(
                        circle at 20% 30%,
                        rgba(255, 255, 255, 0.6) 0%,
                        transparent 60%
                    ),
                    radial-gradient(
                        circle at 80% 70%,
                        rgba(255, 255, 255, 0.4) 0%,
                        transparent 60%
                    ),
                    linear-gradient(135deg, #e0c3fc 0%, #8ec5fc 100%);
                    background-blend-mode: soft-light;
                }

                .audio-view-controls-container {
                    /*
                        Positioned relative to the (non-scrolling) wrapper,
                        so the controls stay put as the container scrolls
                    */
                    position: absolute;
                    display: ${this.showControls ? 'block' : 'none'};
                    top: 10px;
                    left: 10px;
                    z-index: 2;
                }

                /*
                    Lives in the non-scrolling wrapper and is positioned
                    per-frame via transform, so moving it never requires
                    redrawing the canvas
                */
                .audio-view-playhead {
                    display: none;
                    position: absolute;
                    top: 0;
                    left: 0;
                    width: 1px;
                    background-color: rgba(30, 20, 60, 0.55);
                    box-shadow: 0 0 3px rgba(255, 255, 255, 0.6);
                    pointer-events: none;
                    will-change: transform;
                    z-index: 1;
                }

                .audio-view-loading {
                    /*
                        Must sit above .audio-view-container, which is
                        positioned and later in the DOM, and so would
                        otherwise paint over this overlay
                    */
                    z-index: 1;
                    position: absolute;
                    top: 0;
                    left: 0;
                    right: 0;
                    bottom: 0;
                    display: none;
                    flex-direction: column;
                    align-items: center;
                    justify-content: center;
                    gap: 8px;
                    pointer-events: none;
                    font-family: sans-serif;
                    font-size: 0.9em;
                    color: #333;
                }

                .audio-view-loading-track {
                    position: relative;
                    width: 40%;
                    max-width: 300px;
                    height: 6px;
                    border-radius: 3px;
                    overflow: hidden;
                    background-color: rgba(255, 255, 255, 0.5);
                }

                .audio-view-loading-bar {
                    height: 100%;
                    width: 0%;
                    border-radius: 3px;
                    background-color: rgba(60, 40, 120, 0.7);
                    transition: width 100ms linear;
                }

                .audio-view-loading-bar.indeterminate {
                    position: absolute;
                    width: 30%;
                    transition: none;
                    animation: audio-view-indeterminate 1.2s ease-in-out infinite;
                }

                @keyframes audio-view-indeterminate {
                    from { left: -30%; }
                    to { left: 100%; }
                }

                .audio-view-button {
                    cursor: pointer;
                    float: left;
                    margin: 3px;
                    padding: 10px;
                    font-size: 1em;
                    font-weight: bold;
                    background-color: #eee;
                }
                
                /*
                    Gives the container its full scrollable width, without
                    a canvas that large (which would cost memory and run
                    into browsers' maximum canvas dimensions for long sounds)
                */
                .audio-view-spacer {
                    width: ${totalPixels.toFixed(0)}px;
                    height: ${this.height}px;
                }

                /*
                    Only as large as the visible area, and pinned to its left
                    edge as the container scrolls;  rendering subtracts the
                    scroll offset
                */
                .audio-view-canvas {
                    display: block;
                    position: sticky;
                    left: 0;
                    cursor: pointer;
                }
            </style>
            <div class="audio-view-wrapper">
                <div class="audio-view-controls-container">
                    <div class="audio-view-controls">
                        <div class="audio-view-button audio-view-zoom-out">-</div>
                        <div class="audio-view-button audio-view-zoom-in">+</div>
                        <div class="audio-view-button audio-view-control">${
                            this.isPlaying ? 'stop' : 'play'
                        }</div>
                        <div class="audio-view-button audio-view-toggle-view">${
                            this.viewMode === 'spectrogram'
                                ? 'waveform'
                                : 'spectrogram'
                        }</div>
                    </div>
                </div>

                <div class="audio-view-playhead"></div>

                <div class="audio-view-loading">
                    <div class="audio-view-loading-label"></div>
                    <div class="audio-view-loading-track">
                        <div class="audio-view-loading-bar"></div>
                    </div>
                </div>

                <div class="audio-view-container">
                    <div class="audio-view-spacer">
                        <canvas class="audio-view-canvas"></canvas>
                    </div>
                    <div>
                        Duration in seconds is ${duration.toFixed(2)} seconds
                    </div>
                </div>
            </div>
        `;

        const container: HTMLDivElement = shadow.querySelector(
            '.audio-view-container'
        );

        this.renderedMapping = intervalMapping;
        this.renderedBuffer = this.buffer;

        // Must happen before anything below reads `container.scrollLeft`
        if (restoreStartSeconds !== null) {
            container.scrollLeft = intervalMapping.map(
                restoreStartSeconds,
                'seconds',
                'pixels'
            );
        }

        this.deriveCurrentEndTimeSeconds(intervalMapping, container);

        // Sync the freshly-rendered overlay with the current loading state
        this.setLoadingState(this.loadingState);

        // Since the canvas no longer scrolls with the content, it must be
        // redrawn to reflect a new scroll position, which happens at most
        // once per animation frame.  The spectrogram may also need several
        // frames to finish computing uncached columns.
        let frameHandle: number | null = null;

        const redraw = () => {
            // A later render() may have replaced this container, in which
            // case there's nothing left for this closure to draw
            if (!container.isConnected) {
                return;
            }
            this.deriveCurrentEndTimeSeconds(intervalMapping, container);
            const complete = this.renderView(
                shadow,
                totalPixels,
                loudnessMapping,
                intervalMapping,
                container
            );
            if (!complete) {
                scheduleRedraw();
            }
        };

        const scheduleRedraw = () => {
            if (frameHandle === null) {
                frameHandle = requestAnimationFrame(() => {
                    frameHandle = null;
                    redraw();
                });
            }
        };

        container.addEventListener('scroll', scheduleRedraw);

        // The canvas is sized to the container, so it must follow resizes.
        // ResizeObserver fires once upon observe(), so skip callbacks where
        // the width hasn't actually changed.
        let observedWidth = container.clientWidth;
        this.resizeObserver?.disconnect();
        this.resizeObserver = new ResizeObserver(() => {
            if (container.clientWidth === observedWidth) {
                return;
            }
            observedWidth = container.clientWidth;
            scheduleRedraw();
        });
        this.resizeObserver.observe(container);

        container.addEventListener('click', (event: PointerEvent) => {
            // The canvas only spans the visible area, so offsetX is no
            // longer a position within the whole sound
            const bounds = container.getBoundingClientRect();
            const clickedPixel =
                event.clientX -
                bounds.left -
                container.clientLeft +
                container.scrollLeft;
            const startSeconds = intervalMapping.map(
                clickedPixel,
                'pixels',
                'seconds'
            );
            this.playAudio(this.src, startSeconds, undefined, event.timeStamp);
        });

        shadow
            .querySelector('.audio-view-zoom-in')
            .addEventListener('click', (event: PointerEvent) => {
                event.stopImmediatePropagation();
                event.stopPropagation();
                const raw = safeParseInt(this.scale, 1) * 0.5;
                const clamped = clamp(raw, 1, 8);
                this.setAttribute('scale', clamped.toString());
            });

        shadow
            .querySelector('.audio-view-zoom-out')
            .addEventListener('click', (event: PointerEvent) => {
                event.stopImmediatePropagation();
                event.stopPropagation();
                const raw = safeParseInt(this.scale, 1) * 2;
                const clamped = clamp(raw, 1, 8);
                this.setAttribute('scale', clamped.toString());
            });

        shadow
            .querySelector('.audio-view-toggle-view')
            .addEventListener('click', (event: PointerEvent) => {
                event.stopImmediatePropagation();
                event.stopPropagation();
                const next: AudioViewMode =
                    this.viewMode === 'spectrogram'
                        ? 'time-series'
                        : 'spectrogram';
                this.setAttribute('view', next);
            });

        const control = shadow.querySelector('.audio-view-control');

        control.addEventListener('click', async (event: PointerEvent) => {
            event.stopPropagation();

            this.isPlaying = !this.isPlaying;
            control.innerHTML = this.isPlaying ? 'stop' : 'play';
            const container = this.shadowRoot.querySelector(
                '.audio-view-container'
            );
            clearTimeout(this.timeoutHandle);

            if (this.isPlaying) {
                const startPositionPixels = container.scrollLeft;
                const startTimeSeconds = intervalMapping.map(
                    startPositionPixels,
                    'pixels',
                    'seconds'
                );
                this.playAudio(this.src, startTimeSeconds);
            } else if (this.playingBuffer !== null) {
                this.playingBuffer.stop();
                this.playingBuffer = null;
            }
        });

        const complete = this.renderView(
            shadow,
            totalPixels,
            loudnessMapping,
            intervalMapping,
            container
        );
        if (!complete) {
            scheduleRedraw();
        }
    }

    public connectedCallback() {
        this.render();

        // disconnectedCallback stops the play-head loop, so resume it if
        // we're reattached mid-playback
        if (this.isPlaying) {
            this.startPlayhead();
        }
    }

    /**
     * Start (if not already running) a per-frame loop that positions the
     * play-head, and hides it once playback has stopped.  The play-head is
     * looked up each frame, since re-renders replace it.
     */
    private startPlayhead() {
        if (this.playheadFrame !== null) {
            return;
        }

        const tick = () => {
            const playhead: HTMLDivElement | null =
                this.shadowRoot?.querySelector('.audio-view-playhead');
            const container: HTMLDivElement | null =
                this.shadowRoot?.querySelector('.audio-view-container');

            if (!this.isPlaying || !this.isConnected) {
                if (playhead) {
                    playhead.style.display = 'none';
                }
                this.playheadFrame = null;
                return;
            }

            if (playhead && container && this.renderedMapping !== null) {
                const seconds = Math.min(
                    this.playStartSeconds +
                        (context.currentTime - this.playStartContextTime),
                    this.playEndSeconds
                );
                const x =
                    this.renderedMapping.map(seconds, 'seconds', 'pixels') -
                    container.scrollLeft;

                // Hidden while scrolled out of view
                if (x < 0 || x > container.clientWidth) {
                    playhead.style.display = 'none';
                } else {
                    playhead.style.display = 'block';
                    playhead.style.height = `${container.clientHeight}px`;
                    playhead.style.transform = `translateX(${
                        container.clientLeft + x
                    }px)`;
                }
            }

            this.playheadFrame = requestAnimationFrame(tick);
        };

        this.playheadFrame = requestAnimationFrame(tick);
    }

    public disconnectedCallback() {
        if (this.playheadFrame !== null) {
            cancelAnimationFrame(this.playheadFrame);
            this.playheadFrame = null;
        }
        this.resizeObserver?.disconnect();
        this.resizeObserver = null;
    }

    public async playAudio(
        url: string,
        startSeconds: number,
        durationSeconds?: number,
        timestamp: number = 0
    ) {
        // An explicit duration always wins;  otherwise, play to the end of
        // the visible region, falling back to the end of the sound.  Either
        // way, never run past the end of the sound, so that the play-head
        // and the "finished" timeout match what's actually audible.
        const soundEndSeconds =
            this.buffer !== null ? this.buffer.duration : Infinity;
        const remainingSeconds = Math.max(0, soundEndSeconds - startSeconds);

        let duration: number;
        if (durationSeconds !== undefined) {
            duration = durationSeconds;
        } else if (this.currentEndTimeSeconds !== null) {
            duration = this.currentEndTimeSeconds - startSeconds;
        } else {
            duration = Number.isFinite(remainingSeconds) ? remainingSeconds : 5;
        }
        duration = Math.max(0, Math.min(duration, remainingSeconds));

        const playedEvent = new CustomEvent('audio-view-played', {
            cancelable: true,
            bubbles: true,
            detail: {
                url,
                startSeconds,
                durationSeconds: duration,
                eventTime: timestamp / 1000,
            },
        });
        this.dispatchEvent(playedEvent);

        const source = await playAudio(url, context, startSeconds, duration);

        // Only one sound at a time;  starting playback (e.g., clicking while
        // already playing) replaces whatever is currently playing.  This
        // happens after the await, so that with rapid clicks, each new
        // source stops the one that resolved before it.
        if (this.playingBuffer !== null) {
            this.playingBuffer.stop();
        }
        this.playingBuffer = source;

        this.isPlaying = true;

        // The source has just been started, so this is when `startSeconds`
        // is heard.  The play-head tracks the audio clock rather than
        // wall-clock time, so it stays in sync with what's audible.
        this.playStartContextTime = context.currentTime;
        this.playStartSeconds = startSeconds;
        this.playEndSeconds = startSeconds + duration;
        this.startPlayhead();

        const audioView = this.shadowRoot.querySelector('.audio-view-control');
        audioView.innerHTML = 'stop';

        const canvas = this.shadowRoot.querySelector('canvas');
        canvas.style.filter = '';

        // A previous playback's timeout (e.g., when clicking to play while
        // already playing) would otherwise mark this one as finished early
        clearTimeout(this.timeoutHandle);

        // @ts-ignore
        this.timeoutHandle = setTimeout(() => {
            this.isPlaying = false;
            this.playingBuffer = null;
            const audioView = this.shadowRoot.querySelector(
                '.audio-view-control'
            );
            audioView.innerHTML = 'play';
        }, duration * 1000);
    }

    public static get observedAttributes(): (keyof AudioView)[] {
        return [
            'src',
            'scale',
            'height',
            'samples',
            'controls',
            'color',
            'view',
        ];
    }

    public attributeChangedCallback(
        property: string,
        oldValue: string,
        newValue: string
    ) {
        if (newValue === oldValue) {
            return;
        }

        this[property] = newValue;

        if (property === 'src') {
            const loadId = ++this.loadId;
            const isCurrent = () => loadId === this.loadId;

            if (!newValue) {
                this.buffer = null;
                this.loadingState = { phase: 'idle' };
                this.render();
                return;
            }

            // Show an indeterminate state immediately;  if this URL is
            // already cached (or in flight for another element) no progress
            // events will follow
            this.setLoadingState({
                phase: 'downloading',
                loaded: 0,
                total: null,
            });

            fetchAudio(newValue, context, (phase, loaded, total) => {
                if (!isCurrent()) {
                    return;
                }
                this.setLoadingState(
                    phase === 'downloading'
                        ? { phase, loaded, total }
                        : { phase: 'decoding' }
                );
            })
                .then((buf) => {
                    if (!isCurrent()) {
                        return;
                    }
                    this.buffer = buf;
                    this.loadingState = { phase: 'idle' };
                    this.render();
                    const loadedEvent = new CustomEvent('audio-view-loaded', {
                        bubbles: true,
                        cancelable: true,
                        detail: { url: this.src },
                    });
                    this.dispatchEvent(loadedEvent);
                })
                .catch((error) => {
                    if (!isCurrent()) {
                        return;
                    }
                    console.error(error);
                    this.setLoadingState({
                        phase: 'error',
                        message: 'failed to load audio',
                    });
                });
            return;
        }

        if (property === 'scale') {
            this.render();
            return;
        }

        if (property === 'controls') {
            this.render();
            return;
        }

        if (property === 'color') {
            this.render();
            return;
        }

        if (property === 'view') {
            this.render();
            return;
        }
    }
}

window.customElements.define('audio-view', AudioView);
