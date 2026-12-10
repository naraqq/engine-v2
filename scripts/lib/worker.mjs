/**
 * download --work
 *
 * Nonstop content worker. All shared state (job queue, planner lock, title
 * decisions, settings) lives on montoon.mn, so any number of PCs can run
 * this at once, and a PC that switches off or loses its connection just
 * lets its jobs expire back into the queue for another worker.
 *
 * Each round:
 *   1. Check in with the server (settings, on/off switch).
 *   2. If this worker gets the planner lock and a plan is due:
 *      - queue new episodes of Montoon's titles (same checks as --montoon),
 *      - pick new titles from Asura trending, Asura latest and readers'
 *        requests (ranked by Gemini when GEMINI_API_KEY is set), and queue
 *        their first chapters.
 *   3. Claim one job: download the chapter, upload its pages to Montoon's
 *      storage (worker-raw/…), keep a local copy, report the result.
 */
import os from 'node:os';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { existsSync, readFileSync, readdirSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { ROOT, api, c, chapterNumber, childPids, describeNumbers, ensureServer, fail, follow, isStopping, killTree, normalize, say, sleep, status, stopEverything, track } from './cli.mjs';
import { fetchMontoonTitles, findOnSource, montoonConfig, resultUrl, syncMontoon } from './montoon.mjs';
import { LostJobError, flushEvents, log, logEvent, mt } from './montoon-api.mjs';
import { DIRS, removeLocalChapter, replaceEpisode, translatedPages, uploadChapter } from './upload.mjs';
import { stitchChapter } from './stitch.mjs';
import { ensureTitleOnMontoon } from './title-maker.mjs';
import { findByOtherNames } from './aliases.mjs';
import { resolveGenre, sourceHasGenre, titleHasGenre } from './genres.mjs';

const WORKER = (process.env.WORKER_NAME || os.hostname()).replace(/[^\w.-]+/g, '-').slice(0, 56);
const JOB_TTL = 900; // seconds a claimed job stays ours without a heartbeat
/** Searched in this order; weebcentral and then mangaread only for titles the first two don't have (mangaread pages carry a watermark). */
const EPISODE_SITES = 'asurascans,manga18fx,weebcentral,mangaread,kingofshojo';

const count = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`;

/**
 * How many chapters of a new title to queue up front: enough for its launch
 * (Montoon holds a new title until launch_episodes are translated, then
 * releases launch_drop of them at once), never fewer than first_chapters.
 */
const firstChapterCount = settings => Math.max(settings.first_chapters || 0, settings.launch_episodes || 0) || 5;

/**
 * A "growing" title has fewer episodes on Montoon than this (launch_episodes,
 * default 30). Its next episodes up to that count jump the queue: a new title
 * has no readers yet, so by reads alone it would wait behind every popular
 * title's backlog and never get the episodes it needs to find readers.
 */
const growTarget = settings => Number(settings?.launch_episodes) || 30;
const isGrowing = (title, settings) => title.latest_episode !== null && (Number(title.episodes_count) || 0) < growTarget(settings);

// ---------------------------------------------------------------- planner

/**
 * Plans when this worker gets the planner lock and a plan is due. With a
 * genre (--genre drama) it plans that genre only, under its own lock, so
 * genre workers and normal workers each keep their own schedule.
 * Returns true when it planned.
 */
async function maybePlan(settings, opts, genre = null) {
    const name = genre ? `planner:${genre.slug}` : 'planner';
    const lease = (await mt('POST', '/lease', { name, worker: WORKER, ttl: 3600 })).data;
    if (!lease.acquired) return false;
    const lastRun = lease.value?.last_run ? Date.parse(lease.value.last_run) : 0;
    const due = Date.now() - lastRun >= settings.plan_every_minutes * 60_000;
    if (!due && !opts.planNow) {
        await mt('POST', '/lease/release', { name, worker: WORKER });
        return false;
    }
    opts.planNow = false;

    say('');
    log(c.bold(c.cyan(`▶ Planning${genre ? ` ${genre.slug} only` : ''} (this worker holds the ${name} lock; next plan in ${settings.plan_every_minutes} min)`)));
    const summary = genre ? { genre: genre.slug } : {};
    // --new-only: leave complaints for a normal plan; don't queue fixes nobody here takes.
    if (!opts.newOnly) {
        try {
            summary.fixes = await planFixes({ genre });
        } catch (error) {
            log(c.red(`✖ Complaint check failed: ${error.message}`));
        }
    }
    try {
        summary.episodes = await planEpisodes(settings, { genre });
    } catch (error) {
        log(c.red(`✖ Episode check failed: ${error.message}`));
    }
    try {
        summary.new_titles = await planNewTitles(settings, genre);
    } catch (error) {
        log(c.red(`✖ New-title search failed: ${error.message}`));
    }
    await mt('POST', '/lease/release', {
        name,
        worker: WORKER,
        value: { last_run: new Date().toISOString(), by: WORKER, summary },
    });
    const ep = summary.episodes, nt = summary.new_titles;
    const parts = [];
    if (ep) {
        parts.push(`${count(ep.titles ?? 0, 'title')} with ${count(ep.episodes ?? 0, 'new episode')} queued`);
        if (ep.not_found) parts.push(`${ep.not_found} not found${ep.not_found_titles?.length ? ` (${ep.not_found_titles.slice(0, 5).join(', ')})` : ''}`);
        if (ep.failed) parts.push(`${ep.failed} couldn't be checked`);
        if (ep.removed_jobs) parts.push(`${count(ep.removed_jobs, 'outdated job')} removed`);
    } else {
        parts.push('episode check failed');
    }
    if (nt) parts.push(nt.picked ? `${count(nt.picked, 'new title')} picked` : 'no new titles picked');
    logEvent('plan', `Plan${genre ? ` (${genre.slug} only)` : ''}: ${parts.join('; ')}`, { level: ep ? 'info' : 'error', data: summary });
    log(c.bold(c.cyan('▶ Planning done. Back to downloading.')));
    say('');
    return true;
}

async function queueJobs(jobs) {
    let created = 0, existing = 0, updated = 0;
    for (let i = 0; i < jobs.length; i += 400) {
        const result = (await mt('POST', '/jobs', { jobs: jobs.slice(i, i + 400) })).data;
        created += result.created;
        existing += result.existing;
        updated += result.updated ?? 0; // older servers don't refresh existing jobs
    }
    return { created, existing, updated };
}

/**
 * Removes queued jobs the plan no longer wants (episodes Montoon now has, or
 * jobs from a series link that turned out wrong), for the titles this plan
 * read successfully. Running, failed and finished jobs are kept.
 */
async function pruneJobs(checked) {
    let removed = 0;
    try {
        for (let i = 0; i < checked.length; i += 200) {
            removed += (await mt('POST', '/jobs/prune', { titles: checked.slice(i, i + 200) })).data.removed;
        }
    } catch (error) {
        log(c.yellow(`  ⚠ Couldn't remove outdated jobs (${error.message}). The Montoon backend may need deploying.`));
        return 0;
    }
    if (removed) log(c.gray(`  ↳ Removed ${count(removed, 'outdated queued job')}.`));
    return removed;
}

/**
 * Tell Montoon what each title's source said (found + newest chapter there,
 * not found, or couldn't read): after every read of a source (episode
 * check, complaint and admin fixes, --translate) and after every chapter
 * downloaded (found, with at least that chapter). Admin → House Contents
 * shows each title as up to date or behind from it. Readers see it as "the
 * publisher hasn't released a new episode yet" / "source not found";
 * admins see titles whose source is gone. Never fails the plan.
 */
async function reportSources(checks) {
    if (!checks?.length) return;
    try {
        let missing = 0;
        for (let i = 0; i < checks.length; i += 500) {
            missing += (await mt('POST', '/source-checks', { checks: checks.slice(i, i + 500), worker: WORKER }, { waitOffline: false })).data.newly_missing ?? 0;
        }
        if (missing) log(c.yellow(`  ⚠ ${count(missing, 'title')} newly without a source; flagged in Montoon admin.`));
    } catch (error) {
        if (/could not be found|is not available|HTTP 404/i.test(error.message)) return; // older backend
        log(c.gray(`  ↳ Couldn't report source checks (${error.message}).`));
    }
}

const chapterJob = ({ site, url, chapter, title, contentId = null, workerTitleId = null, priority, reason }) => ({
    key: `${site.id}:${chapter.id}`,
    priority,
    content_id: contentId,
    worker_title_id: workerTitleId,
    payload: {
        source_id: site.id,
        series_url: url,
        chapter_id: chapter.id,
        chapter_number: chapter.number,
        title,
        reason,
    },
});

/**
 * Complaint fixes run before everything but admin requests (200): a reported
 * episode is a live page readers are stuck on right now. 170 + its number of
 * complaints (up to 199), so the most-complained episode is fixed first; the
 * server never keeps a worker on one title in this tier.
 */
const fixPriority = complaints => 170 + Math.min(29, Math.max(1, complaints));

/**
 * Complaints an episode needs before it's fixed on its own (WORKER_FIX_MIN_COMPLAINTS,
 * default 2). One complaint is often one reader's taste; an admin can still send any
 * episode to the engine from Translation Reports.
 */
const FIX_MIN_COMPLAINTS = Math.max(1, Number(process.env.WORKER_FIX_MIN_COMPLAINTS) || 2);

/** New-episode claims per complaint-fix claim (WORKER_NEW_PER_FIX, default 3). */
const NEW_PER_FIX = Math.max(1, Number(process.env.WORKER_NEW_PER_FIX) || 3);

/**
 * Reader complaints → fix jobs. Each reported episode of a renewed title is
 * found on its source (the same series lookup as the episode check),
 * re-downloaded, re-translated from scratch and its pages replaced in place.
 * Reports nobody can fix by re-translating (e.g. "other") stay for a person.
 * dryRun: only show what would be fixed.
 */
