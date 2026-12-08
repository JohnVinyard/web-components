import { FilesetResolver, HandLandmarker } from '@mediapipe/tasks-vision';

interface ForceInjectionEvent {
    force: Float32Array;
    location: Float32Array;
    type: 'force-injection';
}

interface AdjustParameterEvent {
    value: number;
    name: 'tension' | 'mass' | 'damping' | 'model-type';
    type: 'adjust-parameter';
}

type ModelType = 'string' | 'plate' | 'random' | 'harp' | 'gong';

/** How the finger excites the mesh */
type Excitation = 'pluck' | 'bow';

interface ChangeExcitationEvent {
    value: Excitation;
    type: 'excitation';
}

interface ChangeModelTypeEvent {
    value: ModelType;
    type: 'model-type';
}

/**
 * The finger (the mouse while pressed).  Sent on press, on each move while
 * pressed, and with `active: false` on release.
 */
interface FingerEvent {
    type: 'finger';
    /** Which finger: 0 for the mouse or a touch, then tracked fingertips */
    id: number;
    active: boolean;
    /** [vertical, horizontal], as fractions of the drawing's height and width */
    position: [number, number];
    /** As a fraction of the drawing's height */
    radius: number;
    /** The drawing's width / height */
    aspectRatio: number;
    /** Time for the worklet to glide to `position` from the previous one */
    glideSeconds?: number;
}

interface MassInfo {
    position: Float32Array;
}

interface SpringInfo {
    m1: Float32Array;
    m2: Float32Array;
}

interface MeshInfo {
    masses: MassInfo[];
    springs: SpringInfo[];
    struck: Float32Array | null;
}

const pointsEqual = (p1: Float32Array, p2: Float32Array): boolean => {
    return p1[0] == p2[0] && p1[1] == p2[1];
};

/**
 * The chosen model is kept in the URL's query string (e.g.
 * `string.html?model=harp`), so it survives reloads and can be linked to.
 * The default model is left out of the URL.
 */
const MODEL_TYPES: readonly ModelType[] = [
    'string',
    'plate',
    'random',
    'harp',
    'gong',
];

/**
 * Models drawn in a centered square, so they stay round, rather than
 * stretched to fill the drawing
 */
const isRound = (model: ModelType): boolean => model === 'gong';
const DEFAULT_MODEL: ModelType = 'string';
const MODEL_QUERY_PARAM = 'model';

const MODEL_LABELS: Record<ModelType, string> = {
    string: 'String',
    plate: 'Plate',
    random: 'Random',
    harp: 'Harp',
    gong: 'Gong',
};

/**
 * The style's typeface (Archivo, normal and expanded widths).  Fonts only
 * load from the document, not a shadow root, so this is added to the page's
 * head once.
 */
const FONT_STYLESHEET_ID = 'physical-string-sim-fonts';
const FONT_STYLESHEET_URL =
    'https://fonts.googleapis.com/css2?family=Archivo:wdth,wght@100,400;100,600;100,700;125,700;125,900&display=swap';

const loadFonts = () => {
    if (document.getElementById(FONT_STYLESHEET_ID)) {
        return;
    }
    const link = document.createElement('link');
    link.id = FONT_STYLESHEET_ID;
    link.rel = 'stylesheet';
    link.href = FONT_STYLESHEET_URL;
    document.head.appendChild(link);
};

const isModelType = (value: string | null): value is ModelType =>
    MODEL_TYPES.indexOf(value as ModelType) !== -1;

/** The model named in the current URL, or the default */
const modelFromUrl = (): ModelType => {
    const value = new URL(window.location.href).searchParams.get(
        MODEL_QUERY_PARAM
    );
    return isModelType(value) ? value : DEFAULT_MODEL;
};

/** The current URL, changed to name `model` (keeping any other parameters) */
const urlForModel = (model: ModelType): string => {
    const url = new URL(window.location.href);
    if (model === DEFAULT_MODEL) {
        url.searchParams.delete(MODEL_QUERY_PARAM);
    } else {
        url.searchParams.set(MODEL_QUERY_PARAM, model);
    }
    return url.toString();
};

/**
 * Convolution reverb impulse responses (the same set as the matching-pursuit
 * dho-synth demo), fetched on demand from a public bucket that allows
 * cross-origin requests
 */
const REVERB_BASE_URL = 'https://matching-pursuit-reverbs.s3.amazonaws.com/';
const REVERB_FILES: readonly string[] = [
    'Block Inside.wav',
    'Bottle Hall.wav',
    'Cement Blocks 1.wav',
    'Cement Blocks 2.wav',
    'Chateau de Logne, Outside.wav',
    'Conic Long Echo Hall.wav',
    'Deep Space.wav',
    'Derlon Sanctuary.wav',
    'Direct Cabinet N1.wav',
    'Direct Cabinet N2.wav',
    'Direct Cabinet N3.wav',
    'Direct Cabinet N4.wav',
    'Five Columns Long.wav',
    'Five Columns.wav',
    'French 18th Century Salon.wav',
    'Going Home.wav',
    'Greek 7 Echo Hall.wav',
    'Highly Damped Large Room.wav',
    'In The Silo Revised.wav',
    'In The Silo.wav',
    'Large Bottle Hall.wav',
    'Large Long Echo Hall.wav',
    'Large Wide Echo Hall.wav',
    'Masonic Lodge.wav',
    'Musikvereinsaal.wav',
    'Narrow Bumpy Space.wav',
    'Nice Drum Room.wav',
    'On a Star.wav',
    'Parking Garage.wav',
    'Rays.wav',
    'Right Glass Triangle.wav',
    'Ruby Room.wav',
    'Scala Milan Opera Hall.wav',
    'Small Drum Room.wav',
    'Small Prehistoric Cave.wav',
    'St Nicolaes Church.wav',
    'Trig Room.wav',
    'Vocal Duo.wav',
];

/** The reverb dropdown's value for no reverb */
const NO_REVERB = '';

const DEFAULT_REVERB_MIX = 0.35;

