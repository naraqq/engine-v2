/**
 * Sends a translated chapter's text lines (EN + MN; skipped SFX/noise left out)
 * to Montoon (/v2/worker/translations) so it
 * can be reviewed in admin → Translation Review and used as training data:
 * raw OCR, the source as the translation step corrected it, the Mongolian
 * draft, the block kind, the page and the series glossary.
 *
 * Reads storage/translation-work/<series>/<chapter>/<page>.json (PageResult v2)
 * and storage/translation-work/<series>/glossary.json, so it must run before
 * the chapter's local folders are removed.
 */
import path from 'node:path';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { c } from './cli.mjs';
import { log, mt, workerName } from './montoon-api.mjs';
import { DIRS } from './upload.mjs';

const KINDS = new Set(['speech', 'thought', 'narration', 'system', 'skip', 'unknown']);

const readJson = file => {
    try {
        return JSON.parse(readFileSync(file, 'utf8'));
    } catch {
        return null;
    }
};

/** The chapter's text blocks in reading order, as segments for the API. */
export function chapterSegments(series, chapter) {
    const dir = path.join(DIRS.work, series, chapter);
    if (!existsSync(dir)) return { segments: [], model: null };
    const files = readdirSync(dir)
        .filter(f => f.endsWith('.json'))
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));

    const segments = [];
    let model = null;
    files.forEach((file, i) => {
        const page = readJson(path.join(dir, file));
        if (page?.version !== 2 || !Array.isArray(page.regions)) return;
        model ??= page.translateModel || null;
        for (const r of page.regions) {
            const raw = (r.ocr || []).map(l => l.text).join('\n').trim();
            const clean = (r.lines || []).join('\n').trim();
            if (!raw && !clean) continue;
            // Only real lines: sound effects, credits and OCR noise ("skip") and anything
            // left untranslated aren't stored, so the table is just EN ↔ MN pairs.
            if (r.type === 'skip' || !r.translation?.some(t => t?.trim())) continue;
            segments.push({
                page: i + 1,
                ref: String(r.id || '').slice(0, 64) || null,
                kind: KINDS.has(r.type) ? r.type : 'unknown',
                source_raw: raw || clean,
                source_clean: clean || null,
                mt_draft: r.translation?.length ? r.translation.join('\n') : null,
                meta: {
                    ...(r.font ? { font: r.font } : {}),
                    ...(r.box ? { box: r.box } : {}),
                    ...(r.ocr?.length ? { ocr_conf: Math.round(Math.min(...r.ocr.map(l => l.confidence ?? 1)) * 100) / 100 } : {}),
                },
            });
        }
    });
    return { segments, model };
}

/**
 * Posts the chapter's segments. Returns { batchId, segments } or null when
 * there was nothing to send. Throws when Montoon refused or couldn't be reached.
 */
export async function sendTranslationData({ series, chapter, contentId, episodeId = null, episodeNumber = null, replaces = false, indent = '  ' }) {
    const { segments, model } = chapterSegments(series, chapter);
    if (!segments.length) return null;
    const glossary = readJson(path.join(DIRS.work, series, 'glossary.json'))?.terms
        ?.filter(t => t?.en?.trim() && t?.mn?.trim())
        .map(t => ({ en: t.en.slice(0, 255), mn: t.mn.slice(0, 255), ...(t.note ? { note: String(t.note).slice(0, 500) } : {}) }));

    const result = (await mt('POST', '/translations', {
        content_id: contentId,
        episode_id: episodeId,
        episode_number: episodeNumber,
        medium: 'manga',
        producer: 'engine-v2',
        worker: workerName(),
        mt_model: model,
        glossary: glossary?.length ? glossary : null,
        meta: { series, chapter, ...(replaces ? { replaces: true } : {}) },
        segments,
    }, { waitOffline: false })).data;

    log(`${indent}${c.gray(`↳ Saved ${result.segments} text blocks to Translation Review (batch #${result.batch_id}, ${result.to_review} to check)`)}`);
    return { batchId: result.batch_id, segments: result.segments };
}