async function planFixes({ genre = null, dryRun = false } = {}) {
    log(c.cyan(`▶ Checking reader complaints${genre ? ` on ${genre.slug} titles` : ''}`));
    let reported;
    try {
        reported = (await mt('GET', '/episode-reports', undefined, { waitOffline: false })).data;
    } catch (error) {
        if (/could not be found|is not available|HTTP 404/i.test(error.message)) {
            log(c.yellow('  ⚠ The Montoon backend has no complaint endpoint yet. Deploy it to fix reported episodes.'));
            return { reported: 0, queued: 0 };
        }
        throw error;
    }
    // Old (v1) translations are being taken down: not worth fixing.
    const old = reported.filter(r => !r.translation_renewed).length;
    const few = reported.filter(r => r.translation_renewed && r.report_ids.length < FIX_MIN_COMPLAINTS).length;
    // An episode replaced after its newest complaint is waiting for readers to confirm, not broken.
    reported = reported
        .filter(r => r.translation_renewed)
        .filter(r => !r.replaced_at || Date.parse(r.replaced_at) < Date.parse(r.last_report_at))
        .filter(r => r.report_ids.length >= FIX_MIN_COMPLAINTS)
        .sort((a, b) => b.report_ids.length - a.report_ids.length);
    if (old) log(c.gray(`  ↳ ${count(old, 'reported episode')} of old translations skipped.`));
    if (few) log(c.gray(`  ↳ ${count(few, 'reported episode')} with fewer than ${FIX_MIN_COMPLAINTS} complaints left for now (an admin can send them to the engine).`));
    if (!reported.length) {
        log(c.gray('  ↳ No open complaints a re-translation can fix.'));
        return { reported: 0, queued: 0 };
    }
    const byTitle = new Map();
    for (const r of reported) {
        if (!byTitle.has(r.content_id)) byTitle.set(r.content_id, new Map());
        byTitle.get(r.content_id).set(Number(r.episode_number), r);
    }
    log(c.gray(`  ↳ ${count(reported.length, 'reported episode')} in ${count(byTitle.size, 'title')}; most complained: `
        + reported.slice(0, 3).map(r => `${r.title} ${r.episode_number} (${r.report_ids.length})`).join(', ') + '.'));

    const missing = [];
    const totals = await syncMontoon({
        from: EPISODE_SITES,
        format: 'images',
        dryRun,
        filter: {
            test: t => byTitle.has(t.id) && (!genre || titleHasGenre(t, genre.slug)),
            label: 'with complaints',
        },
        wanted: t => new Set(byTitle.get(t.id).keys()),
        onMissing: ({ title, numbers }) => numbers.forEach(n => missing.push(`${title.title || title.title_mn} ${n}`)),
        enqueue: ({ title, site, url, chapters }) => queueJobs(chapters.map(chapter => {
            const report = byTitle.get(title.id).get(chapter.number);
            const job = chapterJob({
                site, url, chapter,
                title: title.title || title.title_mn,
                contentId: title.id,
                priority: fixPriority(report.report_ids.length),
                reason: 'complaint fix',
            });
            // Its own key (the chapter's normal job is long done), one per fix of the episode:
            // more complaints before the fix raise its priority; one after a fix makes a new job.
            job.key = `fix:${report.episode_id}:${report.replaced_at ? Date.parse(report.replaced_at) : 0}`;
            job.payload.replace_episode_id = report.episode_id;
            job.payload.report_ids = report.report_ids;
            return job;
        })),
    }, DIRS.downloads);
    if (!dryRun) await reportSources(totals.sourceChecks);
    if (missing.length) log(c.yellow(`  ⚠ Not found on their source, fix by hand: ${missing.slice(0, 10).join(', ')}${missing.length > 10 ? ` and ${missing.length - 10} more` : ''}`));
    if (totals.notFoundTitles.length) log(c.yellow(`  ⚠ Titles not on ${EPISODE_SITES}: ${totals.notFoundTitles.join(', ')}`));

    // One line on the activity timeline per check: what was found, what was queued, what needs a person.
    if (!dryRun) {
        const parts = [`${count(reported.length, 'reported episode')} in ${count(byTitle.size, 'title')}`];
        parts.push(totals.pending
            ? `${count(totals.pending, 'episode')} queued for a fix, most complained first (${reported.slice(0, 3).map(r => `${r.title} ${r.episode_number} ×${r.report_ids.length}`).join(', ')})`
            : 'nothing queued');
        if (missing.length) parts.push(`fix by hand, not on their source: ${missing.slice(0, 8).join(', ')}${missing.length > 8 ? ` and ${missing.length - 8} more` : ''}`);
        if (totals.notFoundTitles.length) parts.push(`title not found on ${EPISODE_SITES}: ${totals.notFoundTitles.slice(0, 5).join(', ')}`);
        if (totals.failedTitles.length) parts.push(`couldn't check (retried next plan): ${totals.failedTitles.slice(0, 5).join(', ')}`);
        if (old) parts.push(`${count(old, 'episode')} of old translations skipped`);
        if (few) parts.push(`${count(few, 'episode')} with under ${FIX_MIN_COMPLAINTS} complaints left for now`);
        logEvent('plan', `Reader complaints${genre ? ` (${genre.slug})` : ''}: ${parts.join('; ')}`, {
            level: missing.length || totals.notFoundTitles.length || totals.failedTitles.length ? 'warning' : 'info',
            data: {
                reported: reported.length,
                titles: byTitle.size,
                queued: totals.pending,
                old_skipped: old,
                few_complaints_skipped: few,
                fix_by_hand: missing,
                not_found_titles: totals.notFoundTitles,
                failed_titles: totals.failedTitles,
                top: reported.slice(0, 10).map(r => ({ episode_id: r.episode_id, title: r.title, episode: r.episode_number, complaints: r.report_ids.length })),
            },
        });
    }
    return {
        reported: reported.length,
        queued: totals.pending,
        missing: missing.length,
        not_found_titles: totals.notFoundTitles,
        failed_titles: totals.failedTitles,
    };
}

/**
 * Admin → Translation Reports "send to engine": episodes an admin wants
 * re-translated now, not at the next plan. Checked before every claim, every
 * 15 s while idle and every minute in the background during a batch. Each is
 * found on its source like the complaint check and queued above everything
 * else (the server's priority, 250), so the next claim, by any worker, takes
 * it. Each request is answered: queued, not on its source, or failed.
 * Returns the number of fix jobs queued.
 */
let fixRequestsBusy = false;
async function handleFixRequests() {
    if (fixRequestsBusy || isStopping()) return 0;
    fixRequestsBusy = true;
    try {
        let response;
        try {
            response = await mt('GET', '/episode-reports?requested=1', undefined, { waitOffline: false });
        } catch {
            return 0; // older backend, or offline: asked again next round
        }
        const requested = response.data || [];
        if (!requested.length) return 0;
        const priority = response.priority || 250;
        const answer = (r, status, message) => mt('POST', `/episode-reports/requested/${r.episode_id}`, { worker: WORKER, status, message: String(message).slice(0, 480) }, { waitOffline: false })
            .catch(() => {});

        say('');
        log(c.bold(c.cyan(`▶ Admin sent ${count(requested.length, 'reported episode')} to the engine: ${requested.slice(0, 3).map(r => `${r.title} ${r.episode_number}`).join(', ')}${requested.length > 3 ? '…' : ''}`)));
        const byTitle = new Map();
        for (const r of requested) {
            if (!byTitle.has(r.content_id)) byTitle.set(r.content_id, new Map());
            byTitle.get(r.content_id).set(Number(r.episode_number), r);
        }
        const queued = new Set();  // episode ids
        const missing = new Set(); // episode ids not on the source
        let totals;
        try {
            totals = await syncMontoon({
                from: EPISODE_SITES,
                format: 'images',
                filter: { test: t => byTitle.has(t.id), label: 'sent by an admin' },
                wanted: t => new Set(byTitle.get(t.id).keys()),
                onMissing: ({ title, numbers }) => numbers.forEach(n => {
                    const r = byTitle.get(title.id)?.get(Number(n));
                    if (r) missing.add(r.episode_id);
                }),
                enqueue: async ({ title, site, url, chapters }) => {
                    const jobs = chapters.map(chapter => {
                        const r = byTitle.get(title.id).get(chapter.number);
                        const job = chapterJob({
                            site, url, chapter,
                            title: title.title || title.title_mn,
                            contentId: title.id,
                            priority,
                            reason: 'admin fix',
                        });
                        // A key of its own per request; the server keeps one active fix per episode.
                        job.key = `fix:${r.episode_id}:${r.replaced_at ? Date.parse(r.replaced_at) : 0}:a${Date.parse(r.requested_at) || Date.now()}`;
                        job.payload.replace_episode_id = r.episode_id;
                        job.payload.report_ids = r.report_ids;
                        return job;
                    });
                    const result = await queueJobs(jobs);
                    jobs.forEach(j => queued.add(j.payload.replace_episode_id));
                    return result;
                },
            }, DIRS.downloads);
        } catch (error) {
            log(c.red(`  ✖ Couldn't look up the episodes sent by an admin: ${error.message}`));
            await Promise.all(requested.map(r => answer(r, 'failed', error.message)));
            return 0;
        }

        await reportSources(totals.sourceChecks);
        for (const r of requested) {
            if (queued.has(r.episode_id)) {
                await answer(r, 'queued', `${WORKER} found it on the source and queued it ahead of everything else.`);
            } else if (missing.has(r.episode_id)) {
                await answer(r, 'not_found', `Episode ${r.episode_number} is not on its source site: fix it by hand.`);
            } else if (totals.notFoundTitles.some(label => label.endsWith(`(#${r.content_id})`))) {
                await answer(r, 'not_found', `"${r.title}" was not found on ${EPISODE_SITES.replace(/,/g, ', ')}: save its series link, or fix it by hand.`);
            } else {
                await answer(r, 'failed', `${WORKER} couldn't read "${r.title}" on its source; send it again later.`);
            }
        }
        if (queued.size) {
            log(c.green(`  ✔ ${count(queued.size, 'episode')} queued first.`));
            logEvent('plan', `Admin fixes: ${count(queued.size, 'episode')} queued first (${requested.filter(r => queued.has(r.episode_id)).slice(0, 5).map(r => `${r.title} ${r.episode_number}`).join(', ')})`, {
                data: { queued: [...queued], not_found: [...missing] },
            });
        }
        return queued.size;
    } finally {
        fixRequestsBusy = false;
    }
}

/**
 * A title's readership from Montoon's sync feed: unique readers in the last
 * 7 days, plus a little of the last 30 so a quiet week doesn't sink a title
 * people follow. null from an older server that doesn't send it.
 */
const readsOf = t => {
    if (t.readers_7d === undefined && t.readers_30d === undefined) return null;
    return (Number(t.readers_7d) || 0) + (Number(t.readers_30d) || 0) / 4;
};

/**
 * Job priority for a title's new episodes (higher runs first), always above
 * the new-title jobs (60):
 *   - growing titles (see isGrowing) first: 120–164 for the episodes that bring
 *     them up to the target, next episode first, so every growing title moves
 *     together; still below admin requests (200);
 *   - popular titles first: up to +50 by reads, relative to the most-read title;
 *   - next episode first: up to +44 for the first missing episode, falling off
 *     with its place in the backlog, so a title with 100+ waiting can't hold
 *     the queue while other titles wait for their next one.
 * Without read counts every title gets the middle popularity score.
 */
function episodePriority(title, titles, position, settings) {
    const missing = growTarget(settings) - (Number(title.episodes_count) || 0);
    if (isGrowing(title, settings) && position < missing) {
        return 120 + Math.round(44 / (1 + position / 2));
    }
    const reads = readsOf(title);
    const max = Math.max(0, ...titles.map(readsOf).filter(v => v !== null));
    const popularity = reads === null || max === 0 ? 0.5 : Math.sqrt(reads / max);
    return 6 + Math.round(50 * popularity + 44 / (1 + position / 2));
}

/**
 * New episodes of Montoon's own titles: the --montoon check, queued.
 * genre: only that genre's titles (--work --genre). growingOnly: only the
 * growing titles (download --grow-titles), a quick check.
 */