/** Time constant for wet/dry changes, so moving the slider doesn't click */
const REVERB_MIX_SMOOTHING_SECONDS = 0.02;

const reverbLabel = (file: string): string => file.replace(/\.wav$/, '');

/**
 * AR mode: the camera image fills the window, mirrored, with the mesh drawn
 * over it, and the tips of one hand (tracked with MediaPipe) touch the mesh
 * as fingers (for now, just the index fingertip).
 *
 * MediaPipe's WASM is loaded from a CDN, matching the installed package
 * version.
 */
const MEDIAPIPE_WASM_URL =
    'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.22-rc.20250304/wasm';
const HAND_MODEL_URL =
    'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task';

/**
 * MediaPipe landmark indices of the tracked fingertips: just the index
 * finger for now.  (The thumb, middle, ring and pinky tips are 4, 12, 16 and
 * 20; the worklet accepts up to five fingertips.)
 */
const FINGERTIP_LANDMARKS: readonly number[] = [8];

/** Finger ids sent to the worklet: the mouse is 0, fingertips follow */
const MOUSE_FINGER_ID = 0;
const fingertipId = (tip: number): number => tip + 1;
const N_FINGERS = 1 + FINGERTIP_LANDMARKS.length;

/**
 * Fingertips glide to each tracked position over the time since the
 * previous camera frame (clamped to these bounds), so they move smoothly
 * between frames rather than jumping
 */
const MIN_FINGERTIP_GLIDE_SECONDS = 0.016;
const MAX_FINGERTIP_GLIDE_SECONDS = 0.1;

let handLandmarkerPromise: Promise<HandLandmarker> | null = null;

/** Load MediaPipe's hand landmarker once, and share it */
const getHandLandmarker = (): Promise<HandLandmarker> => {
    if (!handLandmarkerPromise) {
        handLandmarkerPromise = FilesetResolver.forVisionTasks(
            MEDIAPIPE_WASM_URL
        )
            .then((vision) =>
                HandLandmarker.createFromOptions(vision, {
                    baseOptions: { modelAssetPath: HAND_MODEL_URL },
                    numHands: 1,
                    runningMode: 'VIDEO',
                })
            )
            .catch((err) => {
                // Let a later attempt retry
                handLandmarkerPromise = null;
                throw err;
            });
    }
    return handLandmarkerPromise;
};

/** A running AR session */
interface ArSession {
    stream: MediaStream | null;
    animationFrame: number | null;
    /** False once stopped, so async startup steps can bail out */
    running: boolean;
}

/** Radius of a drawn mass, as a fraction of the drawing's height */
const MASS_RADIUS = 0.004;

/**
 * Radius of the finger (the mouse while pressed), as a fraction of the
 * drawing's height.  The worklet uses this for collisions too.
 */
const FINGER_RADIUS = 0.012;

/**
 * Width of a spring's line, in screen pixels.  Lines use
 * `vector-effect="non-scaling-stroke"`, so the stretched viewBox doesn't make
 * horizontal lines thicker than vertical ones.
 */
const SPRING_STROKE_PX = 1;

/**
 * The drawing's viewBox ("0 0 1 1") is stretched non-uniformly
 * (`preserveAspectRatio="none"`) to fill its box, which would turn circles
 * into ellipses matching the box's width:height ratio.  This scales x by the
 * inverse of that ratio, pivoted on the shape's own position, to cancel the
 * stretching without moving the shape.
 */
const compensateForAspectRatio = (
    x: number,
    y: number,
    widthToHeightRatio: number
): string =>
    `translate(${x} ${y}) scale(${1 / widthToHeightRatio} 1) translate(${-x} ${-y})`;

export class PhysicalStringSimulation extends HTMLElement {
    private audioContext: AudioContext | null = null;
    private widthToHeightRatio: number = 1;
    private resizeObserver: ResizeObserver | null = null;
    private onKeyDown: ((event: KeyboardEvent) => void) | null = null;
    private onPopState: (() => void) | null = null;
    private node: AudioWorkletNode | null = null;
    private mostRecentlyStruck: Float32Array | null;
    private isUsingAccelerometer: boolean = false;

    /**
     * Reverb: the worklet feeds `dryGain` directly and `wetGain` through
     * `convolver`, and both go to the speakers
     */
    private convolver: ConvolverNode | null = null;
    private dryGain: GainNode | null = null;
    private wetGain: GainNode | null = null;
    private reverbFile: string = NO_REVERB;
    private reverbMix: number = DEFAULT_REVERB_MIX;
    /** Decoded impulse responses, by file (failed loads are removed) */
    private readonly reverbBuffers = new Map<string, Promise<AudioBuffer>>();
    /** Incremented on each choice, so a slow load can't replace a newer one */
    private reverbGeneration: number = 0;

    private arSession: ArSession | null = null;
    private excitation: Excitation = 'pluck';

    /** The pointer acting as the finger, while one is pressed */
    private activePointerId: number | null = null;

    constructor() {
        super();
    }

    /** Ends AR mode (set up by render()) */
    private stopAr: () => void = () => {};

