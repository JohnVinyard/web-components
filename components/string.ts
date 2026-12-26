interface AdjustParameterEvent {
    value: number;
    name: 'tension' | 'mass' | 'damping' | 'model-type';
    type: 'adjust-parameter';
}

type ModelType =
    | 'string'
    | 'plate'
    | 'random'
    | 'harp'
    | 'autoharp'
    | 'lapsteel'
    | 'gong';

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

/** Press an autoharp chord bar (an index into `AUTOHARP_CHORDS`), or none */
interface ChangeChordEvent {
    type: 'chord';
    value: number | null;
}

/**
 * Rest a lap steel's slide on its strings, at `position` (horizontally, as a
 * fraction of the drawing's width), or lift it (null)
 */
interface SlideEvent {
    type: 'slide';
    position: number | null;
}

/** Pluck one of a lap steel's strings (0 is the lowest) */
interface PluckStringEvent {
    type: 'pluck-string';
    string: number;
}

/** Felt damping: 1 mutes fastest, below is softer and above harder */
interface ChangeFeltStrengthEvent {
    type: 'felt-strength';
    value: number;
}

/**
 * The finger (the mouse while pressed).  Sent on press, on each move while
 * pressed, and with `active: false` on release.
 */
interface FingerEvent {
    type: 'finger';
    active: boolean;
    /** [vertical, horizontal], as fractions of the drawing's height and width */
    position: [number, number];
    /** As a fraction of the drawing's height */
    radius: number;
    /** The drawing's width / height */
    aspectRatio: number;
}

interface MassInfo {
    position: Float32Array;
}

interface SpringInfo {
    m1: Float32Array;
    m2: Float32Array;
}

interface FeltInfo {
    /** Where the felt pad is: on its bar, at its string's current height */
    position: Float32Array;
    /** Index of its chord bar */
    bar: number;
    pressed: boolean;
}

/** A lap steel's slide and neck, for drawing */
interface SlideInfo {
    /** Where the slide is, horizontally, or null if it's lifted */
    position: number | null;
    /** Where the strings' nut and bridge are, horizontally */
    nut: number;
    bridge: number;
    /** The highest and lowest strings' heights */
    top: number;
    bottom: number;
}

interface MeshInfo {
    masses: MassInfo[];
    springs: SpringInfo[];
    struck: Float32Array | null;
    /** Felts under an autoharp's chord bars (empty for other models) */
    felts: FeltInfo[];
    /** The pressed chord bar, if any */
    chord: number | null;
    /** A lap steel's slide (null for other models) */
    slide: SlideInfo | null;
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
    'autoharp',
    'lapsteel',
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
    autoharp: 'Autoharp',
    lapsteel: 'Lap Steel',
    gong: 'Gong',
};

/**
 * The autoharp's chord bars, in the order the worklet's `AUTOHARP_CHORDS`
 * defines them (left to right in the drawing).  Holding the nth of
 * `CHORD_KEYS` presses the nth.
 */
const AUTOHARP_CHORDS: readonly string[] = [
    'C',
    'F',
    'G',
    'G7',
    'Am',
    'Dm',
    'Em',
    'D7',
];

/** The keys that press each chord bar: the top letter row, from the left */
const CHORD_KEYS: readonly string[] = ['Q', 'W', 'E', 'R', 'T', 'Y', 'U', 'I'];

/**
 * The lap steel's strings, lowest first, in C6 tuning (C3 E3 G3 A3 C4 E4; the
 * worklet's `buildLapSteel` tunes them), and the keys that pluck them
 */
const LAP_STEEL_STRINGS: readonly string[] = ['C', 'E', 'G', 'A', 'C', 'E'];
const STRING_KEYS: readonly string[] = CHORD_KEYS.slice(
    0,
    LAP_STEEL_STRINGS.length
);

/** Frets drawn on the lap steel's neck, and those with a dot inlay */
const N_FRETS = 24;
const INLAY_FRETS: readonly number[] = [3, 5, 7, 9, 12, 15, 17, 19, 21, 24];

/** Width of the drawn slide, in the drawing's horizontal units */
const SLIDE_WIDTH = 0.012;