async function planEpisodes(settings, { genre = null, growingOnly = false } = {}) {
    log(c.cyan(growingOnly
        ? `▶ Checking growing ${genre ? `${genre.slug} ` : ''}titles (under ${growTarget(settings)} episodes on Montoon) for new episodes`
        : `▶ Checking Montoon ${genre ? `${genre.slug} ` : ''}titles for new episodes`));
    const checked = [];
    const totals = await syncMontoon({
        from: EPISODE_SITES,
        format: 'images',
        filter: genre || growingOnly ? {
            test: t => (!genre || titleHasGenre(t, genre.slug)) && (!growingOnly || isGrowing(t, settings)),
            label: [genre && `in ${genre.slug}`, growingOnly && `growing (under ${growTarget(settings)} episodes)`].filter(Boolean).join(', '),
        } : undefined,
        onChecked: ({ title, site, chapters }) => checked.push({
            content_id: title.id,
            keep: chapters.map(chapter => `${site.id}:${chapter.id}`),
        }),
        enqueue: ({ title, titles, site, url, chapters }) => queueJobs(chapters.map((chapter, position) => chapterJob({
            site, url, chapter,
            title: title.title || title.title_mn,
            contentId: title.id,
            priority: episodePriority(title, titles, position, settings),
            reason: 'new episode',
        }))),
    }, DIRS.downloads);
    const removed = await pruneJobs(checked);
    await reportSources(totals.sourceChecks);
    if (totals.notFoundTitles.length) log(c.yellow(`  Not on ${EPISODE_SITES}: ${totals.notFoundTitles.join(', ')}`));
    if (totals.failedTitles.length) log(c.yellow(`  Couldn't check (retried next plan): ${totals.failedTitles.join(', ')}`));
    return {
        titles: totals.updated,
        episodes: totals.pending,
        not_found: totals.notFound,
        failed: totals.failed,
        removed_jobs: removed,
        not_found_titles: totals.notFoundTitles,
        failed_titles: totals.failedTitles,
    };
}

/** Pick new titles to start, within today's limit, and queue their first chapters. */
/**
 * Picked titles that aren't on Montoon yet always keep their first-chapter
 * jobs: if those were removed (e.g. "Clear queue"), queue them again.
 * Queuing is idempotent by key, so existing jobs are left alone.
 */
async function requeueOrphanedPicks(registry, settings, genre = null) {
    const waiting = registry.data
        .filter(t => t.decision === 'picked' && !t.content_id && (!genre || t.meta?.genre === genre.slug))
        .slice(0, 30);
    let created = 0;
    for (const t of waiting) {
        try {
            const site = await api('GET', `/api/v1/sources/${t.source_id}`);
            const url = t.series_url.replace(/\/+$/, '');
            const first = (await api('GET', `/api/v1/sources/${site.id}/manga/${encodeURIComponent(url)}/chapters`))
                .map(ch => ({ ...ch, number: chapterNumber(ch) }))
                .filter(ch => Number.isFinite(ch.number))
                .sort((a, b) => a.number - b.number)
                .slice(0, firstChapterCount(settings));
            const result = await queueJobs(first.map(chapter => chapterJob({
                site, url, chapter, title: t.title, workerTitleId: t.id, priority: 60, reason: 'new title',
            })));
            if (result.created) {
                created += result.created;
                log(c.cyan(`  ⇢ Queued the first chapters of "${t.title}" again (${result.created} jobs were missing).`));
            }
        } catch (error) {
            log(c.yellow(`  ⚠ Couldn't requeue "${t.title}": ${error.message}`));
        }
    }
    if (created) logEvent('note', `Requeued ${count(created, 'missing first-chapter job')} for picked titles not on Montoon yet`, { level: 'warning' });
    return created;
}

// ------------------------------------------------------- admin requests

/** The engine source for a site's host name (any connector), or null. */
async function sourceForUrl(url) {
    const host = new URL(url).hostname.replace(/^www\./, '');
    for (let page = 1; page < 20; page++) {
        const batch = await api('GET', `/api/v1/sources?page=${page}&limit=100`);
        const hit = batch.find(s => {
            try { return new URL(s.url).hostname.replace(/^www\./, '') === host; } catch { return false; }
        });
        if (hit) return hit;
        if (batch.length < 100) break;
    }
    if (/asuracomic\.net|asura\.gg|asuratoon\.com/.test(host)) return api('GET', '/api/v1/sources/asurascans');
    return null;
}

/**
 * Where a requested title lives: a pasted link, or an exact title match on
 * the episode sites (whose page has chapters). Returns { site, url, title,
 * chapters } or { candidates } when nothing matches.
 */
export async function resolveTitleRequest(query) {
    const readChapters = async (site, url) => (await api('GET', `/api/v1/sources/${site.id}/manga/${encodeURIComponent(url)}/chapters`))
        .map(ch => ({ ...ch, number: chapterNumber(ch) }))
        .filter(ch => Number.isFinite(ch.number))
        .sort((a, b) => a.number - b.number);

    if (/^https?:\/\//i.test(query)) {
        const site = await sourceForUrl(query);
        if (!site) return { candidates: [], reason: `No connector for ${new URL(query).hostname}.` };
        const u = new URL(query);
        const url = new URL(u.pathname.replace(/\/+$/, '').replace(/\/chapter[-_/][^/]*$/i, '').replace(/\/+$/, ''), site.url).href;
        const chapters = await readChapters(site, url);
        if (!chapters.length) return { candidates: [], reason: `No chapters found at ${url}.` };
        const info = await api('GET', `/api/v1/sources/${site.id}/info?url=${encodeURIComponent(url)}`).catch(() => null);
        return { site, url, title: info?.title || decodeURIComponent(url.split('/').filter(Boolean).pop()), chapters };
    }

    const candidates = [];
    const sites = [];
    for (const id of EPISODE_SITES.split(',')) {
        const site = await api('GET', `/api/v1/sources/${id}`).catch(() => null);
        if (!site) continue;
        sites.push(site);
        const { matches, candidates: closest } = await findOnSource(site, query).catch(() => ({ matches: [], candidates: [] }));
        for (const match of matches) {
            const url = resultUrl(match.id, site);
            const chapters = await readChapters(site, url).catch(() => []);
            if (chapters.length) return { site, url, title: match.title, chapters };
        }
        candidates.push(...closest.slice(0, 3).map(t => `${t} (${site.title})`));
    }

    // Under another name? (MangaUpdates knows them all.) Without a Montoon
    // poster to compare, a hit counts only when one series answers to the name.
    const other = await findByOtherNames({
        names: [query], cover: null, tried: [query], sites,
        read: readChapters,
        search: async (site, name) => (await findOnSource(site, name)).matches,
        toUrl: (match, site) => resultUrl(match.id, site),
        say: text => log(text),
    }).catch(() => null);
    if (other?.url) return { site: other.site, url: other.url, title: other.title, chapters: other.chapters };
    if (other?.candidates?.length) {
        return { candidates: other.candidates, reason: `Found under other names, but several series are called "${query}": ${other.candidates.slice(0, 5).join(' · ')}. Paste the series link to pick one.` };
    }
    return { candidates };
}

/** Pending "Translate a title" requests from admin: find, queue first, report. */
async function handleTitleRequests(settings) {
    let pending;
    try {
        pending = await mt('GET', '/title-requests/pending', undefined, { waitOffline: false });
    } catch {
        return; // backend without this feature, or offline
    }
    const priority = pending.priority || 200;
    for (const r of pending.data || []) {
        const report = body => mt('POST', `/title-requests/${r.id}`, { worker: WORKER, ...body }, { waitOffline: false }).catch(() => {});
        say('');
        log(c.bold(c.cyan(`▶ Admin asked to translate "${r.query}"`)));
        try {
            const found = await resolveTitleRequest(r.query);
            if (!found.site) {
                const message = found.reason || `No exact title match on ${EPISODE_SITES.replace(/,/g, ', ')}.`
                    + (found.candidates?.length ? ` Closest: ${found.candidates.slice(0, 6).join(' · ')}. Paste the series link to be sure.` : ' Paste the series link instead.');
                log(c.red(`  ✖ ${message}`));
                await report({ status: 'not_found', message });
                continue;
            }

            const montoon = await fetchMontoonTitles(montoonConfig(), '?renewed=all');
            const existing = montoon.find(t => normalize(t.title) === normalize(found.title) || normalize(t.title_mn) === normalize(found.title));
            if (existing) {
                const message = `"${found.title}" is already on Montoon as #${existing.id}${existing.latest_episode !== null ? ` (up to episode ${existing.latest_episode})` : ''}. New episodes come through the normal check.`;
                log(c.yellow(`  ↷ ${message}`));
                await report({ status: 'exists', message, source_id: found.site.id, series_url: found.url, title: found.title, content_id: existing.id });
                continue;
            }

            const saved = (await mt('POST', '/titles', {
                items: [{
                    source_id: found.site.id,
                    series_url: found.url,
                    title: found.title,
                    origin: 'admin',
                    decision: 'picked',
                    reason: `Requested by ${r.requested_by || 'admin'}`,
                    meta: { chapters: found.chapters.length, newest: found.chapters.at(-1)?.number, request_id: r.id },
                }],
            })).data[0];
            const first = found.chapters.slice(0, r.chapters || firstChapterCount(settings));
            const queued = await queueJobs(first.map(chapter => chapterJob({
                site: found.site, url: found.url, chapter, title: found.title,
                workerTitleId: saved.id, priority, reason: 'admin request',
            })));
            const message = `Found on ${found.site.title} (${found.chapters.length} chapters). Chapters ${first[0].number}–${first.at(-1).number} queued ahead of everything else.`;
            log(c.green(`  ✔ "${found.title}": ${message}`));
            logEvent('title_picked', `Admin request "${r.query}" → "${found.title}" on ${found.site.title}: ${count(first.length, 'chapter')} queued first`, {
                data: { request_id: r.id, source_id: found.site.id, url: found.url },
            });
            await report({
                status: 'queued', message, source_id: found.site.id, series_url: found.url, title: found.title,
                worker_title_id: saved.id, jobs_queued: queued.created + queued.existing,
            });
        } catch (error) {
            log(c.red(`  ✖ ${error.message}`));
            await report({ status: 'failed', message: String(error.message).slice(0, 900) });
        }
    }
}

