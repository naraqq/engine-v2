import path from 'path';
import { GlobalFonts } from '@napi-rs/canvas';
import { config } from '../config/settings.js';
import { logger } from '../config/logger.js';
import type { RegionType } from './types.js';

/**
 * Lettering fonts, each with a 3-letter code. The translation model picks a code for every line
 * (cheap: 3 letters per line), the renderer draws the line in that font. All have Mongolian Ө/Ү.
 * Preview: assets/fonts/preview.html
 */
export const FONT_CODES = ['BBS', 'RBK', 'SHS', 'OSW', 'FSC', 'CAV', 'PNG', 'WET', 'BUB'] as const;
export type FontCode = (typeof FONT_CODES)[number];

interface FontDef {
    name: string;
    /** What the font is for; this text goes to the model as is. */
    use: string;
    regular: string;
    /** Used when the original lettering is bold. */
    bold?: string;
    /** Follow ALL-CAPS English lettering with capitals. Handwriting and soft fonts read better in normal case. */
    caps: boolean;
}

const dir = config.translator.fontsDir;
const file = (name: string) => path.join(dir, name);

export const FONTS: Record<FontCode, FontDef> = {
    BBS: { name: 'Bubble Sans', use: 'normal spoken dialogue (the default for speech)', regular: config.translator.font, caps: true },
    RBK: { name: 'Rubik Black Italic', use: 'shouting, yelling, screaming, battle cries, furious or very loud lines', regular: file('Rubik-BlackItalic.ttf'), caps: true },
    SHS: { name: 'Shantell Sans', use: 'inner thoughts, whispers, mumbling, shy, sleepy or quiet lines', regular: file('ShantellSans-Regular.ttf'), bold: file('ShantellSans-Bold.ttf'), caps: false },
    OSW: { name: 'Oswald', use: 'narration and caption boxes (narrator, time/place captions)', regular: file('Oswald-Regular.ttf'), bold: file('Oswald-Bold.ttf'), caps: true },
    FSC: { name: 'Fira Sans Condensed', use: 'game system windows, status screens, notifications, UI and screen text, character cards', regular: file('FiraSansCondensed-Regular.ttf'), bold: file('FiraSansCondensed-Bold.ttf'), caps: true },
    CAV: { name: 'Caveat', use: 'handwriting: letters, notes, diaries, text messages and chats, hand-written signs', regular: file('Caveat-Bold.ttf'), caps: false },
    PNG: { name: 'Pangolin', use: 'cheerful, cute or childish speech: little kids, mascots, playful teasing', regular: file('Pangolin-Regular.ttf'), caps: false },
    WET: { name: 'Rubik Wet Paint', use: 'horror: creepy, monstrous, cursed or blood-chilling lines', regular: file('RubikWetPaint-Regular.ttf'), caps: true },
    BUB: { name: 'Rubik Bubbles', use: 'comedy: gag outbursts, over-the-top silly or cute exclamations', regular: file('RubikBubbles-Regular.ttf'), caps: true },
};

/** Font for a block the model gave no (valid) code, e.g. pages translated before fonts existed. */
export function defaultFont(kind: RegionType): FontCode {
    switch (kind) {
        case 'thought':
            return 'SHS';
        case 'narration':
            return 'OSW';
        case 'system':
            return 'FSC';
        default:
            return 'BBS';
    }
}

export const isFontCode = (v: unknown): v is FontCode => typeof v === 'string' && (FONT_CODES as readonly string[]).includes(v);

/** The font list as it goes into the translation prompt. */
export const fontPromptList = () => FONT_CODES.map(c => `${c} = ${FONTS[c].use}`).join('\n');

const registered = new Map<string, string | null>();

function register(fontFile: string, family: string): string | null {
    if (!registered.has(family)) {
        const ok = GlobalFonts.registerFromPath(fontFile, family);
        if (!ok) {
            logger.warn(`Could not load font ${fontFile}; using Bubble Sans instead`);
        }
        registered.set(family, ok ? family : null);
    }
    return registered.get(family)!;
}

/** Loads Bubble Sans, the fallback for every other font. Throws if it is missing. */
export function ensureFonts(): void {
    if (!register(FONTS.BBS.regular, 'MN_BBS')) {
        throw new Error(`Could not load font ${FONTS.BBS.regular} (set TRANSLATOR_FONT to a .ttf with Mongolian Cyrillic)`);
    }
}

/** Canvas font family for a code (bold variant when the original lettering is bold and the font has one). */
export function fontFamily(code: FontCode, bold: boolean): string {
    const def = FONTS[code];
    const useBold = bold && !!def.bold;
    return register(useBold ? def.bold! : def.regular, `MN_${code}${useBold ? '_B' : ''}`) ?? 'MN_BBS';
}