    private render() {
        // The shadow DOM is rebuilt below, so end any AR session using it
        this.stopAr();

        let shadow: ShadowRoot | null = this.shadowRoot;

        if (!shadow) {
            shadow = this.attachShadow({ mode: 'open' });
        }

        shadow.innerHTML = `
        <style>
            /* Bauhaus prints: the simulation is a framed screen-print (series
               line, wide title, art field, ruled data footer) on paper, with
               the controls as a plain form beneath it */
            :host {
                color-scheme: light dark;
                --bg: light-dark(#f4ecd9, #191715);
                --ink: light-dark(#1d1b19, #f1e8d3);
                --soft: light-dark(#5f574a, #b9af9b);
                --line: light-dark(#d9ccb0, #36322c);
                --panel: light-dark(#ebe0c6, #211f1c);
                --paper: #efe4cc;
                --k: #1d1b19;
                --pine: #1f6b45;
                --petrol: #0f5e86;
                --verm: #e4482a;
                --blush: #f2a3b8;
                --saffron: #f0b51e;
                --plum: #6b1f3a;
                --indigo: #3b3a9e;

                display: block;
                color: var(--ink);
                font: 16px/1.6 Archivo, system-ui, sans-serif;
            }

            /* Each model's art field: one of the palette's clashing pairs */
            #stage {
                position: relative;
                --field: var(--petrol);
                --mark: var(--verm);
                --hit: var(--saffron);
            }
            #stage[data-model='plate'] {
                --field: var(--pine);
                --mark: var(--blush);
                --hit: var(--saffron);
            }
            #stage[data-model='random'] {
                --field: var(--plum);
                --mark: var(--saffron);
                --hit: var(--blush);
            }
            #stage[data-model='harp'] {
                --field: var(--indigo);
                --mark: var(--blush);
                --hit: var(--saffron);
            }

            #stage[data-model='gong'] {
                --field: var(--saffron);
                --mark: var(--plum);
                --hit: var(--verm);
            }
            /* Plum is too dark to see over the camera image */
            :host(.ar) #stage[data-model='gong'] {
                --mark: var(--saffron);
                --hit: var(--blush);
            }

            .print {
                margin: 0;
                background: var(--paper);
                color: var(--k);
                padding: clamp(14px, 3vw, 36px) clamp(14px, 3vw, 36px)
                    clamp(12px, 2.4vw, 28px);
                border: 6px solid #d9c49a;
                box-shadow: 0 1px 0 rgba(0, 0, 0, 0.08),
                    0 10px 24px -12px rgba(0, 0, 0, 0.35);
            }

            .print .hd {
                display: flex;
                justify-content: space-between;
                gap: 16px;
                font-size: 13px;
                font-weight: 600;
                line-height: 1.4;
                letter-spacing: 0.04em;
                text-transform: uppercase;
            }

            .print .sub {
                font-size: 12px;
                opacity: 0.7;
                margin: 2px 0 8px;
            }

            .print h2 {
                font-family: Archivo, system-ui, sans-serif;
                font-stretch: 125%;
                font-weight: 900;
                text-transform: uppercase;
                letter-spacing: 0.02em;
                line-height: 1.05;
                font-size: clamp(28px, 5vw, 52px);
                margin: 0 0 clamp(12px, 2vw, 24px);
            }

            .print .ft {
                display: grid;
                grid-template-columns: 1fr auto;
                gap: 16px;
                align-items: center;
                margin-top: clamp(12px, 2vw, 24px);
                padding-top: clamp(8px, 1.4vw, 16px);
                border-top: 1px solid var(--k);
                font-size: 13px;
                font-weight: 600;
                line-height: 1.4;
                letter-spacing: 0.04em;
                text-transform: uppercase;
            }

            .print .ft svg {
                width: 30px;
                height: 30px;
            }

            #click-area {
                width: 100%;
                height: 50vh;
                cursor: crosshair;
                /* Dragging plays the instrument, rather than scrolling or
                   selecting */
                touch-action: none;
                user-select: none;
                -webkit-user-select: none;
                position: relative;
                background: var(--field);
            }

            #click-area svg {
                display: block;
            }

            #click-area line {
                stroke: var(--mark);
            }

            #click-area circle {
                fill: var(--mark);
            }

            #click-area circle.struck {
                fill: var(--hit);
            }

            #finger-overlay {
                z-index: 1;
                position: absolute;
                top: 0;
                left: 0;
                width: 100%;
                height: 100%;
                pointer-events: none;
            }

            #finger-overlay circle {
                fill: color-mix(in srgb, var(--paper) 55%, transparent);
                stroke: var(--k);
            }

            #stage-buttons {
                position: absolute;
                top: 12px;
                right: 12px;
                z-index: 2;
                display: flex;
                gap: 8px;
            }

            .btn {
                font: 700 13px Archivo, system-ui, sans-serif;
                font-stretch: 125%;
                text-transform: uppercase;
                letter-spacing: 0.02em;
                min-height: 44px;
                padding: 0 16px;
                border-radius: 2px;
                border: 1.5px solid var(--k);
                background: var(--paper);
                color: var(--k);
                cursor: pointer;
                transition: filter 0.15s, transform 0.15s;
            }

            .btn:hover {
                filter: brightness(1.05);
                transform: translateY(-1px);
            }

            button:focus-visible,
            select:focus-visible,
            input:focus-visible {
                outline: 3px solid var(--indigo);
                outline-offset: 2px;
            }

            #ar-video {
                display: none;
                position: absolute;
                inset: 0;
                width: 100%;
                height: 100%;
                object-fit: cover;
                /* Mirrored, so moving your hand right moves it right on
                   screen */
                transform: scaleX(-1);
            }

            #ar-status {
                display: none;
                position: absolute;
                left: 50%;
                bottom: 24px;
                transform: translateX(-50%);
                z-index: 2;
                padding: 8px 16px;
                border-radius: 2px;
                background: var(--k);
                color: var(--paper);
                font-size: 15px;
                font-weight: 600;
                pointer-events: none;
            }

            :host(.ar) #ar-video,
            :host(.ar) #ar-status:not(:empty) {
                display: block;
            }

            /* AR: the camera fills the window, with the mesh over it */
            :host(.ar) #stage {
                position: fixed;
                inset: 0;
                z-index: 1000;
                background: #000;
            }

            :host(.ar) #click-area {
                height: 100%;
                /* Dim the camera image a little so the mesh stands out */
                background: rgba(0, 0, 0, 0.25);
            }

            :host(.ar) #controls,
            :host(.ar) #fullscreen-toggle {
                display: none;
            }

            /* Expanded: the drawing fills the window and the controls hide */
            :host(.expanded) #stage {
                position: fixed;
                inset: 0;
                z-index: 1000;
            }

            :host(.expanded) #click-area {
                height: 100%;
            }

            :host(.expanded) #controls {
                display: none;
            }

            #controls {
                display: grid;
                grid-template-columns: minmax(0, 2fr) minmax(0, 1fr);
                gap: 28px 40px;
                margin-top: 32px;
                padding: clamp(20px, 3vw, 32px);
                background: var(--panel);
                border-top: 1.5px solid var(--ink);
            }

            @media (max-width: 760px) {
                #controls {
                    grid-template-columns: minmax(0, 1fr);
                }
            }

            .group h3 {
                margin: 0 0 16px;
                font-family: Archivo, system-ui, sans-serif;
                font-stretch: 125%;
                font-weight: 900;
                font-size: 16px;
                line-height: 1.05;
                letter-spacing: 0.02em;
                text-transform: uppercase;
            }

            .group .fields {
                display: grid;
                grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
                gap: 20px 32px;
            }

            label {
                display: block;
                font-weight: 600;
                margin-bottom: 6px;
            }

            #reverb-status {
                font-weight: 400;
                color: var(--soft);
            }

            select {
                width: 100%;
                font: 16px Archivo, system-ui, sans-serif;
                min-height: 46px;
                padding: 0 12px;
                border-radius: 2px;
                border: 1.5px solid var(--ink);
                background: var(--bg);
                color: var(--ink);
            }

            select:disabled {
                opacity: 0.6;
            }

            input[type='range'] {
                width: 100%;
                min-height: 32px;
                margin: 0;
                accent-color: var(--pine);
            }

            /* The accelerometer checkbox as a toggle switch */
            .tg {
                display: flex;
                align-items: center;
                gap: 12px;
                cursor: pointer;
                font-weight: 600;
                margin: 0;
                align-self: end;
                min-height: 46px;
            }

            .tg input {
                appearance: none;
                -webkit-appearance: none;
                flex: none;
                width: 54px;
                height: 30px;
                border-radius: 999px;
                background: var(--line);
                position: relative;
                cursor: pointer;
                margin: 0;
                transition: background 0.2s;
            }

            .tg input::after {
                content: '';
                position: absolute;
                top: 3px;
                left: 3px;
                width: 24px;
                height: 24px;
                border-radius: 50%;
                background: #fff;
                transition: left 0.2s;
            }

            .tg input:checked {
                background: var(--pine);
            }

            .tg input:checked::after {
                left: 27px;
                background: var(--blush);
            }

            @media (prefers-reduced-motion: reduce) {
                * {
                    transition: none !important;
                }
            }
        </style>
        <figure class="print">
            <div class="hd">
                <span>Physical models</span>
                <span id="series-number"></span>
            </div>
            <div class="sub">Spring–mass synthesis</div>
            <h2 id="model-title"></h2>
            <div id="stage">
                <video id="ar-video" autoplay muted playsinline></video>
                <div id="click-area"></div>
                <svg
                    id="finger-overlay"
                    viewBox="0 0 1 1"
                    preserveAspectRatio="none"
                >
                    ${Array.from(
                        { length: N_FINGERS },
                        (_, id) => `<circle
                            id="finger-${id}"
                            r="${FINGER_RADIUS}"
                            stroke-width="1"
                            vector-effect="non-scaling-stroke"
                            visibility="hidden"
                        ></circle>`
                    ).join('')}
                </svg>
                <div id="stage-buttons">
                    <button id="ar-toggle" class="btn" type="button">AR</button>
                    <button id="fullscreen-toggle" class="btn" type="button">
                        Full screen
                    </button>
                </div>
                <div id="ar-status"></div>
            </div>
            <div class="ft">
                <span id="mesh-stats"></span>
                <svg viewBox="0 0 30 30" aria-hidden="true">
                    <circle
                        cx="15"
                        cy="15"
                        r="7"
                        fill="none"
                        stroke="currentColor"
                        stroke-width="1.5"
                    />
                    <ellipse
                        cx="15"
                        cy="15"
                        rx="13"
                        ry="5"
                        fill="none"
                        stroke="currentColor"
                        stroke-width="1.5"
                        transform="rotate(-25 15 15)"
                    />
                </svg>
            </div>
        </figure>
        <div id="controls">
            <section class="group" aria-labelledby="instrument-heading">
                <h3 id="instrument-heading">Instrument</h3>
                <div class="fields">
                    <div class="control">
                        <label for="model-type">Model</label>
                        <select name="model-type" id="model-type" disabled>
                            ${MODEL_TYPES.map(
                                (model) =>
                                    `<option value="${model}">${MODEL_LABELS[model]}</option>`
                            ).join('')}
                        </select>
                    </div>
                    <div class="control">
                        <label for="excitation">Play with</label>
                        <select name="excitation" id="excitation">
                            <option value="pluck">Pluck</option>
                            <option value="bow">Bow</option>
                        </select>
                    </div>
                    <div class="control">
                        <label for="tension-slider">Tension</label>
                        <input
                            type="range"
                            name="tension-slider"
                            id="tension-slider"
                            value="0.5"
                            min="0.01"
                            max="5"
                            step="0.001"
                        />
                    </div>
                    <div class="control">
                        <label for="mass-slider">Mass</label>
                        <input
                            type="range"
                            name="mass-slider"
                            id="mass-slider"
                            value="10"
                            min="2"
                            max="100"
                            step="1"
                        />
                    </div>
                    <div class="control">
                        <label for="damping-slider">Resonance</label>
                        <input
                            type="range"
                            name="damping-slider"
                            id="damping-slider"
                            value="0.9998"
                            min="0.998"
                            max="0.9999"
                            step="0.0001"
                        />
                    </div>
                    <label class="control tg" for="use-accelerometer">
                        <input
                            type="checkbox"
                            id="use-accelerometer"
                            name="use-accelerometer"
                        />
                        Use accelerometer
                    </label>
                </div>
            </section>
            <section class="group" aria-labelledby="room-heading">
                <h3 id="room-heading">Room</h3>
                <div class="fields">
                    <div class="control">
                        <label for="reverb-select">
                            Reverb <span id="reverb-status"></span>
                        </label>
                        <select name="reverb-select" id="reverb-select" disabled>
                            <option value="" selected>None</option>
                            ${REVERB_FILES.map(
                                (file) =>
                                    `<option value="${file}">${reverbLabel(file)}</option>`
                            ).join('')}
                        </select>
                    </div>
                    <div class="control">
                        <label for="reverb-mix-slider">Reverb wet/dry</label>
                        <input
                            type="range"
                            name="reverb-mix-slider"
                            id="reverb-mix-slider"
                            value="${this.reverbMix}"
                            min="0"
                            max="1"
                            step="0.01"
                        />
                    </div>
                </div>
            </section>
        </div>
        `;

        const clickArea = shadow.getElementById(
            'click-area'
        ) as HTMLButtonElement;

        // Track the drawing's aspect ratio, so masses can be drawn as circles
        this.resizeObserver?.disconnect();
        /**
         * The box that positions from 0 to 1 span, in window coordinates: the
         * whole drawing, or the largest centered square for round models (as
         * `preserveAspectRatio="xMidYMid meet"` draws them)
         */
        const meshRect = () => {
            const rect = clickArea.getBoundingClientRect();
            if (!isRound(modelTypeSelect.value as ModelType)) {
                return rect;
            }
            const size = Math.min(rect.width, rect.height);
            return new DOMRect(
                rect.left + (rect.width - size) / 2,
                rect.top + (rect.height - size) / 2,
                size,
                size
            );
        };
        const preserveAspectRatio = (): string =>
            isRound(modelTypeSelect.value as ModelType)
                ? 'xMidYMid meet'
                : 'none';
        const updateAspectRatio = () => {
            const rect = meshRect();
            if (rect.height > 0) {
                this.widthToHeightRatio = rect.width / rect.height;
            }
        };
        this.resizeObserver = new ResizeObserver(updateAspectRatio);
        this.resizeObserver.observe(clickArea);

        const fullscreenToggle = shadow.getElementById(
            'fullscreen-toggle'
        ) as HTMLButtonElement;

        const setExpanded = (expanded: boolean) => {
            this.classList.toggle('expanded', expanded);
            fullscreenToggle.textContent = expanded
                ? 'Exit full screen'
                : 'Full screen';
        };

        fullscreenToggle.addEventListener('click', () => {
            setExpanded(!this.classList.contains('expanded'));
        });

        if (this.onKeyDown) {
            window.removeEventListener('keydown', this.onKeyDown);
        }
        this.onKeyDown = (event: KeyboardEvent) => {
            if (event.key === 'Escape') {
                setExpanded(false);
                stopAr();
            }
        };
        window.addEventListener('keydown', this.onKeyDown);

        const stage = shadow.getElementById('stage') as HTMLDivElement;
        const fingerOverlay = shadow.getElementById('finger-overlay') as Element;
        const modelTitle = shadow.getElementById('model-title') as HTMLElement;
        const seriesNumber = shadow.getElementById(
            'series-number'
        ) as HTMLSpanElement;
        const meshStats = shadow.getElementById('mesh-stats') as HTMLSpanElement;

        /** Draw the mesh whenever the worklet reports it */
        const listenForMesh = (node: AudioWorkletNode) => {
            node.port.onmessage = (event: MessageEvent<MeshInfo>) => {
                const { masses, springs, struck } = event.data;

                this.mostRecentlyStruck = struck;

                const ratio = this.widthToHeightRatio;

                // Colours come from the model's art field (see the styles)
                const elements = masses.map((m) => {
                    const x = m.position[1];
                    const y = m.position[0];
                    const struckClass =
                        struck && pointsEqual(struck, m.position)
                            ? ' class="struck"'
                            : '';
                    return `<circle${struckClass}
                            cx="${x}"
                            cy="${y}"
                            r="${MASS_RADIUS}"
                            transform="${compensateForAspectRatio(x, y, ratio)}"
                            ></circle>`;
                });

                const lines = springs.map(
                    (s) => `
                        <line 
                            x1="${s.m1[1]}" 
                            x2="${s.m2[1]}" 

                            y1="${s.m1[0]}"
                            y2="${s.m2[0]}" 
                            stroke-width="${SPRING_STROKE_PX}"
                            vector-effect="non-scaling-stroke"
                            ></line>
                        `
                );

                clickArea.innerHTML = `
                    <svg
                        viewBox="0 0 1 1"
                        width="100%"
                        height="100%"
                        style="background-color:transparent; pointer-events: none;"
                        preserveAspectRatio="${preserveAspectRatio()}"
                    >

                        ${lines.join('')}
                        ${elements.join('')}
                    </svg>
                `;

                meshStats.textContent = `${masses.length.toLocaleString(
                    'en-US'
                )} masses · ${springs.length.toLocaleString(
                    'en-US'
                )} springs · ${(this.audioContext?.sampleRate ?? 22050).toLocaleString(
                    'en-US'
                )} Hz`;
            };
        };

        /**
         * Set up audio right away, so the mesh is drawn and ready to play.
         * Browsers keep the AudioContext suspended until the user interacts
         * with the page; the first press resumes it.
         */
        const setUpAudio = async () => {
            const context = new AudioContext({
                sampleRate: 22050,
                latencyHint: 'interactive',
            });
            this.audioContext = context;

            try {
                await context.audioWorklet.addModule(
                    'build/components/physical.js'
                );
            } catch (err) {
                console.log(`Failed to add module due to ${err}`);
                alert(`Failed to load module due to ${err}`);
                return;
            }
            const physicalStringSim = new AudioWorkletNode(
                context,
                'physical-string-sim'
            );
            listenForMesh(physicalStringSim);
            this.node = physicalStringSim;
            // It may have been changed while the worklet loaded
            sendExcitation();

            const convolver = context.createConvolver();
            convolver.normalize = true;
            const dryGain = context.createGain();
            const wetGain = context.createGain();
            physicalStringSim.connect(dryGain);
            physicalStringSim.connect(convolver);
            convolver.connect(wetGain);
            dryGain.connect(context.destination);
            wetGain.connect(context.destination);
            this.convolver = convolver;
            this.dryGain = dryGain;
            this.wetGain = wetGain;
            applyReverbMix();
            reverbSelect.disabled = false;

            // The worklet starts with the default model; switch to the one
            // chosen (e.g. via the URL)
            const model = modelTypeSelect.value as ModelType;
            if (model !== DEFAULT_MODEL) {
                sendModel(model);
            }
            modelTypeSelect.disabled = false;
        };

        const tensionSlider = shadow.getElementById(
            'tension-slider'
        ) as HTMLInputElement;
        tensionSlider.addEventListener('input', (event: Event) => {
            const target = event.target as HTMLInputElement;
            const newValue = parseFloat(target.value);
            if (this.node?.port) {
                const message: AdjustParameterEvent = {
                    value: newValue,
                    name: 'tension',
                    type: 'adjust-parameter',
                };
                this.node.port.postMessage(message);
            }
        });

        const massSlider = shadow.getElementById(
            'mass-slider'
        ) as HTMLInputElement;
        massSlider.addEventListener('input', (event: Event) => {
            const target = event.target as HTMLInputElement;
            const newValue = parseFloat(target.value);
            if (this.node?.port) {
                const message: AdjustParameterEvent = {
                    value: newValue,
                    name: 'mass',
                    type: 'adjust-parameter',
                };
                this.node.port.postMessage(message);
            }
        });

        const dampingSlider = shadow.getElementById(
            'damping-slider'
        ) as HTMLInputElement;
        dampingSlider.addEventListener('input', (event: Event) => {
            const target = event.target as HTMLInputElement;
            const newValue = parseFloat(target.value);
            if (this.node?.port) {
                const message: AdjustParameterEvent = {
                    value: newValue,
                    name: 'damping',
                    type: 'adjust-parameter',
                };
                this.node.port.postMessage(message);
            }
        });

        const modelTypeSelect = shadow.getElementById(
            'model-type'
        ) as HTMLInputElement;

        const reverbSelect = shadow.getElementById(
            'reverb-select'
        ) as HTMLSelectElement;
        const reverbMixSlider = shadow.getElementById(
            'reverb-mix-slider'
        ) as HTMLInputElement;
        const reverbStatus = shadow.getElementById(
            'reverb-status'
        ) as HTMLSpanElement;
        reverbSelect.value = this.reverbFile;

        /**
         * Equal-power crossfade between dry and wet.  With no reverb (or
         * while its impulse response loads) the output is all dry.
         */
        const applyReverbMix = () => {
            const context = this.audioContext;
            if (!context || !this.dryGain || !this.wetGain) {
                return;
            }
            const wet =
                this.reverbFile !== NO_REVERB && this.convolver?.buffer
                    ? this.reverbMix
                    : 0;
            const now = context.currentTime;
            this.dryGain.gain.setTargetAtTime(
                Math.cos((wet * Math.PI) / 2),
                now,
                REVERB_MIX_SMOOTHING_SECONDS
            );
            this.wetGain.gain.setTargetAtTime(
                Math.sin((wet * Math.PI) / 2),
                now,
                REVERB_MIX_SMOOTHING_SECONDS
            );
        };

        const loadReverb = (file: string): Promise<AudioBuffer> => {
            let buffer = this.reverbBuffers.get(file);
            if (!buffer) {
                const context = this.audioContext!;
                buffer = fetch(REVERB_BASE_URL + encodeURIComponent(file))
                    .then((response) => {
                        if (!response.ok) {
                            throw new Error(`HTTP ${response.status}`);
                        }
                        return response.arrayBuffer();
                    })
                    // Resampled to the context's rate
                    .then((data) => context.decodeAudioData(data));
                this.reverbBuffers.set(file, buffer);
            }
            return buffer;
        };

        const chooseReverb = async (file: string) => {
            const generation = ++this.reverbGeneration;
            this.reverbFile = file;
            reverbStatus.textContent = '';

            if (file === NO_REVERB || !this.convolver) {
                applyReverbMix();
                return;
            }

            // Stay dry until the new impulse response is ready
            this.convolver.buffer = null;
            applyReverbMix();
            reverbStatus.textContent = '(loading…)';
            try {
                const buffer = await loadReverb(file);
                if (generation !== this.reverbGeneration) {
                    return;
                }
                this.convolver.buffer = buffer;
                reverbStatus.textContent = '';
                applyReverbMix();
            } catch (err) {
                console.error(`Failed to load reverb ${file}`, err);
                // Let a later choice retry
                this.reverbBuffers.delete(file);
                if (generation === this.reverbGeneration) {
                    reverbStatus.textContent = '(failed to load)';
                }
            }
        };

        reverbSelect.addEventListener('change', () => {
            chooseReverb(reverbSelect.value);
        });

        reverbMixSlider.addEventListener('input', () => {
            this.reverbMix = parseFloat(reverbMixSlider.value);
            applyReverbMix();
        });

        const excitationSelect = shadow.getElementById(
            'excitation'
        ) as HTMLSelectElement;
        excitationSelect.value = this.excitation;

        const sendExcitation = () => {
            const message: ChangeExcitationEvent = {
                type: 'excitation',
                value: this.excitation,
            };
            this.node?.port.postMessage(message);
        };
        excitationSelect.addEventListener('change', () => {
            this.excitation = excitationSelect.value as Excitation;
            sendExcitation();
        });

        const sendModel = (model: ModelType) => {
            if (this.node?.port) {
                const message: ChangeModelTypeEvent = {
                    type: 'model-type',
                    value: model,
                };
                // The worklet keeps the current slider values when the model
                // changes (each model sets its own pitch), so the sliders stay
                // where they are
                this.node.port.postMessage(message);
            }
        };

        /** Title the print, and colour its art field, for `model` */
        const showModel = (model: ModelType) => {
            modelTitle.textContent = MODEL_LABELS[model];
            seriesNumber.textContent = `${String(
                MODEL_TYPES.indexOf(model) + 1
            ).padStart(2, '0')} / ${String(MODEL_TYPES.length).padStart(
                2,
                '0'
            )}`;
            stage.dataset.model = model;
            updateAspectRatio();
            fingerOverlay.setAttribute(
                'preserveAspectRatio',
                preserveAspectRatio()
            );
        };

        modelTypeSelect.addEventListener('change', (event: Event) => {
            const target = event.target as HTMLSelectElement;
            const model = target.value as ModelType;
            showModel(model);
            sendModel(model);

            if (modelFromUrl() !== model) {
                window.history.pushState({ model }, '', urlForModel(model));
            }
        });

        // Show the model named in the URL; setUpAudio() sends it to the
        // worklet once that's ready
        modelTypeSelect.value = modelFromUrl();
        showModel(modelFromUrl());
        if (window.location.href !== urlForModel(modelFromUrl())) {
            // e.g. an unrecognized model; fall back to the default's URL
            window.history.replaceState(
                { model: modelFromUrl() },
                '',
                urlForModel(modelFromUrl())
            );
        }

        // Back/forward buttons
        if (this.onPopState) {
            window.removeEventListener('popstate', this.onPopState);
        }
        this.onPopState = () => {
            const model = modelFromUrl();
            modelTypeSelect.value = model;
            showModel(model);
            sendModel(model);
        };
        window.addEventListener('popstate', this.onPopState);

        const injectForce = (
            xPos: number,
            yPos: number,
            magnitude: number = 1,
            frce: Float32Array | null = null
        ) => {
            const currentModel = (modelTypeSelect as HTMLInputElement)
                .value as ModelType;

            let f: Float32Array =
                currentModel === 'plate' ||
                currentModel === 'random' ||
                currentModel === 'harp' ||
                currentModel === 'gong'
                    ? new Float32Array([
                          Math.random() * 0.5 * magnitude,
                          Math.random() * 0.5 * magnitude,
                      ])
                    : new Float32Array([
                          0.1 + Math.random() * 0.5 * magnitude,
                          0 * magnitude,
                      ]);
            if (frce) {
                f = frce;
            }

            const force: ForceInjectionEvent = {
                location:
                    currentModel === 'plate' ||
                    currentModel === 'random' ||
                    currentModel === 'harp' ||
                    currentModel === 'gong'
                        ? new Float32Array([xPos, yPos])
                        : new Float32Array([0, yPos]),
                force: f,
                type: 'force-injection',
            };

            if (this.node?.port) {
                this.node.port.postMessage(force);
            }
        };

        // The finger: press and drag on the drawing to touch the mesh.  Only
        // one pointer acts as the finger at a time.
        const fingerCircles = Array.from({ length: N_FINGERS }, (_, id) =>
            shadow.getElementById(`finger-${id}`)
        ) as Element[];

        /** [vertical, horizontal], as fractions of the drawing's height and width */
        const toPosition = (event: PointerEvent): [number, number] => {
            const rect = meshRect();
            return [
                (event.clientY - rect.top) / rect.height,
                (event.clientX - rect.left) / rect.width,
            ];
        };

        const sendFinger = (
            active: boolean,
            position: [number, number],
            id: number = MOUSE_FINGER_ID,
            glideSeconds?: number
        ) => {
            if (this.node?.port) {
                const message: FingerEvent = {
                    type: 'finger',
                    id,
                    active,
                    position,
                    radius: FINGER_RADIUS,
                    aspectRatio: this.widthToHeightRatio,
                    glideSeconds,
                };
                this.node.port.postMessage(message);
            }
        };

        const drawFinger = (
            position: [number, number] | null,
            id: number = MOUSE_FINGER_ID
        ) => {
            const fingerCircle = fingerCircles[id];
            if (position === null) {
                fingerCircle.setAttribute('visibility', 'hidden');
                return;
            }
            const [y, x] = position;
            fingerCircle.setAttribute('cx', x.toString());
            fingerCircle.setAttribute('cy', y.toString());
            fingerCircle.setAttribute(
                'transform',
                compensateForAspectRatio(x, y, this.widthToHeightRatio)
            );
            fingerCircle.setAttribute('visibility', 'visible');
        };

        clickArea.addEventListener('pointerdown', (event: PointerEvent) => {
            if (this.activePointerId !== null) {
                return;
            }
            if (event.pointerType === 'mouse' && event.button !== 0) {
                return;
            }
            event.preventDefault();

            // A press counts as the user interaction browsers require
            this.audioContext?.resume();

            this.activePointerId = event.pointerId;
            clickArea.setPointerCapture(event.pointerId);

            const position = toPosition(event);
            sendFinger(true, position);
            drawFinger(position);
        });

        clickArea.addEventListener('pointermove', (event: PointerEvent) => {
            if (event.pointerId !== this.activePointerId) {
                return;
            }
            const position = toPosition(event);
            sendFinger(true, position);
            drawFinger(position);
        });

        const release = (event: PointerEvent) => {
            if (event.pointerId !== this.activePointerId) {
                return;
            }
            this.activePointerId = null;
            sendFinger(false, toPosition(event));
            drawFinger(null);
        };
        clickArea.addEventListener('pointerup', release);
        clickArea.addEventListener('pointercancel', release);
        clickArea.addEventListener('lostpointercapture', release);

        // AR mode
        const arToggle = shadow.getElementById(
            'ar-toggle'
        ) as HTMLButtonElement;
        const arVideo = shadow.getElementById('ar-video') as HTMLVideoElement;
        const arStatus = shadow.getElementById('ar-status') as HTMLDivElement;

        /**
         * A landmark (as fractions of the camera image) to a position on the
         * drawing.  The image fills the drawing, cropped to cover it
         * (`object-fit: cover`), and mirrored.
         */
        const landmarkToPosition = (
            x: number,
            y: number
        ): [number, number] => {
            const rect = clickArea.getBoundingClientRect();
            const scale = Math.max(
                rect.width / arVideo.videoWidth,
                rect.height / arVideo.videoHeight
            );
            const shownWidth = arVideo.videoWidth * scale;
            const shownHeight = arVideo.videoHeight * scale;
            const left = (rect.width - shownWidth) / 2;
            const top = (rect.height - shownHeight) / 2;
            const mesh = meshRect();
            return [
                (rect.top + top + y * shownHeight - mesh.top) / mesh.height,
                (rect.left + left + (1 - x) * shownWidth - mesh.left) /
                    mesh.width,
            ];
        };

        const releaseFingertips = () => {
            FINGERTIP_LANDMARKS.forEach((_, tip) => {
                sendFinger(false, [0, 0], fingertipId(tip));
                drawFinger(null, fingertipId(tip));
            });
        };

        const stopAr = () => {
            const session = this.arSession;
            if (!session) {
                return;
            }
            session.running = false;
            if (session.animationFrame !== null) {
                cancelAnimationFrame(session.animationFrame);
            }
            session.stream?.getTracks().forEach((track) => track.stop());
            arVideo.srcObject = null;
            this.arSession = null;
            releaseFingertips();
            arStatus.textContent = '';
            this.classList.remove('ar');
            arToggle.textContent = 'AR';
        };
        this.stopAr = stopAr;

        const startAr = async () => {
            if (this.arSession) {
                return;
            }
            const session: ArSession = {
                stream: null,
                animationFrame: null,
                running: true,
            };
            this.arSession = session;
            setExpanded(false);
            this.classList.add('ar');
            arToggle.textContent = 'Exit AR';

            // The click counts as the user interaction browsers require
            this.audioContext?.resume();

            try {
                arStatus.textContent = 'Starting camera…';
                const stream = await navigator.mediaDevices.getUserMedia({
                    video: {
                        facingMode: 'user',
                        width: { ideal: 1280 },
                        height: { ideal: 720 },
                    },
                    audio: false,
                });
                session.stream = stream;
                if (!session.running) {
                    stream.getTracks().forEach((track) => track.stop());
                    return;
                }
                arVideo.srcObject = stream;
                await arVideo.play();

                arStatus.textContent = 'Loading hand tracking…';
                const landmarker = await getHandLandmarker();
                if (!session.running) {
                    return;
                }
                arStatus.textContent = 'Show your hand to the camera';

                let lastVideoTime = -1;
                let lastDetectionAt: number | null = null;
                let handVisible = false;

                const detect = () => {
                    if (!session.running) {
                        return;
                    }
                    session.animationFrame = requestAnimationFrame(detect);

                    if (
                        arVideo.readyState < 2 ||
                        arVideo.currentTime === lastVideoTime
                    ) {
                        return;
                    }
                    lastVideoTime = arVideo.currentTime;

                    const now = performance.now();
                    const result = landmarker.detectForVideo(arVideo, now);
                    const glideSeconds = Math.min(
                        MAX_FINGERTIP_GLIDE_SECONDS,
                        Math.max(
                            MIN_FINGERTIP_GLIDE_SECONDS,
                            lastDetectionAt === null
                                ? 0
                                : (now - lastDetectionAt) / 1000
                        )
                    );
                    lastDetectionAt = now;

                    const hand = result.landmarks?.[0];
                    if (!hand) {
                        if (handVisible) {
                            releaseFingertips();
                            handVisible = false;
                            arStatus.textContent =
                                'Show your hand to the camera';
                        }
                        return;
                    }
                    if (!handVisible) {
                        handVisible = true;
                        arStatus.textContent = '';
                    }

                    FINGERTIP_LANDMARKS.forEach((landmark, tip) => {
                        const id = fingertipId(tip);
                        const { x, y } = hand[landmark];
                        const position = landmarkToPosition(x, y);
                        const onDrawing =
                            position[0] >= 0 &&
                            position[0] <= 1 &&
                            position[1] >= 0 &&
                            position[1] <= 1;
                        if (onDrawing) {
                            sendFinger(true, position, id, glideSeconds);
                            drawFinger(position, id);
                        } else {
                            sendFinger(false, position, id);
                            drawFinger(null, id);
                        }
                    });
                };
                detect();
            } catch (err) {
                console.error('AR mode failed to start', err);
                if (session.running) {
                    arStatus.textContent = `Couldn't start AR: ${
                        err instanceof Error ? err.message : err
                    }`;
                }
            }
        };

        arToggle.addEventListener('click', () => {
            if (this.arSession) {
                stopAr();
            } else {
                startAr();
            }
        });

        const useAcc = () => {
            if (DeviceMotionEvent) {
                window.addEventListener(
                    'devicemotion',
                    (event) => {
                        if (!this.isUsingAccelerometer) {
                            return;
                        }

                        const threshold: number = 4;

                        const xAcc = Math.abs(event.acceleration.x);
                        const yAcc = Math.abs(event.acceleration.y);
                        const zAcc = Math.abs(event.acceleration.z);

                        const thresholdExceeded: boolean =
                            xAcc > threshold ||
                            yAcc > threshold ||
                            zAcc > threshold;

                        if (
                            thresholdExceeded &&
                            this.isUsingAccelerometer &&
                            this.mostRecentlyStruck
                        ) {
                            const magnitude = Math.max(xAcc, yAcc, zAcc) / 4;

                            injectForce(
                                this.mostRecentlyStruck[0],
                                this.mostRecentlyStruck[1],
                                magnitude
                            );
                        }
                    },
                    true
                );
            } else {
                console.log('Device motion not supported');
                alert('device motion not supported');
            }
        };

        const useAccelerometerCheckbox = shadow.getElementById(
            'use-accelerometer'
        ) as HTMLInputElement;
        useAccelerometerCheckbox.addEventListener('change', (event) => {
            // @ts-ignore
            this.isUsingAccelerometer = event.target.checked;
            console.log('USING', this.isUsingAccelerometer);
        });

        useAcc();

        if (this.node) {
            // Rendered again (e.g. moved in the page); keep the existing
            // audio, and draw into the new elements
            listenForMesh(this.node);
            modelTypeSelect.disabled = false;
            reverbSelect.disabled = false;
        } else if (!this.audioContext) {
            setUpAudio();
        }
    }

    public connectedCallback() {
        loadFonts();
        this.render();
    }

    public disconnectedCallback() {
        // Don't leave the camera running
        this.stopAr();
    }

    public static get observedAttributes(): (keyof PhysicalStringSimulation)[] {
        return [];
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
        this.render();
    }
}

window.customElements.define('physical-string-sim', PhysicalStringSimulation);