async function planNewTitles(settings, genre = null) {
    const registry = await mt('GET', '/titles?limit=2000');
    const requeued = await requeueOrphanedPicks(registry, settings, genre);
    const quota = settings.new_titles_per_day - registry.picked_today;
    log(c.cyan(`▶ Looking for new ${genre ? `${genre.slug} ` : ''}titles (${registry.picked_today}/${settings.new_titles_per_day} picked today)`));
    if (quota <= 0) {
        log(c.gray('  Today\'s limit is reached. Skipping.'));
        return { picked: 0, requeued };
    }

    // Everything Montoon has, old translations included, and every title
    // already picked or rejected, so nothing is suggested twice.
    const montoon = await fetchMontoonTitles(montoonConfig(), '?renewed=all');
    const known = new Set(montoon.flatMap(t => [normalize(t.title), normalize(t.title_mn)]).filter(Boolean));
    const decided = new Set(registry.data.filter(t => t.decision !== 'candidate').map(t => t.series_url));

    const asura = await api('GET', '/api/v1/sources/asurascans');
    const manga18fx = await api('GET', '/api/v1/sources/manga18fx');
    const candidates = new Map();
    const add = (site, info, signal) => {
        const url = resultUrl(info.id, site);
        if (known.has(normalize(info.title)) || decided.has(url)) return;
        const entry = candidates.get(url) || { site, url, title: info.title, origins: [], trendingRank: null, latest: false, requests: 0 };
        Object.assign(entry, signal(entry));
        candidates.set(url, entry);
    };

    status(c.gray('  ↳ Reading Asura Scans trending…'));
    const trending = await api('GET', '/api/v1/sources/asurascans/discover?list=trending&limit=20').catch(() => []);
    trending.forEach((info, i) => add(asura, info, e => ({ trendingRank: i + 1, origins: [...new Set([...e.origins, 'trending'])] })));
    status(c.gray('  ↳ Reading Asura Scans latest updates…'));
    const latest = await api('GET', '/api/v1/sources/asurascans/discover?list=latest&limit=30').catch(() => []);
    latest.forEach(info => add(asura, info, e => ({ latest: true, origins: [...new Set([...e.origins, 'latest'])] })));
    log(c.gray(`  ↳ Asura Scans: ${trending.length} trending, ${latest.length} recently updated.`));

    const requests = (await mt('GET', '/requests')).data.slice(0, 20);
    let matchedRequests = 0;
    for (const request of requests) {
        if (known.has(normalize(request.title))) continue;
        for (const site of [asura, manga18fx]) {
            status(c.gray(`  ↳ Looking up reader request "${request.title}" on ${site.title}…`));
            const { matches } = await findOnSource(site, request.title).catch(() => ({ matches: [] }));
            if (matches.length) {
                add(site, matches[0], e => ({ requests: e.requests + request.count, origins: [...new Set([...e.origins, 'request'])] }));
                matchedRequests++;
                break;
            }
        }
    }
    log(c.gray(`  ↳ Reader requests: ${requests.length} asked for, ${matchedRequests} found on Asura Scans or Manga18fx.`));

    // Chapter counts for the strongest candidates (each is a page load).
    let pool = [...candidates.values()].sort((a, b) => formulaScore(b) - formulaScore(a));
    if (genre) {
        // Only the genre: each candidate's own genre tags, from its page.
        const inGenre = [];
        for (const entry of pool.slice(0, 40)) {
            if (inGenre.length >= 15) break;
            status(c.gray(`  ↳ Reading the genres of "${entry.title}"…`));
            const info = await api('GET', `/api/v1/sources/${entry.site.id}/info?url=${encodeURIComponent(entry.url)}`).catch(() => null);
            entry.genres = info?.genres || [];
            if (sourceHasGenre(entry.genres, genre.slug)) inGenre.push(entry);
        }
        log(c.gray(`  ↳ ${count(inGenre.length, `${genre.slug} title`)} among the ${Math.min(pool.length, 40)} strongest candidates.`));
        pool = inGenre;
    }
    pool = pool.slice(0, 15);
    const usable = [];
    for (const entry of pool) {
        status(c.gray(`  ↳ Checking chapters of "${entry.title}"…`));
        const chapters = await api('GET', `/api/v1/sources/${entry.site.id}/manga/${encodeURIComponent(entry.url)}/chapters`).catch(() => []);
        const numbered = chapters.map(ch => ({ ...ch, number: chapterNumber(ch) }))
            .filter(ch => Number.isFinite(ch.number))
            .sort((a, b) => a.number - b.number);
        if (numbered.length < 3) continue; // nothing to start with
        usable.push({ ...entry, chapters: numbered, chapterCount: numbered.length, newest: numbered.at(-1).number });
    }
    if (!usable.length) {
        log(c.gray('  No new candidates this round.'));
        return { picked: 0 };
    }

    const ranked = await rank(usable, montoon);
    const picks = ranked.filter(r => r.score >= (r.by === 'gemini' ? 50 : 0)).slice(0, quota);
    const pickedUrls = new Set(picks.map(p => p.entry.url));

    const saved = (await mt('POST', '/titles', {
        items: ranked.map(r => ({
            source_id: r.entry.site.id,
            series_url: r.entry.url,
            title: r.entry.title,
            origin: r.entry.origins[0] || 'trending',
            decision: pickedUrls.has(r.entry.url) ? 'picked' : 'candidate',
            score: r.score,
            reason: r.reason,
            meta: {
                origins: r.entry.origins,
                trending_rank: r.entry.trendingRank,
                requests: r.entry.requests,
                chapters: r.entry.chapterCount,
                newest: r.entry.newest,
                ranked_by: r.by,
                // Picked by a genre worker: its jobs are that worker's to take.
                ...(genre ? { genre: genre.slug, source_genres: r.entry.genres } : {}),
            },
        })),
    })).data;
    const idByUrl = new Map(saved.map(t => [t.series_url, t.id]));

    for (const r of ranked.slice(0, 8)) {
        const picked = pickedUrls.has(r.entry.url);
        const line = `${picked ? c.green('★ Picked') : c.gray('· Passed')} ${c.bold(r.entry.title)} ${c.gray(`(${r.entry.site.title}, ${r.entry.chapterCount} ch, score ${Math.round(r.score)})`)}`;
        log(`  ${line}${r.reason ? c.gray(` ${r.reason}`) : ''}`);
    }

    for (const r of ranked.filter(r => pickedUrls.has(r.entry.url))) {
        logEvent('title_picked', `Picked "${r.entry.title}" (${r.entry.site.title}, ${r.entry.chapterCount} chapters, score ${Math.round(r.score)})${r.reason ? `: ${r.reason}` : ''}`, {
            data: { source_id: r.entry.site.id, url: r.entry.url, origins: r.entry.origins, requests: r.entry.requests, trending_rank: r.entry.trendingRank, ranked_by: r.by },
        });
    }

    let queued = 0;
    for (const pick of picks) {
        const first = pick.entry.chapters.slice(0, firstChapterCount(settings));
        const result = await queueJobs(first.map(chapter => chapterJob({
            site: pick.entry.site,
            url: pick.entry.url,
            chapter,
            title: pick.entry.title,
            workerTitleId: idByUrl.get(pick.entry.url) ?? null,
            // Above the episodes of less-read series, so a new title gets
            // its first chapters within hours instead of after the backlog.
            priority: 60,
            reason: 'new title',
        })));
        queued += result.created;
        log(c.cyan(`  ⇢ Queued the first ${count(first.length, 'chapter')} of "${pick.entry.title}".`));
    }
    return { picked: picks.length, queued, considered: usable.length };
}

/** Score without AI: reader demand first, then trending, activity and length. */
function formulaScore(e) {
    return e.requests * 15
        + (e.trendingRank ? (21 - e.trendingRank) * 3 : 0)
        + (e.latest ? 8 : 0)
        + Math.min(e.chapterCount ?? 0, 150) / 5;
}

const geminiKey = () => {
    const key = process.env.GEMINI_API_KEY || '';
    return key && !/your-gemini-api-key/i.test(key) ? key : null;
};

async function rank(entries, montoon) {
    const key = geminiKey();
    if (key) {
        try {
            return await rankWithGemini(entries, montoon, key);
        } catch (error) {
            log(c.yellow(`  ⚠ Gemini ranking failed (${error.message}). Using the built-in score.`));
        }
    } else {
        log(c.gray('  ↳ No GEMINI_API_KEY set; ranking with the built-in score.'));
    }
    return entries
        .map(entry => ({ entry, score: formulaScore(entry), reason: null, by: 'formula' }))
        .sort((a, b) => b.score - a.score);
}

async function rankWithGemini(entries, montoon, apiKey) {
    const { GoogleGenAI } = await import('@google/genai');
    const ai = new GoogleGenAI({ apiKey });
    const model = process.env.GEMINI_PICK_MODEL || 'gemini-3.5-flash';
    status(c.gray(`  ↳ Asking ${model} which titles will attract readers…`));

    const library = montoon.filter(t => t.translation_renewed).map(t => t.title || t.title_mn).slice(0, 80);
    const list = entries.map((e, i) => [
        `${i}. "${e.title}" on ${e.site.title}`,
        `${e.chapterCount} chapters (newest ${e.newest})`,
        e.trendingRank ? `#${e.trendingRank} trending on Asura Scans` : null,
        e.latest ? 'recently updated' : null,
        e.requests ? `requested ${e.requests} times by our readers` : null,
    ].filter(Boolean).join('; ')).join('\n');

    const response = await ai.models.generateContent({
        model,
        contents: [
            'Montoon is a Mongolian webcomic app. We translate manhwa, manhua and manga into Mongolian.',
            `Series our readers already have:\n${library.join(', ')}`,
            `Candidate series to add next:\n${list}`,
            'Score every candidate from 0 to 100 for how well it would attract and keep Mongolian readers on Montoon: '
            + 'broad appeal and popularity, a strong hook in the first chapters, enough chapters to binge, fit with what our readers already like, '
            + 'and reader requests (weigh these heavily). Give a one-sentence reason in English for each.',
        ].join('\n\n'),
        config: {
            responseMimeType: 'application/json',
            responseJsonSchema: {
                type: 'object',
                properties: {
                    ratings: {
                        type: 'array',
                        items: {
                            type: 'object',
                            properties: {
                                index: { type: 'integer' },
                                score: { type: 'integer' },
                                reason: { type: 'string' },
                            },
                            required: ['index', 'score', 'reason'],
                        },
                    },
                },
                required: ['ratings'],
            },
            temperature: 0.3,
            // Same cap as the translator: never more than 256 thinking tokens.
            thinkingConfig: { thinkingBudget: Math.min(Number(process.env.GEMINI_THINKING_BUDGET) || 256, 256) },
        },
    });
    const { ratings } = JSON.parse(response.text);
    const byIndex = new Map(ratings.map(r => [r.index, r]));
    log(c.gray(`  ↳ Ranked by ${model}.`));
    return entries
        .map((entry, i) => ({
            entry,
            score: byIndex.get(i)?.score ?? 0,
            reason: byIndex.get(i)?.reason ?? null,
            by: 'gemini',
        }))
        .sort((a, b) => b.score - a.score);
}

// ------------------------------------------------------------------- jobs

/** Each job downloads into its own empty folder, so nothing from an earlier try can be mistaken for it. */
const INCOMING = path.join(path.dirname(DIRS.downloads), 'incoming');

/**
 * Deletes a temporary folder without ever failing the job. Windows refuses
 * while a file inside is still open (antivirus, image cache); retry briefly,
 * then leave it. A leftover folder is harmless: the next try of that job
 * empties it first, and a download always lands in a fresh one.
 */
function removeQuietly(dir) {
    try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
    } catch (error) {
        log(c.yellow(`  ⚠ Could not remove ${dir} (${error.code || error.message}). Leaving it.`));
    }
}

/** The chapter folder the engine wrote inside a job's incoming folder: <series>/chapter-<n>. */
function findIncomingChapter(root, number) {
    for (const series of existsSync(root) ? readdirSync(root) : []) {
        const seriesDir = path.join(root, series);
        if (!statSync(seriesDir).isDirectory()) continue;
        const exact = path.join(seriesDir, `chapter-${number}`);
        if (existsSync(exact)) return { series, chapter: `chapter-${number}`, dir: exact };
        const [only] = readdirSync(seriesDir).filter(d => statSync(path.join(seriesDir, d)).isDirectory());
        if (only) return { series, chapter: only, dir: path.join(seriesDir, only) };
    }
    return null;
}

/**
 * Moves a fresh download into storage/downloads/<series>/<chapter>, joining thin
 * strips into taller pages. Earlier tries' pages, rendered output and OCR cache
 * for that chapter are removed, since their page files no longer match.
 */
/** Sources whose images are uploaded as they are, not joined into tall pages. */
const KEEP_IMAGES = new Set(['asurascans']);

async function placeChapter(found, sourceId) {
    const dest = path.join(DIRS.downloads, found.series, found.chapter);
    for (const root of [DIRS.downloads, DIRS.translations, DIRS.work]) {
        rmSync(path.join(root, found.series, found.chapter), { recursive: true, force: true });
    }
    const { before, after } = await stitchChapter(found.dir, dest, { keep: KEEP_IMAGES.has(sourceId) });
    if (after !== before) log(`  ${c.gray(`↳ Joined ${before} strips into ${after} pages`)}`);
    return dest;
}