/** Width of a drawn chord bar, in the drawing's horizontal units */
const CHORD_BAR_WIDTH = 0.01;

/** Height of a drawn felt, as a fraction of the drawing's height */
const FELT_HEIGHT = 0.014;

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

const SVG_NAMESPACE = 'http://www.w3.org/2000/svg';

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

/**
 * Which of `keys` was pressed (the chord bar or string it plays), if any.
 * Keys are matched by position rather than by letter, so they're in a row on
 * any keyboard layout (though the letters shown on the buttons are
 * QWERTY's).
 */
const keyIndex = (
    event: KeyboardEvent,
    keys: readonly string[]
): number | null => {
    if (event.ctrlKey || event.metaKey || event.altKey) {
        return null;
    }
    const index = keys.findIndex((key) => event.code === `Key${key}`);
    return index === -1 ? null : index;
};

/** Whether a key press is typing into a field, rather than playing */
const isTyping = (event: KeyboardEvent): boolean => {
    const target = event.composedPath()[0];
    if (target instanceof HTMLElement && target.isContentEditable) {
        return true;
    }
    if (target instanceof HTMLSelectElement) {
        return true;
    }
    if (target instanceof HTMLTextAreaElement) {
        return true;
    }
    return (
        target instanceof HTMLInputElement &&
        !['range', 'checkbox', 'radio', 'button'].includes(target.type)
    );
};

export class PhysicalStringSimulation extends HTMLElement {
    private audioContext: AudioContext | null = null;
    private widthToHeightRatio: number = 1;
    private resizeObserver: ResizeObserver | null = null;
    private onKeyDown: ((event: KeyboardEvent) => void) | null = null;
    private onPopState: (() => void) | null = null;
    private node: AudioWorkletNode | null = null;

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

    private excitation: Excitation = 'pluck';

    /**
     * Autoharp chord bars.  A mouse click latches a bar down (until clicked
     * again); a held chord key, or a held touch, presses one only while
     * held.  The most recent hold wins, then the latched bar.
     */
    private latchedChord: number | null = null;
    /** Bars held down, by key or pointer, in the order they were pressed */
    private readonly heldChords = new Map<string, number>();
    private feltStrength: number = 1;
    private onKeyUp: ((event: KeyboardEvent) => void) | null = null;
    private onBlur: (() => void) | null = null;

    /** The pointer acting as the finger, while one is pressed */
    private activePointerId: number | null = null;

    constructor() {
        super();
    }

    private render() {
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

            #stage[data-model='autoharp'] {
                --field: var(--blush);
                --mark: var(--indigo);
                --hit: var(--verm);
            }

