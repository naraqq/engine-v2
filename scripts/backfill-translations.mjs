/**
 * One-off: send chapters already translated on this PC (left in
 * storage/translation-work) to Montoon's Translation Review, so their
 * OCR + Gemini drafts become reviewable training data.
 *
 *   node scripts/backfill-translations.mjs --dry-run   # show what would be sent
 *   node scripts/backfill-translations.mjs             # send
 *
 * Each chapter is matched to its worker job (same series folder + chapter
 * number) for the Montoon title and, when it was uploaded, the episode.
 * Chapters whose job is still queued/running are skipped: the worker sends
 * those itself after uploading. Nothing is deleted; a sent chapter gets a
 * marker file (.review-batch) so a re-run never sends it twice.
 */
import path from 'node:path';
import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { c, say } from './lib/cli.mjs';
import { mt } from './lib/montoon-api.mjs';
import { DIRS } from './lib/upload.mjs';
import { chapterSegments, sendTranslationData } from './lib/translation-data.mjs';
import { seriesFolder } from './lib/worker.mjs';

const DRY = process.argv.includes('--dry-run');
const MARKER = '.review-batch';
const chapterNo = name => Number(String(name).match(/(\d+(?:\.\d+)?)\s*$/)?.[1]);

/** Worker jobs whose title maps to this series folder, keyed by chapter number. */
async function jobsFor(series) {
    // The folder name swaps some characters for look-alikes; search by its plain words.
    const words = series.replace(/[^\p{L}\p{N}' ]+/gu, ' ').trim().split(/\s+/);
    const q = words.sort((a, b) => b.length - a.length)[0] || series;
    const byChapter = new Map();
    for (let page = 1; page <= 20; page++) {
        const res = await mt('GET', `/jobs?status=all&per_page=200&page=${page}&q=${encodeURIComponent(q)}`);
        for (const job of res.data || []) {
            if (seriesFolder(job.payload?.title || '') !== series) continue;
            const n = Number(job.payload?.chapter_number);
            // Prefer the job that got furthest (done > failed > the rest), newest first.
            const rank = { done: 3, failed: 2, running: 1, queued: 1 }[job.status] ?? 0;
            const prev = byChapter.get(n);
            if (!prev || rank > prev.rank) byChapter.set(n, { ...job, rank });
        }
        if (page >= (res.meta?.last_page || 1)) break;
    }
    return byChapter;
}

async function main() {
    const root = DIRS.work;
    const totals = { sent: 0, lines: 0, already: 0, inProgress: 0, noJob: 0, empty: 0 };
    const unmatched = [];
    for (const series of existsSync(root) ? readdirSync(root, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name) : []) {
        const chapters = readdirSync(path.join(root, series), { withFileTypes: true })
            .filter(d => d.isDirectory() && Number.isFinite(chapterNo(d.name)))
            .map(d => d.name)
            .sort((a, b) => chapterNo(a) - chapterNo(b));
        if (!chapters.length) continue;
        let jobs = null;
        for (const chapter of chapters) {
            const dir = path.join(root, series, chapter);
            if (existsSync(path.join(dir, MARKER))) { totals.already++; continue; }
            const { segments } = chapterSegments(series, chapter);
            if (!segments.length) { totals.empty++; continue; }
            jobs ??= await jobsFor(series);
            const job = jobs.get(chapterNo(chapter));
            if (!job?.content_id) { totals.noJob++; unmatched.push(`${series}/${chapter}`); continue; }
            if (job.status === 'queued' || job.status === 'running') { totals.inProgress++; continue; }
            const episodeId = job.result?.episode_id ?? null;
            const label = `${series} ${chapter} → #${job.content_id}${episodeId ? ` ep ${episodeId}` : ' (not uploaded)'} · ${segments.length} lines`;
            if (DRY) {
                say(`  ${c.gray('would send')} ${label}`);
            } else {
                const res = await sendTranslationData({ series, chapter, contentId: job.content_id, episodeId, episodeNumber: chapterNo(chapter), indent: '    ' });
                if (res) writeFileSync(path.join(dir, MARKER), `${res.batchId}\n`);
                say(`  ${c.green('✔')} ${label}`);
            }
            totals.sent++;
            totals.lines += segments.length;
        }
    }
    say('');
    say(`${DRY ? c.yellow('Dry run: would send') : c.green('Sent')} ${totals.sent} chapters, ${totals.lines.toLocaleString()} lines.`
        + c.gray(` Skipped: ${totals.already} already sent, ${totals.inProgress} still in the worker queue, ${totals.noJob} without a matching job, ${totals.empty} with no translated lines.`));
    if (unmatched.length) say(c.gray(`  No job found for: ${unmatched.slice(0, 15).join(', ')}${unmatched.length > 15 ? ` … +${unmatched.length - 15}` : ''}`));
}

await main();