/**
 * Runs the translator on one downloaded chapter (OCR on this PC's GPU, then
 * Gemini). Its main steps are shown in the worker log.
 */
/**
 * Minutes the translator may go without printing anything before it's taken
 * as hung (e.g. a stuck GPU driver) and killed, so the jobs fail and are
 * retried instead of blocking the worker forever. Every OCR'd page prints a
 * line, and a page takes well under a minute; a Gemini call with all its
 * retries is ~3 min.
 */
const STALL_MINUTES = Math.max(1, Number(process.env.TRANSLATOR_STALL_MINUTES) || 15);

function translateChapters(series, chapters, { fix = false } = {}) {
    return new Promise((resolve, reject) => {
        if (isStopping()) return reject(new Error('Stopping.'));
        // A complaint fix redoes everything (no cached OCR or translation) and adds the
        // "native editor" polish pass: the first translation is what readers complained about.
        const args = ['--no-warnings', '--import', 'tsx', 'src/translator/cli.ts', series, ...chapters, ...(fix ? ['--force'] : [])];
        const child = track(spawn(process.execPath, args, {
            cwd: ROOT,
            env: fix ? { ...process.env, TRANSLATOR_POLISH: 'true' } : process.env,
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true,
        }));
        writePidFile();
        let lastError = '';
        let stalled = false;
        let lastOutput = Date.now();
        const watchdog = setInterval(() => {
            if (Date.now() - lastOutput < STALL_MINUTES * 60_000) return;
            stalled = true;
            clearInterval(watchdog);
            killTree(child.pid);
        }, 30_000);
        const onData = chunk => {
            lastOutput = Date.now();
            for (const raw of chunk.toString().split(/\r?\n/)) {
                const line = raw.replace(/\x1b\[[0-9;]*m/g, '').trim();
                const m = line.match(/\[(info|warn|error)\]:\s*(.*)$/);
                if (!m) {
                    if (/error/i.test(line)) lastError = line;
                    continue;
                }
                const msg = m[2].replace(/^\[[^\]]+\]\s*/, '');
                if (m[1] === 'error') lastError = msg;
                if (/^OCR \S+: \d+/.test(msg)) status(`  ${c.gray(`↳ ${msg}`)}`);
                else if (/OCR done|skipped locally|translating|translated in|polish pass|^blocks:|rendered|still untranslated|calls,/.test(msg) || m[1] !== 'info') {
                    log(`  ${m[1] === 'info' ? c.gray(`↳ ${msg}`) : c.yellow(`⚠ ${msg}`)}`);
                }
            }
        };
        child.stdout.on('data', onData);
        child.stderr.on('data', onData);
        child.on('error', error => { clearInterval(watchdog); reject(error); });
        child.on('exit', code => {
            clearInterval(watchdog);
            if (stalled) reject(new Error(`Translator hung (no output for ${STALL_MINUTES} min); killed.`));
            else if (code === 0) resolve();
            else reject(new Error(`Translation failed (exit ${code})${lastError ? `: ${lastError.slice(0, 300)}` : ''}`));
        });
    });
}

/**
 * Chapters claimed at once. A title's chapters in one claim are translated
 * together (fewer requests, and context carries from chapter to chapter).
 */
const BATCH_CHAPTERS = Math.min(10, Math.max(1, Number(process.env.WORKER_BATCH_CHAPTERS) || 3));

/** Jobs this worker holds right now (handed back on Ctrl+C). */
let currentJobs = [];

/** Downloads one job's chapter into storage/downloads. Returns { series, chapter }. */
async function downloadJob(job) {
    const p = job.payload;
    await ensureServer();
    const incoming = path.join(INCOMING, String(job.id));
    removeQuietly(incoming);
    const download = await api('POST', '/api/v1/downloads', {
        sourceId: p.source_id,
        mangaUrl: p.series_url,
        chapterIds: [p.chapter_id],
        format: 'images',
        downloadPath: incoming,
    });
    const [result] = await follow([download.id], p.title, '  ');
    if (result.status !== 'completed') throw new Error(result.error || `Download ${result.status}`);
    const found = findIncomingChapter(incoming, p.chapter_number);
    if (!found) throw new Error(`Downloaded, but no chapter folder was written under ${incoming}.`);
    await placeChapter(found, p.source_id);
    removeQuietly(incoming);
    // A Montoon title's source just answered: found, with at least this chapter.
    if (job.content_id) {
        await reportSources([{ content_id: job.content_id, state: 'found', site: p.source_id, url: p.series_url, newest_at_least: Number(p.chapter_number) }]);
    }
    return { series: found.series, chapter: found.chapter };
}

/** The engine's folder name for a series (SanitizeFileName in src/engine/StorageController.ts). */
export function seriesFolder(title) {
    const lookup = { '<': '＜', '>': '＞', ':': '꞉', '"': '＂', '/': '／', '\\': '＼', '|': '｜', '?': '？', '*': '＊', '~': '～' };
    return String(title)
        .replace(/[\u0000-\u001F\u007F-\u009F]/gu, '')
        .replace(/./g, ch => lookup[ch] ?? ch)
        .replace(/[\s.]+$/, '')
        .trim() || 'untitled';
}

const IMAGE_FILE = /\.(jpe?g|png|webp|avif|gif)$/i;

/**
 * A chapter this PC already translated in full, kept because its title
 * wasn't on Montoon yet. When the title is created, the server puts such
 * jobs back in the queue; they go straight to upload, with no download and
 * no second (paid) translation. Complete = a translated page for every
 * downloaded page, so a run cut off mid-render is translated again.
 */
function keptChapter(job) {
    const series = seriesFolder(job.payload.title);
    const chapter = `chapter-${job.payload.chapter_number}`;
    const { files } = translatedPages(series, chapter);
    if (!files.length) return null;
    const source = path.join(DIRS.downloads, series, chapter);
    const pages = existsSync(source) ? readdirSync(source).filter(f => IMAGE_FILE.test(f)).length : 0;
    return pages && files.length >= pages ? { series, chapter } : null;
}

/**
 * Uploads one translated chapter as an unreleased draft episode and completes its job.
 * Returns { contentId, titleError }. If adding a new title to Montoon fails, the
 * chapter is kept on this PC and the job completed anyway: the failure is the
 * server's, not the chapter's, so it must not use up the job's tries. The
 * server requeues kept chapters once the title exists.
 */
async function uploadJob(job, series, chapter, settings, { skipTitle = null } = {}) {
    const p = job.payload;
    const { dir: translatedDir, files } = translatedPages(series, chapter);
    if (!files.length) throw new Error('The translator produced no pages.');

    if (p.replace_episode_id) {
        const fixed = await replaceEpisode({ series, chapter, episodeId: p.replace_episode_id, reportIds: p.report_ids || [], renew: Boolean(p.renew) });
        // Not `episode_id`: completing a job with one schedules a new episode's release.
        await mt('POST', `/jobs/${job.id}/complete`, { worker: WORKER, result: {
            worker: WORKER, title: series, replaced_episode_id: fixed.episodeId, pages: fixed.pages, bytes: fixed.bytes, reports_resolved: fixed.reportsResolved,
            ...(p.renew ? { renewed: true } : {}),
        } });
        log(c.green(`  ✔ ${p.title} episode ${p.chapter_number} ${p.renew ? 'renewed' : 'fixed'} (job #${job.id}).`));
        return { contentId: job.content_id, titleError: skipTitle };
    }

    // A new title is first added to Montoon (house content, with metadata and posters).
    let summary;
    let contentId = job.content_id;
    let titleError = skipTitle;
    if (!contentId && !titleError && job.worker_title_id && settings?.auto_create_titles !== false) {
        try {
            contentId = await ensureTitleOnMontoon({
                workerTitleId: job.worker_title_id,
                sourceId: p.source_id,
                seriesUrl: p.series_url,
                title: p.title,
            });
        } catch (error) {
            if (error instanceof LostJobError) throw error;
            titleError = error.message;
            log(c.yellow(`  ⚠ Couldn't add the title to Montoon: ${titleError}`));
        }
    }
    if (contentId) {
        const uploaded = await uploadChapter({ series, chapter, contentId, episodeNumber: p.chapter_number });
        // A title this worker just added to Montoon: its source is known from now on.
        if (!job.content_id) {
            await reportSources([{ content_id: contentId, state: 'found', site: p.source_id, url: p.series_url, newest_at_least: Number(p.chapter_number) }]);
        }
        if (uploaded.exists) {
            removeLocalChapter(series, chapter);
            summary = { worker: WORKER, skipped: 'episode already on Montoon' };
        } else {
            summary = { worker: WORKER, title: series, episode_id: uploaded.episodeId, pages: uploaded.pages, bytes: uploaded.bytes };
        }
    } else {
        log(`  ${c.gray(`↳ New title, not on Montoon yet: kept in ${translatedDir}${titleError ? ' (uploads once the title is added)' : ''}`)}`);
        summary = { worker: WORKER, title: series, pages: files.length, local_dir: translatedDir, ...(titleError ? { title_error: String(titleError).slice(0, 500) } : {}) };
    }
    await mt('POST', `/jobs/${job.id}/complete`, { worker: WORKER, result: summary });
    log(c.green(`  ✔ ${p.title} chapter ${p.chapter_number} done (job #${job.id}).`));
    return { contentId, titleError };
}

/**
 * A planner complaint fix (priority 170–199). Admin "send to engine" fixes
 * (250) come with either kind of claim, so they don't count.
 */
const isComplaintFix = job => job.priority >= 170 && job.priority < 200;

/**
 * One claim of jobs: download each chapter, translate each title's chapters
 * together (one translator run, chapters in order), then upload them one by
 * one. A job that fails is reported on its own; the rest carry on.
 * Returns the number of chapters finished.
 */