            #stage[data-model='lapsteel'] {
                --field: var(--pine);
                --mark: var(--saffron);
                --hit: var(--verm);
            }

            #stage[data-model='gong'] {
                --field: var(--saffron);
                --mark: var(--plum);
                --hit: var(--verm);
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
                justify-content: flex-end;
                font-size: 13px;
                font-weight: 600;
                line-height: 1.4;
                letter-spacing: 0.04em;
                text-transform: uppercase;
                margin-bottom: 8px;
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

            #click-area rect.bar {
                fill: var(--k);
                opacity: 0.16;
            }

            #click-area rect.bar.pressed {
                opacity: 0.5;
            }

            #click-area rect.felt {
                fill: var(--hit);
            }

            /* The lap steel's frets, inlays and slide */
            #click-area line.fret {
                stroke: var(--k);
                opacity: 0.22;
            }

            #click-area circle.inlay {
                fill: var(--k);
                opacity: 0.22;
            }

            #click-area rect.slide {
                fill: var(--paper);
                stroke: var(--k);
                opacity: 0.85;
            }

            #stage[data-model='lapsteel'] #click-area {
                cursor: ew-resize;
            }

            /* The drawing, with the finger drawn over it */
            #field {
                position: relative;
            }

            /* The autoharp's chord buttons, under the drawing */
            #chords {
                display: none;
                flex-wrap: wrap;
                gap: 8px;
                padding-top: 12px;
                background: var(--paper);
            }

            #stage[data-model='autoharp'] #chords,
            #stage[data-model='lapsteel'] #strings {
                display: flex;
            }

            /* The lap steel's string buttons, like the chord buttons */
            #strings {
                display: none;
                flex-wrap: wrap;
                gap: 8px;
                padding-top: 12px;
                background: var(--paper);
            }

            #chords .btn,
            #strings .btn {
                /* Chord names are case-sensitive (Am, not AM) */
                text-transform: none;
                min-width: 56px;
                padding: 0 12px;
                display: inline-flex;
                align-items: baseline;
                justify-content: center;
                gap: 6px;
                /* Held with one finger while another strums */
                touch-action: none;
                user-select: none;
                -webkit-user-select: none;
                -webkit-touch-callout: none;
            }

            #chords .btn .key,
            #strings .btn .key {
                font-size: 11px;
                font-weight: 600;
                opacity: 0.55;
            }

            #chords .btn[aria-pressed='true'] {
                background: var(--k);
                color: var(--paper);
            }

            [hidden] {
                display: none !important;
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

            /* Expanded: the drawing fills the window and the controls hide */
            :host(.expanded) #stage {
                position: fixed;
                inset: 0;
                z-index: 1000;
                display: flex;
                flex-direction: column;
                background: var(--paper);
            }

            :host(.expanded) #field {
                flex: 1;
                min-height: 0;
            }

            :host(.expanded) #click-area {
                height: 100%;
            }

            :host(.expanded) #chords,
            :host(.expanded) #strings {
                padding: 12px;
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

            @media (prefers-reduced-motion: reduce) {
                * {
                    transition: none !important;
                }
            }
        </style>
        <figure class="print">
            <div class="hd">
                <span id="series-number"></span>
            </div>
            <h2 id="model-title"></h2>
            <div id="stage">
                <div id="field">
                    <div id="click-area"></div>
                    <svg
                        id="finger-overlay"
                        viewBox="0 0 1 1"
                        preserveAspectRatio="none"
                    >
                        <circle
                            id="finger"
                            r="${FINGER_RADIUS}"
                            stroke-width="1"
                            vector-effect="non-scaling-stroke"
                            visibility="hidden"
                        ></circle>
                    </svg>
                </div>
                <div id="chords" role="group" aria-label="Chord bars">
                    ${AUTOHARP_CHORDS.map(
                        (chord, bar) => `<button
                            class="btn"
                            type="button"
                            data-bar="${bar}"
                            aria-pressed="false"
                            aria-keyshortcuts="${CHORD_KEYS[bar]}"
                        >${chord}<span class="key" aria-hidden="true">${
                            CHORD_KEYS[bar]
                        }</span></button>`
                    ).join('')}
                </div>
                <div id="strings" role="group" aria-label="Strings">
                    ${LAP_STEEL_STRINGS.map(
                        (note, string) => `<button
                            class="btn"
                            type="button"
                            data-string="${string}"
                            aria-label="Pluck string ${string + 1} (${note})"
                            aria-keyshortcuts="${STRING_KEYS[string]}"
                        >${note}<span class="key" aria-hidden="true">${
                            STRING_KEYS[string]
                        }</span></button>`
                    ).join('')}
                </div>
                <div id="stage-buttons">
                    <button id="fullscreen-toggle" class="btn" type="button">
                        Full screen
                    </button>
                </div>
            </div>
            <div class="ft">
                <span id="mesh-stats"></span>
                <svg viewBox="0 0 30 30" aria-hidden="true">
                    <!-- One period of a sine wave -->
                    <path
                        d="M2 15 C6.3 1.2 10.7 1.2 15 15 S23.7 28.8 28 15"
                        fill="none"
                        stroke="currentColor"
                        stroke-width="1.5"
                        stroke-linecap="round"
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
                    <div class="control" id="excitation-control">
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
                    <div class="control" id="felt-control" hidden>
                        <label for="felt-slider">Felt hardness</label>
                        <input
                            type="range"
                            name="felt-slider"
                            id="felt-slider"
                            value="${this.feltStrength}"
                            min="0.1"
                            max="5"
                            step="0.05"
                        />
                    </div>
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
                return;
            }
            if (
                modelTypeSelect.value === 'lapsteel' &&
                !isTyping(event)
            ) {
                const string = keyIndex(event, STRING_KEYS);
                if (string !== null) {
                    event.preventDefault();
                    if (!event.repeat) {
                        // A key press counts as the user interaction
                        // browsers require
                        this.audioContext?.resume();
                        pluckString(string);
                    }
                }
                return;
            }
            const bar = keyIndex(event, CHORD_KEYS);
            if (
                bar === null ||
                event.repeat ||
                modelTypeSelect.value !== 'autoharp' ||
                isTyping(event)
            ) {
                return;
            }
            event.preventDefault();
            // A key press counts as the user interaction browsers require
            this.audioContext?.resume();
            holdChord(`key:${event.code}`, bar);
        };
        window.addEventListener('keydown', this.onKeyDown);

        if (this.onKeyUp) {
            window.removeEventListener('keyup', this.onKeyUp);
        }
        this.onKeyUp = (event: KeyboardEvent) => {
            releaseChord(`key:${event.code}`);
        };
        window.addEventListener('keyup', this.onKeyUp);

        // Keys released while the window is in the background never report
        // it, so let go of them all
        if (this.onBlur) {
            window.removeEventListener('blur', this.onBlur);
        }
        this.onBlur = () => {
            for (const holder of Array.from(this.heldChords.keys())) {
                if (holder.startsWith('key:')) {
                    this.heldChords.delete(holder);
                }
            }
            sendChord();
        };
        window.addEventListener('blur', this.onBlur);

        const stage = shadow.getElementById('stage') as HTMLDivElement;
        const fingerOverlay = shadow.getElementById('finger-overlay') as Element;
        const modelTitle = shadow.getElementById('model-title') as HTMLElement;
        const seriesNumber = shadow.getElementById(
            'series-number'
        ) as HTMLSpanElement;
        const meshStats = shadow.getElementById('mesh-stats') as HTMLSpanElement;

        /**
         * A lap steel's neck: its frets (where a real lap steel's frets would
         * be, as a guide to where notes are; the slide needn't be on one),
         * dot inlays, and the slide, if it's on the strings
         */
        const drawNeck = ({ slide }: MeshInfo): string => {
            if (!slide) {
                return '';
            }
            const { nut, bridge, top, bottom } = slide;
            const overhang = 0.06;
            const frets: string[] = [];
            for (let fret = 1; fret <= N_FRETS; fret++) {
                const x = nut + (bridge - nut) * (1 - 2 ** (-fret / 12));
                frets.push(`<line class="fret"
                    x1="${x}" x2="${x}"
                    y1="${top - overhang}" y2="${bottom + overhang}"
                    stroke-width="1"
                    vector-effect="non-scaling-stroke"
                ></line>`);
                if (INLAY_FRETS.includes(fret)) {
                    const previous =
                        nut + (bridge - nut) * (1 - 2 ** (-(fret - 1) / 12));
                    const cx = (x + previous) / 2;
                    // Two dots at the octave, as on most necks
                    const heights =
                        fret % 12 === 0
                            ? [bottom + overhang / 2, top - overhang / 2]
                            : [bottom + overhang / 2];
                    for (const cy of heights) {
                        frets.push(`<circle class="inlay"
                            cx="${cx}" cy="${cy}" r="${MASS_RADIUS * 1.5}"
                            transform="${compensateForAspectRatio(
                                cx,
                                cy,
                                this.widthToHeightRatio
                            )}"
                        ></circle>`);
                    }
                }
            }
            if (slide.position !== null) {
                frets.push(`<rect class="slide"
                    x="${slide.position - SLIDE_WIDTH / 2}"
                    y="${top - overhang}"
                    width="${SLIDE_WIDTH}"
                    height="${bottom - top + 2 * overhang}"
                    stroke-width="1"
                    vector-effect="non-scaling-stroke"
                ></rect>`);
            }
            return frets.join('');
        };

        /**
         * An autoharp's chord bars, across all the strings where their felts
         * are, and the pressed bar's felts, riding on their strings
         */
        const drawChordBars = ({ felts, chord }: MeshInfo): string => {
            if (!felts || felts.length === 0) {
                return '';
            }
            // Each pad sits on its bar; bars reach across every string
            let top = Infinity;
            let bottom = -Infinity;
            const barX: (number | undefined)[] = [];
            for (const { position, bar } of felts) {
                top = Math.min(top, position[0]);
                bottom = Math.max(bottom, position[0]);
                barX[bar] = position[1];
            }
            const overhang = FELT_HEIGHT;

            const bars = barX.map((barCenter, bar) => {
                if (barCenter === undefined) {
                    return '';
                }
                const x = barCenter - CHORD_BAR_WIDTH / 2;
                const pressed = bar === chord ? ' pressed' : '';
                return `<rect class="bar${pressed}"
                    x="${x}"
                    y="${top - overhang}"
                    width="${CHORD_BAR_WIDTH}"
                    height="${bottom - top + 2 * overhang}"
                ></rect>`;
            });

            const pressedFelts = felts
                .filter(({ pressed }) => pressed)
                .map(
                    ({ position }) => `<rect class="felt"
                        x="${position[1] - CHORD_BAR_WIDTH / 2}"
                        y="${position[0] - FELT_HEIGHT / 2}"
                        width="${CHORD_BAR_WIDTH}"
                        height="${FELT_HEIGHT}"
                    ></rect>`
                );

            return bars.join('') + pressedFelts.join('');
        };

        /**
         * The drawing, kept between frames: built once per mesh, then only
         * moved.  (Rebuilding it from markup on every update was slow enough,
         * for the larger meshes, that updates queued up faster than they
         * were drawn.)
         */
        let drawing: {
            svg: SVGSVGElement;
            lines: SVGLineElement[];
            circles: SVGCircleElement[];
            chordBars: SVGGElement;
        } | null = null;
        let chordBarsMarkup = '';

        const svgElement = <K extends keyof SVGElementTagNameMap>(
            name: K,
            attributes: Record<string, string> = {}
        ): SVGElementTagNameMap[K] => {
            const element = document.createElementNS(SVG_NAMESPACE, name);
            for (const [key, value] of Object.entries(attributes)) {
                element.setAttribute(key, value);
            }
            return element;
        };

        const buildDrawing = (nMasses: number, nSprings: number) => {
            const svg = svgElement('svg', {
                viewBox: '0 0 1 1',
                width: '100%',
                height: '100%',
                style: 'background-color:transparent; pointer-events: none;',
            });
            const lines = Array.from({ length: nSprings }, () =>
                svgElement('line', {
                    'stroke-width': `${SPRING_STROKE_PX}`,
                    'vector-effect': 'non-scaling-stroke',
                })
            );
            const circles = Array.from({ length: nMasses }, () =>
                svgElement('circle', { r: `${MASS_RADIUS}` })
            );
            const chordBars = svgElement('g');
            svg.append(...lines, ...circles, chordBars);
            clickArea.replaceChildren(svg);
            chordBarsMarkup = '';
            drawing = { svg, lines, circles, chordBars };
        };

        const drawMesh = (mesh: MeshInfo) => {
            const { masses, springs, struck } = mesh;

            if (
                drawing === null ||
                drawing.circles.length !== masses.length ||
                drawing.lines.length !== springs.length
            ) {
                buildDrawing(masses.length, springs.length);
            }
            const { svg, lines, circles, chordBars } = drawing;

            svg.setAttribute('preserveAspectRatio', preserveAspectRatio());

            const ratio = this.widthToHeightRatio;

            // Colours come from the model's art field (see the styles)
            springs.forEach((s, i) => {
                const line = lines[i];
                line.setAttribute('x1', `${s.m1[1]}`);
                line.setAttribute('x2', `${s.m2[1]}`);
                line.setAttribute('y1', `${s.m1[0]}`);
                line.setAttribute('y2', `${s.m2[0]}`);
            });

            masses.forEach((m, i) => {
                const circle = circles[i];
                const x = m.position[1];
                const y = m.position[0];
                circle.setAttribute('cx', `${x}`);
                circle.setAttribute('cy', `${y}`);
                circle.setAttribute(
                    'transform',
                    compensateForAspectRatio(x, y, ratio)
                );
                circle.classList.toggle(
                    'struck',
                    !!struck && pointsEqual(struck, m.position)
                );
            });

            // A few dozen elements, so simply redrawn when they change
            const markup = drawChordBars(mesh) + drawNeck(mesh);
            if (markup !== chordBarsMarkup) {
                chordBars.innerHTML = markup;
                chordBarsMarkup = markup;
            }

            meshStats.textContent = `${masses.length.toLocaleString(
                'en-US'
            )} masses · ${springs.length.toLocaleString(
                'en-US'
            )} springs · ${(this.audioContext?.sampleRate ?? 22050).toLocaleString(
                'en-US'
            )} Hz`;
        };

        /**
         * Draw the mesh whenever the worklet reports it: at most once per
         * display frame, and only its latest state.  Drawing each report as
         * it arrived let reports pile up whenever drawing fell behind, so the
         * display (and the pointer events queued behind the reports) lagged
         * further and further behind.
         */
        const listenForMesh = (node: AudioWorkletNode) => {
            let latest: MeshInfo | null = null;
            let frameRequested = false;

            const drawLatest = () => {
                frameRequested = false;
                if (latest !== null) {
                    const mesh = latest;
                    latest = null;
                    drawMesh(mesh);
                }
            };

            node.port.onmessage = (event: MessageEvent<MeshInfo>) => {
                latest = event.data;
                if (!frameRequested) {
                    frameRequested = true;
                    requestAnimationFrame(drawLatest);
                }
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
            // These may have been changed while the worklet loaded
            sendExcitation();
            sendChord();
            sendFeltStrength();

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
        const excitationControl = shadow.getElementById(
            'excitation-control'
        ) as HTMLDivElement;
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

        // Autoharp chord bars and felts
        const chordButtons = Array.from(
            shadow.querySelectorAll<HTMLButtonElement>('#chords .btn')
        );
        const feltControl = shadow.getElementById(
            'felt-control'
        ) as HTMLDivElement;
        const feltSlider = shadow.getElementById(
            'felt-slider'
        ) as HTMLInputElement;

        /** The most recently held bar, or else the latched one */
        const currentChord = (): number | null => {
            let held: number | null = null;
            for (const bar of Array.from(this.heldChords.values())) {
                held = bar;
            }
            return held ?? this.latchedChord;
        };

        const sendChord = () => {
            const chord = currentChord();
            chordButtons.forEach((button, bar) => {
                button.setAttribute('aria-pressed', String(bar === chord));
            });
            const message: ChangeChordEvent = { type: 'chord', value: chord };
            this.node?.port.postMessage(message);
        };

        /** Press `bar` while `holder` (a key or pointer) is held down */
        const holdChord = (holder: string, bar: number) => {
            // Re-inserted, so it's the most recent
            this.heldChords.delete(holder);
            this.heldChords.set(holder, bar);
            sendChord();
        };

        const releaseChord = (holder: string) => {
            if (this.heldChords.delete(holder)) {
                sendChord();
            }
        };

        const toggleLatchedChord = (bar: number) => {
            this.latchedChord = this.latchedChord === bar ? null : bar;
            sendChord();
        };

        chordButtons.forEach((button, bar) => {
            button.addEventListener('pointerdown', (event: PointerEvent) => {
                // A press counts as the user interaction browsers require
                this.audioContext?.resume();
                if (event.pointerType === 'mouse') {
                    if (event.button === 0) {
                        toggleLatchedChord(bar);
                    }
                    return;
                }
                // Touch or pen: held only while pressed, so another finger
                // can strum.  Prevent the long press from selecting or
                // opening a menu.
                event.preventDefault();
                button.setPointerCapture(event.pointerId);
                holdChord(`pointer:${event.pointerId}`, bar);
            });
            const release = (event: PointerEvent) => {
                releaseChord(`pointer:${event.pointerId}`);
            };
            button.addEventListener('pointerup', release);
            button.addEventListener('pointercancel', release);
            button.addEventListener('lostpointercapture', release);
            // Enter or Space on a focused button (pointer presses are
            // handled above, and report a click count of 1 or more)
            button.addEventListener('click', (event: MouseEvent) => {
                if (event.detail === 0) {
                    toggleLatchedChord(bar);
                }
            });
        });

        // Show the chord as it stands (e.g. after rendering again)
        sendChord();

        // Lap steel strings, plucked by key or by their buttons
        const pluckString = (string: number) => {
            const message: PluckStringEvent = { type: 'pluck-string', string };
            this.node?.port.postMessage(message);
        };
        shadow
            .querySelectorAll<HTMLButtonElement>('#strings .btn')
            .forEach((button, string) => {
                button.addEventListener('pointerdown', (event: PointerEvent) => {
                    if (event.pointerType === 'mouse' && event.button !== 0) {
                        return;
                    }
                    // Plucked on press, for timing; prevent a long press from
                    // selecting or opening a menu
                    event.preventDefault();
                    this.audioContext?.resume();
                    pluckString(string);
                });
                // Enter or Space on a focused button
                button.addEventListener('click', (event: MouseEvent) => {
                    if (event.detail === 0) {
                        pluckString(string);
                    }
                });
            });

        const sendFeltStrength = () => {
            const message: ChangeFeltStrengthEvent = {
                type: 'felt-strength',
                value: this.feltStrength,
            };
            this.node?.port.postMessage(message);
        };
        feltSlider.addEventListener('input', () => {
            this.feltStrength = parseFloat(feltSlider.value);
            sendFeltStrength();
        });

        const sendModel = (model: ModelType) => {
            // A new lap steel starts with its slide lifted
            sendSlide(null);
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
            feltControl.hidden = model !== 'autoharp';
            // The lap steel is plucked by key, so the finger isn't used
            excitationControl.hidden = model === 'lapsteel';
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

        // The finger: press and drag on the drawing to touch the mesh.  Only
        // one pointer acts as the finger at a time.
        const fingerCircle = shadow.getElementById('finger') as Element;

        /** [vertical, horizontal], as fractions of the drawing's height and width */
        const toPosition = (event: PointerEvent): [number, number] => {
            const rect = meshRect();
            return [
                (event.clientY - rect.top) / rect.height,
                (event.clientX - rect.left) / rect.width,
            ];
        };

        const sendFinger = (active: boolean, position: [number, number]) => {
            if (this.node?.port) {
                const message: FingerEvent = {
                    type: 'finger',
                    active,
                    position,
                    radius: FINGER_RADIUS,
                    aspectRatio: this.widthToHeightRatio,
                };
                this.node.port.postMessage(message);
            }
        };

        const drawFinger = (position: [number, number] | null) => {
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

        /**
         * The lap steel's slide follows the pointer: the mouse while it's over
         * the drawing, or a finger while it touches it.  Only its horizontal
         * position matters.
         */
        const isLapSteel = () => modelTypeSelect.value === 'lapsteel';
        const sendSlide = (position: number | null) => {
            const message: SlideEvent = { type: 'slide', position };
            this.node?.port.postMessage(message);
        };
        clickArea.addEventListener('pointerleave', (event: PointerEvent) => {
            if (isLapSteel() && event.pointerType === 'mouse') {
                sendSlide(null);
            }
        });

        clickArea.addEventListener('pointerdown', (event: PointerEvent) => {
            if (isLapSteel()) {
                if (event.pointerType !== 'mouse') {
                    event.preventDefault();
                    this.audioContext?.resume();
                    this.activePointerId = event.pointerId;
                    clickArea.setPointerCapture(event.pointerId);
                }
                sendSlide(toPosition(event)[1]);
                return;
            }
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
            if (
                isLapSteel() &&
                (event.pointerType === 'mouse' ||
                    event.pointerId === this.activePointerId)
            ) {
                sendSlide(toPosition(event)[1]);
                return;
            }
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
            if (isLapSteel()) {
                sendSlide(null);
                return;
            }
            sendFinger(false, toPosition(event));
            drawFinger(null);
        };
        clickArea.addEventListener('pointerup', release);
        clickArea.addEventListener('pointercancel', release);
        clickArea.addEventListener('lostpointercapture', release);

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