async function processBatch(jobs, settings = null) {
    currentJobs = [...jobs];
    const lost = new Set();
    const keepAlive = setInterval(() => {
        for (const job of currentJobs) {
            mt('POST', `/jobs/${job.id}/heartbeat`, { worker: WORKER, ttl: JOB_TTL }, { waitOffline: false })
                .catch(error => { if (error.lost) lost.add(job.id); });
        }
    }, 120_000);
    // Admin "send to engine" requests are looked up while this batch runs, so a free
    // worker takes them at once (and this one right after its batch).
    const fixCheck = setInterval(() => { handleFixRequests().catch(() => {}); }, 60_000);
    const titles = [...new Set(jobs.map(j => j.payload.title))];
    mt('POST', '/heartbeat', { worker: WORKER, info: { current: `${titles.join(', ')} (${count(jobs.length, 'chapter')})` } }, { waitOffline: false }).catch(() => {});

    const release = job => { currentJobs = currentJobs.filter(j => j.id !== job.id); };
    const fail = async (job, error) => {
        release(job);
        // Ctrl+C: the stop handler hands every job back itself (once, as "stopped").
        if (isStopping()) return;
        if (error.lost || lost.has(job.id)) {
            log(c.yellow(`  ↷ Job #${job.id}: another worker took it over (our lease expired).`));
            return;
        }
        log(c.red(`  ✖ ${job.payload.title} chapter ${job.payload.chapter_number}: ${error.message}`));
        await mt('POST', `/jobs/${job.id}/fail`, { worker: WORKER, error: String(error.message).slice(0, 1900) })
            .then(r => log(c.gray(r.data.status === 'failed' ? '  ↳ Out of attempts; marked failed.' : '  ↳ Will be retried later.')))
            .catch(() => {});
    };

    let done = 0;
    try {
        // 1. Download every chapter (chapters already translated here skip ahead to upload).
        const ready = [];
        const kept = [];
        for (const job of jobs) {
            if (isStopping()) break;
            const p = job.payload;
            say('');
            log(`${c.bold(c.cyan('⬇'))} ${c.bold(p.title)} chapter ${c.bold(p.chapter_number)} ${c.gray(`from ${p.source_id} · job #${job.id} · ${p.reason} · try ${job.attempts}/${job.max_attempts}`)}`);
            const already = p.replace_episode_id ? null : keptChapter(job);
            if (already) {
                log(`  ${c.gray('↳ Already translated on this PC: uploading it as is.')}`);
                kept.push({ job, ...already });
                continue;
            }
            try {
                ready.push({ job, ...(await downloadJob(job)) });
            } catch (error) {
                await fail(job, error);
            }
        }

        // 2. Translate each title's chapters together, in chapter order; 3. upload them.
        const bySeries = new Map();
        for (const item of [...kept, ...ready]) bySeries.set(item.series, [...(bySeries.get(item.series) || []), item]);
        for (const [series, items] of bySeries) {
            if (isStopping()) break;
            items.sort((a, b) => Number(a.job.payload.chapter_number) - Number(b.job.payload.chapter_number));
            const fresh = items.filter(i => !kept.includes(i));
            // Complaint fixes, renewals and new chapters are translated in separate runs
            // (fixes redo everything with the polish pass; renewals are fresh downloads,
            // translated like new chapters).
            const modeOf = p => (p.replace_episode_id ? (p.renew ? 'renew' : 'fix') : 'new');
            const labels = { fix: 'Re-translating (complaint fix)', renew: 'Re-translating (renewal)', new: 'Translating' };
            for (const mode of ['fix', 'renew', 'new']) {
                const group = fresh.filter(i => modeOf(i.job.payload) === mode);
                if (!group.length || isStopping()) continue;
                say('');
                log(`  ${c.cyan('✎')} ${labels[mode]} ${series}: ${group.map(i => i.chapter).join(', ')}…`);
                const started = Date.now();
                try {
                    await translateChapters(series, group.map(i => i.chapter), { fix: mode === 'fix' });
                    log(`  ${c.gray(`↳ Translated ${count(group.length, 'chapter')} in ${Math.round((Date.now() - started) / 1000)} s`)}`);
                } catch (error) {
                    for (const { job } of group) await fail(job, error);
                    items.splice(0, items.length, ...items.filter(i => !group.includes(i)));
                }
            }

            // The title is created with the first chapter; the rest of the batch joins it.
            // If creating it fails, the rest are kept too, without asking again.
            let contentId = null;
            let titleError = null;
            for (const { job, chapter } of items) {
                if (isStopping()) break;
                try {
                    if (lost.has(job.id)) throw new LostJobError('Lease lost while translating.');
                    ({ contentId, titleError } = await uploadJob(contentId && !job.content_id ? { ...job, content_id: contentId } : job, series, chapter, settings, { skipTitle: titleError }));
                    release(job);
                    done++;
                } catch (error) {
                    await fail(job, error);
                }
            }
        }
        return done;
    } finally {
        // Anything not reported yet (e.g. an unexpected error) goes back to the queue.
        for (const job of currentJobs) await fail(job, new Error('Batch stopped before this chapter finished.'));
        currentJobs = [];
        clearInterval(keepAlive);
        clearInterval(fixCheck);
        mt('POST', '/heartbeat', { worker: WORKER, info: { current: null } }, { waitOffline: false }).catch(() => {});
    }
}

// ------------------------------------------------------------- stopping

/** storage/worker.pid: this worker and its child processes, for `download --stop`. */
const PID_FILE = path.join(path.dirname(DIRS.downloads), 'worker.pid');

function writePidFile() {
    try {
        writeFileSync(PID_FILE, JSON.stringify({ pid: process.pid, children: childPids(), worker: WORKER, at: new Date().toISOString() }));
    } catch { /* not critical */ }
}

function removePidFile() {
    try {
        const saved = JSON.parse(readFileSync(PID_FILE, 'utf8'));
        if (saved.pid === process.pid) unlinkSync(PID_FILE);
    } catch { /* already gone */ }
}

/**
 * download --stop: ends the worker on this PC and everything it started,
 * from any terminal. Its current job goes back to the queue when its lease
 * runs out (or right away if the worker could still report it).
 */
export function stopLocalWorker() {
    let saved;
    try {
        saved = JSON.parse(readFileSync(PID_FILE, 'utf8'));
    } catch {
        say(c.gray('No worker is running on this PC (no storage/worker.pid).'));
        return;
    }
    for (const pid of [saved.pid, ...(saved.children || [])]) killTree(pid);
    try { unlinkSync(PID_FILE); } catch { /* fine */ }
    say(c.green(`Stopped worker "${saved.worker}" (process ${saved.pid}) and its child processes.`));
}

/**
 * Ctrl+C (or closing the window): stop now. Kill the translator and engine
 * process trees, hand the current job back to the queue, and exit. Waiting
 * for the job to finish isn't an option: with `npm run`, npm exits on the
 * first Ctrl+C and PowerShell takes the keyboard back, so a second Ctrl+C
 * would never reach this process.
 */
function installStopHandler() {
    let stopping = false;
    const stop = async signal => {
        if (stopping) return;
        stopping = true;
        say('');
        log(c.yellow(`Stopping now (${signal})…`));
        const jobs = [...currentJobs];
        // Cancel our downloads inside the engine, kill the translator and engine trees.
        await stopEverything();
        if (jobs.length) {
            // Back to the queue right away instead of after the lease expires.
            await Promise.race([
                Promise.all(jobs.map(job => mt('POST', `/jobs/${job.id}/fail`, { worker: WORKER, error: `Stopped on ${WORKER} (${signal}).` }, { waitOffline: false })
                    .then(() => log(c.gray(`  ↳ Job #${job.id} returned to the queue.`)))
                    .catch(() => {}))),
                sleep(4000),
            ]);
        }
        removePidFile();
        process.exit(130);
    };
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGBREAK', 'SIGHUP']) process.on(signal, () => stop(signal));
}

// ------------------------------------------------------------- commands

export async function workerStatus() {
    const { data } = await mt('GET', '/status', undefined, { waitOffline: false });
    const jobs = data.jobs || {};
    say(c.bold(c.cyan('▶ Montoon worker status')));
    say(`  ${data.settings.enabled ? c.green('Running') : c.yellow('Paused')} · plan every ${data.settings.plan_every_minutes} min · `
        + `${data.settings.new_titles_per_day} new titles/day (${data.picked_today} today) · first ${data.settings.first_chapters} chapters · storage ${data.storage}`);
    say(`  Jobs: ${c.yellow(jobs.queued || 0)} queued · ${c.cyan(jobs.running || 0)} running · ${c.green(jobs.done || 0)} done · ${c.red(jobs.failed || 0)} failed`);
    for (const w of data.workers) {
        const ago = Math.round((Date.now() - Date.parse(w.last_seen)) / 60000);
        say(`  ${ago <= 5 ? c.green('●') : c.gray('○')} ${c.bold(w.name)} ${c.gray(`last seen ${ago} min ago`)}`);
    }
}

export async function setWorkerEnabled(enabled) {
    await mt('PUT', '/settings', { enabled }, { waitOffline: false });
    say(enabled ? c.green('Workers resumed.') : c.yellow('Workers paused. They finish their current job, then wait.'));
}

/**
 * The titles a genre worker takes jobs for: Montoon titles in the genre, and
 * new titles a genre worker picked for it (not on Montoon yet, or created
 * with other genres by the metadata step).
 */
async function genreScope(genre) {
    const titles = await fetchMontoonTitles(montoonConfig());
    if (titles.length && !('genres' in titles[0])) {
        fail('The Montoon backend does not send title genres yet. Deploy it, then run this again.');
    }
    const picked = (await mt('GET', '/titles?decision=picked&limit=2000')).data;
    return {
        content_ids: titles.filter(t => titleHasGenre(t, genre.slug)).map(t => t.id),
        worker_title_ids: picked.filter(t => t.meta?.genre === genre.slug).map(t => t.id),
    };
}

/** download --fix-reports --dry-run: what the complaint check would queue, nothing else. */
export async function showFixes(opts) {
    montoonConfig();
    const genre = opts.genre ? await resolveGenre(opts.genre) : null;
    const stopEngine = await ensureServer();
    try {
        const result = await planFixes({ genre, dryRun: true });
        say('');
        say(c.bold(`${count(result.queued ?? 0, 'reported episode')} would be re-translated and replaced (of ${result.reported} with open complaints).`));
    } finally {
        stopEngine();
    }
}

export async function runWorker(opts) {
    montoonConfig(); // fails early without a token
    const genre = opts.genre ? await resolveGenre(opts.genre) : null;
    say(c.bold(c.cyan(`▶ Montoon worker "${WORKER}"`)) + (genre ? c.bold(c.magenta(` · ${genre.slug} only (${genre.name})`)) : '') + c.gray(` · files in ${DIRS.downloads}`));
    say(c.gray('  Ctrl+C stops it now (the current job goes back to the queue). From another terminal: download --stop'));

    installStopHandler();
    writePidFile();
    process.once('exit', removePidFile);

    const stopEngine = await ensureServer();
    writePidFile();
    let idle = false, paused = false, done = 0, lastRequestCheck = 0;
    let scope = null, scopeAt = 0;
    let newSinceFix = NEW_PER_FIX, warnedKind = false;
    const kindNote = opts.fixesOnly ? ' (complaint fixes only)' : opts.newOnly ? ' (new episodes only: no complaint fixes, no renewals)' : opts.noFixes ? ' (no complaint fixes)' : '';
    logEvent('worker', `${WORKER} started${genre ? ` (${genre.slug} only)` : ''}${opts.noPlan ? ' (jobs only, no planning)' : ''}${kindNote}`);
    try {
        if (opts.fixReports) {
            const result = await planFixes({ genre });
            log(c.bold(c.cyan(`▶ Complaints: ${count(result.queued ?? 0, 'reported episode')} queued for a fix, taking turns with new episodes.`)));
        }
        if (opts.growTitles) {
            const { settings } = (await mt('POST', '/heartbeat', { worker: WORKER, info: { platform: process.platform, done } })).data;
            const result = await planEpisodes(settings, { genre, growingOnly: true });
            log(c.bold(c.cyan(`▶ Growing titles: ${count(result.titles ?? 0, 'title')} with ${count(result.episodes ?? 0, 'episode')} queued ahead of the rest.`)));
            logEvent('plan', `Grow titles: ${count(result.titles ?? 0, 'title')}, ${count(result.episodes ?? 0, 'episode')} queued first`, { data: result });
        }
        for (;;) {
            if (isStopping()) break;
            const settings = (await mt('POST', '/heartbeat', { worker: WORKER, info: { platform: process.platform, done, genre: genre?.slug ?? null } })).data.settings;
            if (!settings.enabled) {
                if (!paused) log(c.yellow('⏸ Paused from the server. Waiting…'));
                paused = true;
                await sleep(60_000);
                continue;
            }
            if (paused) log(c.green('▶ Resumed.'));
            paused = false;

            let planned = false;
            if (!opts.noPlan) {
                planned = await maybePlan(settings, opts, genre).catch(error => (log(c.red(`✖ Planning failed: ${error.message}`)), false));
            }
            // Which titles' jobs to take; refreshed after a plan and every 10 minutes.
            if (genre && (planned || !scope || Date.now() - scopeAt >= 600_000)) {
                scope = await genreScope(genre);
                scopeAt = Date.now();
                if (planned || !idle) log(c.gray(`  ↳ Taking jobs of ${count(scope.content_ids.length, `Montoon ${genre.slug} title`)} and ${count(scope.worker_title_ids.length, 'new pick')}.`));
            }

            // Admin "Translate a title" requests: checked every 2 minutes, between jobs.
            if (Date.now() - lastRequestCheck >= 120_000) {
                lastRequestCheck = Date.now();
                await handleTitleRequests(settings).catch(error => log(c.red(`✖ Title requests failed: ${error.message}`)));
            }

            // Admin "send to engine": queued first, so this very claim can take it.
            await handleFixRequests().catch(error => log(c.red(`✖ Admin fix requests failed: ${error.message}`)));

            if (isStopping()) break;
            // Complaint fixes and everything else take turns (one fix claim per
            // NEW_PER_FIX new ones), so fixes never hold up new episodes.
            // --fixes-only / --no-fixes / --new-only: one kind.
            const fixTurn = newSinceFix >= NEW_PER_FIX;
            const kinds = opts.fixesOnly ? ['fixes'] : opts.newOnly ? ['new'] : opts.noFixes ? ['other'] : fixTurn ? ['fixes', 'other'] : ['other', 'fixes'];
            let jobs = [], kind = null;
            for (kind of kinds) {
                const fixMin = kind === 'fixes' ? { fix_min_priority: fixPriority(FIX_MIN_COMPLAINTS) } : {};
                jobs = (await mt('POST', '/jobs/claim', { worker: WORKER, limit: BATCH_CHAPTERS, ttl: JOB_TTL, kind, ...fixMin, ...(scope || {}) }).catch(error => {
                    if (kind === 'new' && /kind/i.test(error.message)) fail('montoon.mn cannot skip renewals yet. Deploy montoon_backend, then run --new-only again.');
                    throw error;
                })).data;
                if (jobs.length) break;
            }
            if (jobs.length) newSinceFix = kind === 'fixes' ? 0 : newSinceFix + 1;
            if ((kind === 'other' || kind === 'new') && !warnedKind && jobs.some(isComplaintFix)) {
                warnedKind = true;
                log(c.yellow('⚠ montoon.mn runs an older backend: complaint fixes still go first. Deploy montoon_backend to take turns with new episodes.'));
            }
            if (scope && jobs.some(j => !scope.content_ids.includes(j.content_id) && !scope.worker_title_ids.includes(j.worker_title_id))) {
                // An older server ignores the filter and hands out anything: give it all back.
                await Promise.all(jobs.map(job => mt('POST', `/jobs/${job.id}/fail`, { worker: WORKER, error: `Handed back: this server cannot claim ${genre.slug} jobs only.` }).catch(() => {})));
                fail(`The Montoon backend cannot claim ${genre.slug} jobs only yet. Deploy it, then run this again.`);
            }
            if (!jobs.length) {
                if (opts.once) break;
                if (!idle) log(c.gray(`${genre ? `No ${genre.slug} jobs queued` : 'Queue is empty'}. Checking again every minute…`));
                idle = true;
                // A minute between claims, but admin "send to engine" requests are checked every 15 s.
                for (let i = 0; i < 4 && !isStopping(); i++) {
                    await sleep(15_000);
                    if (await handleFixRequests().catch(() => 0)) break;
                }
                continue;
            }
            idle = false;
            done += await processBatch(jobs, settings);
        }
    } finally {
        stopEngine();
        logEvent('worker', `${WORKER} stopped after ${count(done, 'chapter')} this session`);
        await flushEvents().catch(() => {});
    }
    log(c.bold(`Stopped. ${count(done, 'chapter')} done this session.`));
}

// ------------------------------------------------------ one title, all of it

/** Priority of download --translate jobs: above admin requests (200) and everything the planner queues. */
const TRANSLATE_PRIORITY = 300;
/** Priority of download --renew jobs: after new episodes (6–100) and new titles (60), so readers' next episodes come first. */
const RENEW_PRIORITY = 40;

/**
 * The Montoon title a query names: its ID, or exactly its English or
 * Mongolian name. null when there is none; fails when several share the name.
 */
function montoonTitleFor(query, titles) {
    if (/^\d+$/.test(query)) {
        return titles.find(t => String(t.id) === query) || fail(`There is no Montoon title #${query}.`);
    }
    if (/^https?:\/\//i.test(query)) return null;
    const wanted = normalize(query);
    const exact = titles.filter(t => normalize(t.title) === wanted || normalize(t.title_mn) === wanted);
    if (exact.length > 1) {
        fail(`Several Montoon titles are called "${query}": ${exact.map(t => `#${t.id} ${t.title || t.title_mn}`).join(' · ')}. Pass the ID instead.`);
    }
    return exact[0] || null;
}

/**
 * Where one title's chapters come from and which of them to translate:
 * everything after Montoon's last episode for a title Montoon has (found the
 * same way as the episode check, saved links included), or every chapter of
 * a new one.
 */
async function titleToTranslate(query) {
    const titles = await fetchMontoonTitles(montoonConfig(), '?renewed=all');
    // `genres` in the feed came with the server's one-title claim: without it,
    // claiming would hand out other titles' jobs.
    if (titles.length && !('genres' in titles[0])) {
        fail('montoon.mn runs an older backend that cannot claim one title\'s jobs. Deploy montoon_backend (0f93ef0 or newer), then run this again.');
    }
    let existing = montoonTitleFor(query, titles);

    if (existing && existing.latest_episode !== null) {
        if (!existing.translation_renewed) {
            fail(`"${existing.title || existing.title_mn}" (#${existing.id}) is an old translation; new episodes aren't added to those.`);
        }
        let found = null;
        const read = await syncMontoon({
            onlyId: existing.id,
            from: EPISODE_SITES,
            format: 'images',
            dryRun: true,
            onChecked: checked => { found = checked; },
        }, DIRS.downloads);
        await reportSources(read.sourceChecks);
        if (!found) fail(`Couldn't read "${existing.title || existing.title_mn}" on ${EPISODE_SITES}. Link it with: download --montoon --link ${existing.id} <series url>`);
        return { site: found.site, url: found.url, title: existing.title || existing.title_mn, chapters: found.chapters, contentId: existing.id, workerTitleId: null };
    }

    say(c.cyan(`▶ Looking for "${query}" on ${EPISODE_SITES.replace(/,/g, ', ')}…`));
    const found = await resolveTitleRequest(query);
    if (!found.site) {
        fail(found.reason || `No exact title match for "${query}".`
            + (found.candidates?.length ? ` Closest: ${found.candidates.slice(0, 6).join(' · ')}.` : '')
            + ' Pass the series link instead.');
    }
    say(c.green(`  ✓ "${found.title}" on ${found.site.title}: ${count(found.chapters.length, 'chapter')}`) + c.gray(` → ${found.url}`));
    existing ||= titles.find(t => normalize(t.title) === normalize(found.title) || normalize(t.title_mn) === normalize(found.title));
    if (existing) {
        const have = existing.latest_episode;
        say(c.gray(`  ↳ Already on Montoon as #${existing.id} (${have === null ? 'no episodes yet' : `up to episode ${have}`}).`));
        return {
            site: found.site, url: found.url, title: existing.title || found.title,
            chapters: have === null ? found.chapters : found.chapters.filter(ch => ch.number > have),
            contentId: existing.id, workerTitleId: null,
        };
    }
    say(c.gray('  ↳ Not on Montoon yet: added as a new title with its first translated chapter.'));
    return { site: found.site, url: found.url, title: found.title, chapters: found.chapters, contentId: null, workerTitleId: null, isNew: true };
}

/**
 * download --translate "<title, Montoon ID or series link>"
 *
 * Translates one title up to its newest chapter and nothing else: no
 * planning, no other titles. Its chapters go into the shared queue as normal
 * jobs (so the admin page shows them and uploads are scheduled as usual),
 * and this worker claims only those. Other workers may help with them.
 */
export async function translateTitle(opts) {
    const query = String(opts.translate || '').trim();
    if (!query) fail('Usage: download --translate "<title, Montoon ID or series link>"');
    montoonConfig();

    installStopHandler();
    writePidFile();
    process.once('exit', removePidFile);
    const stopEngine = await ensureServer();
    writePidFile();
    let done = 0;
    try {
        const { settings } = (await mt('POST', '/heartbeat', { worker: WORKER, info: { platform: process.platform, done } })).data;
        const target = await titleToTranslate(query);

        let chapters = target.chapters;
        if (opts.range) {
            const [from, to] = opts.range;
            chapters = chapters.filter(ch => ch.number >= Math.min(from, to) && ch.number <= Math.max(from, to));
        }
        say('');
        if (!chapters.length) {
            say(opts.range
                ? c.yellow(`■ None of the ${count(target.chapters.length, 'chapter')} still to translate (${describeNumbers(target.chapters.map(ch => ch.number))}) is in that range.`)
                : c.green(`✓ "${target.title}" has nothing to translate: Montoon is up to date.`));
            return;
        }
        say(c.bold(c.cyan(`▶ ${target.title}: ${count(chapters.length, 'chapter')} to translate (${describeNumbers(chapters.map(ch => ch.number))}) from ${target.site.title}`)));
        if (opts.dryRun) {
            say(c.gray('  Dry run: nothing queued.'));
            return;
        }

        if (target.isNew) {
            // Picked, so the worker creates it on Montoon with its first upload.
            target.workerTitleId = (await mt('POST', '/titles', {
                items: [{
                    source_id: target.site.id,
                    series_url: target.url,
                    title: target.title,
                    origin: 'admin',
                    decision: 'picked',
                    reason: `download --translate on ${WORKER}`,
                    meta: { chapters: target.chapters.length, newest: target.chapters.at(-1)?.number },
                }],
            })).data[0].id;
        }

        const jobs = chapters.map(chapter => chapterJob({
            site: target.site, url: target.url, chapter, title: target.title,
            contentId: target.contentId, workerTitleId: target.workerTitleId,
            priority: TRANSLATE_PRIORITY, reason: 'translate title',
        }));
        const queued = await queueJobs(jobs);
        say(c.gray(`  ↳ ${queued.created} jobs queued${queued.existing ? `, ${queued.existing} were already in the queue (moved to the front if still waiting)` : ''}.`));
        logEvent('note', `${WORKER}: translating "${target.title}" (${count(chapters.length, 'chapter')}) with download --translate`, {
            data: { source_id: target.site.id, url: target.url, content_id: target.contentId },
        });

        done += await workOnKeys(new Set(jobs.map(j => j.key)), settings);
    } finally {
        stopEngine();
        await flushEvents().catch(() => {});
    }
    say('');
    log(c.bold(`Done: ${count(done, 'chapter')} translated and uploaded on this PC.`));
    say(c.gray('  Chapters that failed, or that another worker is still on, stay in the queue and any worker retries them. See download --work --status.'));
}

/** Claims and processes only these jobs (one title's), until none is left. Returns chapters done. */
async function workOnKeys(keys, settings) {
    let done = 0;
    for (;;) {
        if (isStopping()) break;
        const claimed = (await mt('POST', '/jobs/claim', { worker: WORKER, limit: BATCH_CHAPTERS, ttl: JOB_TTL, keys: [...keys] })).data;
        if (claimed.some(job => !keys.has(job.key))) {
            // An older server ignores `keys` and hands out anything: give it all back.
            await Promise.all(claimed.map(job => mt('POST', `/jobs/${job.id}/fail`, { worker: WORKER, error: 'Handed back: this server cannot claim one title\'s jobs.' }).catch(() => {})));
            fail('The Montoon backend cannot claim one title\'s jobs yet. Deploy it, then run this again (the jobs stay queued for every worker meanwhile).');
        }
        if (!claimed.length) break;
        done += await processBatch(claimed, settings);
    }
    return done;
}

// ------------------------------------------------- renew an old translation

/**
 * download --renew "<title or Montoon ID>"
 *
 * Re-translates every episode of a Montoon title that this engine didn't
 * make (Montoon records the engine per episode) and replaces its pages in
 * place: release state, access and price stay; the new pages are live at
 * once and the old ones are deleted. When no old episode is left, Montoon
 * marks the title as a renewed translation. The jobs go into the shared
 * queue (priority RENEW_PRIORITY, after new episodes), this worker works on
 * them right away, and other workers help when they have nothing more urgent.
 */
export async function renewTitle(opts) {
    const query = String(opts.renew || '').trim();
    if (!query) fail('Usage: download --renew "<title or Montoon ID>"');
    montoonConfig();

    installStopHandler();
    writePidFile();
    process.once('exit', removePidFile);
    const stopEngine = await ensureServer();
    writePidFile();
    let done = 0;
    try {
        const { settings } = (await mt('POST', '/heartbeat', { worker: WORKER, info: { platform: process.platform, done } })).data;
        const titles = await fetchMontoonTitles(montoonConfig(), '?renewed=all');
        const title = montoonTitleFor(query, titles) || fail(`No Montoon title is called "${query}". Use its exact name or its Montoon ID.`);
        const name = title.title || title.title_mn;

        let info;
        try {
            info = (await mt('GET', `/contents/${title.id}/episodes`, undefined, { waitOffline: false })).data;
        } catch (error) {
            if (/could not be found|is not available|HTTP 404/i.test(error.message)) {
                fail('montoon.mn runs an older backend that doesn\'t record which engine made each episode. Deploy montoon_backend and run its migrations, then run this again.');
            }
            throw error;
        }
        let old = info.episodes.filter(e => e.translation_engine !== info.engine);
        say(c.bold(c.cyan(`▶ ${name} (Montoon #${title.id}${title.translation_renewed ? '' : ', old translation'}): ${count(info.episodes.length, 'episode')}, `
            + `${count(info.episodes.length - old.length, 'episode')} already from this engine, ${count(old.length, 'old episode')}`)));
        if (opts.range) {
            const [from, to] = opts.range;
            old = old.filter(e => e.episode_number >= Math.min(from, to) && e.episode_number <= Math.max(from, to));
        }
        if (!old.length) {
            say(c.green(opts.range ? '✓ No old episodes in that range.' : '✓ Nothing to renew: every episode is from this engine.'));
            return;
        }
        const byNumber = new Map(old.map(e => [Number(e.episode_number), e]));
        say(c.gray(`  ↳ To renew: episode ${describeNumbers([...byNumber.keys()])}`));

        const keys = new Set();
        const totals = await syncMontoon({
            onlyId: title.id,
            includeOld: true,
            from: EPISODE_SITES,
            format: 'images',
            dryRun: Boolean(opts.dryRun),
            wanted: () => new Set(byNumber.keys()),
            wantedLabel: 'old',
            enqueue: ({ site, url, chapters }) => {
                const jobs = chapters.map(chapter => {
                    const episode = byNumber.get(chapter.number);
                    const job = chapterJob({ site, url, chapter, title: name, contentId: title.id, priority: RENEW_PRIORITY, reason: 'renewal' });
                    // Its own key: the chapter's original job (if any) is long done.
                    job.key = `renew:${episode.episode_id}`;
                    job.payload.replace_episode_id = episode.episode_id;
                    job.payload.renew = true;
                    keys.add(job.key);
                    return job;
                });
                return queueJobs(jobs);
            },
        }, DIRS.downloads);
        if (opts.dryRun) {
            say(c.gray('  Dry run: nothing queued.'));
            return;
        }
        if (!keys.size) {
            if (totals.notFoundTitles.length || totals.failedTitles.length) {
                fail(`Couldn't read "${name}" on ${EPISODE_SITES}. Link it with: download --montoon --link ${title.id} <series url>`);
            }
            say(c.yellow('■ None of the old episodes is on the source site, so nothing was queued.'));
            return;
        }
        logEvent('note', `${WORKER}: renewing "${name}" (${count(keys.size, 'old episode')}) with download --renew`, {
            data: { content_id: title.id, episodes: keys.size },
        });
        say(c.gray('  ↳ Working on them here now; failed ones stay in the queue for any worker (or Retry in admin).'));
        done += await workOnKeys(keys, settings);
    } finally {
        stopEngine();
        await flushEvents().catch(() => {});
    }
    say('');
    log(c.bold(`Done: ${count(done, 'episode')} renewed on this PC.`));
}

// ------------------------------------------- renew every title's free episodes

/** download --renew-free jobs: after new episodes (6–100) and new titles (60); most-read titles first (30–39). */
const FREE_RENEW_PRIORITY = 30;

/**
 * download --renew-free [--first 3] [--include-old] [--limit N] [--dry-run]
 *
 * The first episodes are the free ones every new reader starts with. For
 * every renewed comic (and, with --include-old, titles still on an old
 * translation too) this finds which of its first [--first] (3) episodes this
 * engine didn't make, re-translates them from their source site and replaces
 * their pages in place, like --renew does for one title: live at once, no
 * Fix Review. Episodes already from this engine are skipped, so running it
 * again only picks up what's left. Most-read titles go first; the jobs share
 * the queue (other workers help when nothing more urgent is waiting), so it
 * can run overnight.
 */
export async function renewFreeEpisodes(opts) {
    const first = opts.first === undefined ? 3 : Number(opts.first);
    if (!Number.isInteger(first) || first < 1 || first > 20) fail('--first takes a number from 1 to 20.');
    montoonConfig();

    installStopHandler();
    writePidFile();
    process.once('exit', removePidFile);
    const stopEngine = await ensureServer();
    writePidFile();
    let done = 0;
    try {
        const { settings } = (await mt('POST', '/heartbeat', { worker: WORKER, info: { platform: process.platform, done } })).data;
        let titles = await fetchMontoonTitles(montoonConfig(), '?renewed=all');
        if (!opts.includeOld) titles = titles.filter(t => t.translation_renewed);
        // Most-read first: their free episodes are what most new readers see.
        titles.sort((a, b) => (readsOf(b) ?? 0) - (readsOf(a) ?? 0));
        if (opts.limit) titles = titles.slice(0, opts.limit);
        const maxReads = Math.max(0, ...titles.map(readsOf).filter(v => v !== null));
        say(c.bold(c.cyan(`▶ Free episodes (first ${first}) of ${count(titles.length, opts.includeOld ? 'comic' : 'renewed comic')}: checking which ones this engine didn't make…`)));

        // Which of each title's first episodes are old.
        const wantedBy = new Map(); // content id → Map(episode number → episode)
        let fromThisEngine = 0;
        for (const [index, t] of titles.entries()) {
            if (isStopping()) return;
            status(c.gray(`  ↳ ${index + 1}/${titles.length} ${t.title || t.title_mn}…`));
            let info;
            try {
                info = (await mt('GET', `/contents/${t.id}/episodes`, undefined, { waitOffline: false })).data;
            } catch (error) {
                if (/could not be found|is not available|HTTP 404/i.test(error.message) && index === 0) {
                    fail('montoon.mn runs an older backend that doesn\'t record which engine made each episode. Deploy montoon_backend and run its migrations, then run this again.');
                }
                say(c.yellow(`  ⚠ ${t.title || t.title_mn}: couldn't read its episodes (${error.message}). Skipped.`));
                continue;
            }
            const firstEpisodes = info.episodes.slice(0, first); // ordered by number
            const old = firstEpisodes.filter(e => e.translation_engine !== info.engine);
            fromThisEngine += firstEpisodes.length - old.length;
            if (old.length) wantedBy.set(t.id, new Map(old.map(e => [Number(e.episode_number), e])));
        }
        const total = [...wantedBy.values()].reduce((n, m) => n + m.size, 0);
        say(`  ${c.bold(count(total, 'old free episode'))} in ${count(wantedBy.size, 'title')} to renew · ${count(fromThisEngine, 'episode')} already from this engine.`);
        if (!total) {
            say(c.green('✓ Every free episode is from this engine.'));
            return;
        }
        if (opts.dryRun) {
            for (const t of titles.filter(t => wantedBy.has(t.id)).slice(0, 30)) {
                say(c.gray(`    ${t.title || t.title_mn} (#${t.id}): episode ${describeNumbers([...wantedBy.get(t.id).keys()])}`));
            }
            if (wantedBy.size > 30) say(c.gray(`    …and ${wantedBy.size - 30} more titles.`));
            say(c.gray('  Dry run: nothing queued.'));
            return;
        }

        const keys = new Set();
        const totals = await syncMontoon({
            includeOld: true,
            from: EPISODE_SITES,
            format: 'images',
            filter: { test: t => wantedBy.has(t.id), label: 'with old free episodes' },
            wanted: t => new Set(wantedBy.get(t.id)?.keys() ?? []),
            wantedLabel: 'old',
            enqueue: ({ title, site, url, chapters }) => {
                const reads = readsOf(title);
                const priority = FREE_RENEW_PRIORITY + (reads === null || maxReads === 0 ? 0 : Math.round(9 * Math.sqrt(reads / maxReads)));
                const jobs = chapters.map(chapter => {
                    const episode = wantedBy.get(title.id).get(chapter.number);
                    const job = chapterJob({ site, url, chapter, title: title.title || title.title_mn, contentId: title.id, priority, reason: 'free episode renewal' });
                    job.key = `renew:${episode.episode_id}`; // same key as --renew: never queued twice
                    job.payload.replace_episode_id = episode.episode_id;
                    job.payload.renew = true;
                    keys.add(job.key);
                    return job;
                });
                return queueJobs(jobs);
            },
        }, DIRS.downloads);
        if (!keys.size) {
            say(c.yellow('■ None of the old free episodes is on a source site, so nothing was queued.'));
            return;
        }
        if (totals.notFoundTitles.length) say(c.yellow(`  ⚠ Not on ${EPISODE_SITES} (keep their old translation): ${totals.notFoundTitles.slice(0, 10).join(', ')}${totals.notFoundTitles.length > 10 ? ` and ${totals.notFoundTitles.length - 10} more` : ''}`));
        logEvent('note', `${WORKER}: renewing the free episodes of ${count(wantedBy.size, 'title')} (${count(keys.size, 'episode')}) with download --renew-free`, {
            data: { titles: wantedBy.size, episodes: keys.size, first },
        });
        say(c.gray('  ↳ Working on them here now, most-read titles first; failed ones stay in the queue for any worker (or Retry in admin).'));
        done += await workOnKeys(keys, settings);
    } finally {
        stopEngine();
        await flushEvents().catch(() => {});
    }
    say('');
    log(c.bold(`Done: ${count(done, 'free episode')} renewed on this PC.`));
}
