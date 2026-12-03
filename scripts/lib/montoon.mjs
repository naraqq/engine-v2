/**
 * download --montoon
 *
 * Asks montoon.mn which comics it carries (renewed translations only) and the last episode it has of
 * each, finds every title on the source site (Asura Scans by default), and
 * downloads only the chapters newer than Montoon's last episode.
 *
 * Title → source links are kept in storage/montoon-links.json: matched
 * automatically on an exact title match, or set by hand with --link.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { ROOT, api, c, chapterNumber, describeNumbers, ensureServer, fail, follow, normalize, say, sleep, status } from './cli.mjs';
import { findByOtherNames, isLatin as isLatinName, recentlyMissed, rememberMiss } from './aliases.mjs';
import { workerName } from './montoon-api.mjs';

/** This PC's links (found automatically or set with --link). */
const LINKS_FILE = path.join(ROOT, 'storage', 'montoon-links.json');
/**
 * Links kept in git, so every worker PC has them: titles whose name on the
 * episode site differs from Montoon's. Same shape; this PC's own file wins.
 */
const SHARED_LINKS_FILE = path.join(ROOT, 'scripts', 'montoon-links.json');

function readJson(file) {
    try {
        return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
    } catch {
        fail(`${file} is not valid JSON. Fix or delete it.`);
    }
}

function loadLinks() {
    return { ...readJson(SHARED_LINKS_FILE), ...readJson(LINKS_FILE) };
}

/** Saves this PC's links (shared ones stay in the shared file). */
function saveLinks(links) {
    const shared = readJson(SHARED_LINKS_FILE);
    const own = Object.fromEntries(Object.entries(links)
        .filter(([id, link]) => JSON.stringify(shared[id]) !== JSON.stringify(link)));
    mkdirSync(path.dirname(LINKS_FILE), { recursive: true });
    writeFileSync(LINKS_FILE, JSON.stringify(own, null, 2) + '\n');
}

export function montoonConfig() {
    const base = (process.env.MONTOON_API_URL || 'https://montoon.mn/api').replace(/\/$/, '');
    const token = process.env.MONTOON_SYNC_TOKEN || '';
    if (!token) {
        fail('MONTOON_SYNC_TOKEN is not set. Add it to engine-v2/.env (same value as on the Montoon server).');
    }
    return { base, token, host: new URL(base).host };
}

/** [query] e.g. "?renewed=all" for every title, old translations included. */
export async function fetchMontoonTitles({ base, token }, query = '') {
    let response;
    // The sync routes allow 30 requests a minute per IP; a busy minute (many
    // worker calls from this network) answers 429. Wait it out, a few times.
    for (let attempt = 1; ; attempt++) {
        try {
            response = await fetch(`${base}/v2/sync/titles${query}`, {
                headers: { 'X-Sync-Token': token, Accept: 'application/json' },
                signal: AbortSignal.timeout(30_000),
            });
        } catch (error) {
            fail(`Could not reach ${base} (${error.cause?.message || error.message}).`);
        }
        if (response.status !== 429 || attempt >= 4) break;
        const wait = Math.min(120, Math.max(5, Number(response.headers.get('retry-after')) || 60));
        console.error(`⚠ Montoon is rate-limiting this PC (too many requests this minute). Retrying in ${wait} s…`);
        await new Promise(resolve => setTimeout(resolve, wait * 1000));
    }
    // Unknown routes fall through to the website, which answers 200 with HTML.
    const isJson = (response.headers.get('content-type') || '').includes('json');
    if (response.status === 404 || !isJson) fail(`${base}/v2/sync/titles does not exist yet. Deploy the backend first.`);
    const payload = await response.json().catch(() => ({}));
    if (response.status === 503) fail('Sync is not configured on the Montoon server. Set MONTOON_SYNC_TOKEN there.');
    if (response.status === 401) fail('Montoon rejected the sync token. Check MONTOON_SYNC_TOKEN matches the server.');
    if (!response.ok || !payload.success) fail(payload.message || `Montoon answered HTTP ${response.status}.`);
    return payload.data;
}

/**
 * Exact title matches only: a wrong guess would download the wrong series.
 * A site can list the same name twice (re-uploads); the caller tries each.
 */
export async function findOnSource(source, title) {
    const wanted = normalize(title);
    // Some site searches (manga18fx) return nothing when the query has an
    // apostrophe or hyphen ("Duke's", "Auto-Hunting"). Try the title as is,
    // then without punctuation, then its first words. Only an exact title
    // match counts, so a looser query can't pick the wrong series.
    const plain = title.replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
    const queries = [...new Set([title, plain, plain.split(' ').slice(0, 3).join(' ')])].filter(q => q.length >= 3);
    let first = null;
    for (const query of queries) {
        const results = await api('GET', `/api/v1/sources/${source.id}/search?q=${encodeURIComponent(query)}&limit=50`);
        first ??= results.length ? results : null;
        const matches = results.filter(r => normalize(r.title) === wanted);
        if (matches.length) return { matches, candidates: [] };
    }
    return { matches: [], candidates: (first ?? []).slice(0, 3).map(r => r.title) };
}

/**
 * Tells Montoon where [t]'s episodes are (and its other names), so every
 * worker PC uses the same source. Best effort: an older backend just
 * doesn't have the endpoint yet.
 */
async function saveSource(t, { url, site, title, how, names = [], mangaupdatesId = null }) {
    try {
        const { base, token } = montoonConfig();
        await fetch(`${base}/v2/sync/titles/${t.id}/source`, {
            method: 'POST',
            headers: { 'X-Sync-Token': token, 'content-type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify({
                worker: workerName(), url, site: site?.id || null, title, how,
                names: names.slice(0, 40), mangaupdates_id: mangaupdatesId,
            }),
            signal: AbortSignal.timeout(20_000),
        });
    } catch { /* the local link still works on this PC */ }
}

/** --link <montoon id> <url> and --unlink <montoon id>. */
export function editLinks(opts) {
    const links = loadLinks();
    if (opts.unlink) {
        delete links[opts.unlink];
        saveLinks(links);
        say(`Removed the link for Montoon title ${opts.unlink}. The next sync searches for it again.`);
        return;
    }
    const url = opts.query;
    if (!/^https?:\/\//.test(url)) fail('Usage: download --montoon --link <montoon id> <series url>');
    if (!/^\d+$/.test(opts.link)) fail('The Montoon title ID is a number, shown in brackets in the sync output.');
    links[opts.link] = { url, how: 'manual', linkedAt: new Date().toISOString() };
    saveLinks(links);
    say(`Linked Montoon title ${opts.link} to ${url}`);
}

const count = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`;

// Older domains a website has used; links there still belong to it.
const FORMER_HOSTS = { asurascans: ['asuracomic.net', 'asura.gg', 'asuratoon.com'] };
const bareHost = url => {
    try {
        return new URL(url).hostname.replace(/^www\./, '');
    } catch {
        return null;
    }
};

/**
 * The episode sites, by host name. Montoon's metadata links often point at
 * where a title's details came from (wikis, MangaDex, Reddit…), not where
 * its episodes come from, so only links to these sites are followed.
 */
function episodeSitesByHost(sites) {
    const byHost = new Map();
    for (const site of sites) {
        byHost.set(bareHost(site.url), site);
        for (const former of FORMER_HOSTS[site.id] || []) byHost.set(former, site);
    }
    return byHost;
}

/**
 * The series link on the website's current address: old domains moved over,
 * trailing slash and any chapter part dropped (Montoon sometimes stores a
 * chapter link, e.g. …/milf-exchange-plan-raw/chapter-46).
 */
const seriesUrl = (url, source) => {
    const u = new URL(url);
    const path = u.pathname
        .replace(/\/+$/, '')
        .replace(/\/chapter[-_/][^/]*$/i, '')
        .replace(/\/+$/, '');
    return new URL(path + u.search, source.url).href;
};

/** Search results carry the site's own ID; Madara sites use JSON {slug}. */
export function resultUrl(id, site) {
    let path = id;
    if (id.startsWith('{')) {
        try {
            path = JSON.parse(id).slug || id;
        } catch { /* not JSON after all */ }
    }
    return new URL(path, site.url).href;
}

export async function syncMontoon(opts, outDir) {
    const config = montoonConfig();

    say(c.bold(c.cyan(`▶ Fetching titles from ${config.host}…`)));
    // includeOld (download --renew): old translations too, to replace their episodes.
    let titles = await fetchMontoonTitles(config, opts.includeOld ? '?renewed=all' : '');
    // Old (v1) translations are being taken down: only renewed ones get new
    // episodes. The server already filters; this also covers an older server.
    if (titles.length && !('translation_renewed' in titles[0])) {
        fail('The Montoon server is running an older sync endpoint that cannot tell renewed translations apart. Deploy the backend, then run this again.');
    }
    if (!opts.includeOld) {
        const dropped = titles.filter(t => !t.translation_renewed).length;
        titles = titles.filter(t => t.translation_renewed);
        say(`  ${c.bold(titles.length)} comics with a renewed translation.${dropped ? c.gray(` ${dropped} old translations skipped.`) : ''}`);
    }
    if (opts.onlyId !== undefined) {
        titles = titles.filter(t => String(t.id) === String(opts.onlyId));
    } else if (opts.only) {
        const needle = normalize(opts.only);
        titles = titles.filter(t => String(t.id) === opts.only
            || normalize(t.title).includes(needle)
            || normalize(t.title_mn).includes(needle));
        say(`  ${c.bold(titles.length)} match "${opts.only}".`);
    }
    if (opts.filter) {
        titles = titles.filter(opts.filter.test);
        say(`  ${c.bold(titles.length)} ${opts.filter.label}.`);
    }
    if (!titles.length) return { updated: 0, pending: 0, notFound: 0, failed: 0, notFoundTitles: [], failedTitles: [], sourceChecks: [] };

    const stopServer = await ensureServer();
    const totals = { withNew: 0, skipped: 0, upToDate: 0, updated: 0, chapters: 0, notFound: 0, empty: 0, failed: 0, pending: 0 };
    const perSite = new Map(); // site title -> titles checked there
    const unmatched = [];
    const broken = [];
    // What each title's source said, for Montoon's reader-facing status
    // (POST /v2/worker/source-checks): found (+ newest chapter there),
    // not_found, or failed. A successful read wins over a later error.
    const sourceChecks = new Map();
    const mark = (t, state, extra = {}) => {
        if (sourceChecks.get(t.id)?.state === 'found' && state !== 'found') return;
        sourceChecks.set(t.id, { content_id: t.id, state, ...extra });
    };

    try {
        // Titles without a usable link are looked up on these, in order.
        const searchSites = [];
        for (const id of String(opts.from).split(',').map(s => s.trim()).filter(Boolean)) {
            searchSites.push(await api('GET', `/api/v1/sources/${encodeURIComponent(id)}`)
                .catch(() => fail(`Unknown website "${id}".`)));
        }
        const searchNames = searchSites.map(s => s.title).join(' or ');
        const sitesByHost = episodeSitesByHost(searchSites);
        // A link you saved may point at any website the engine supports, not
        // only the ones searched by title. Loaded once, on first need.
        let everySite = null;
        const anySiteByHost = async host => {
            if (sitesByHost.has(host)) return sitesByHost.get(host);
            if (!everySite) {
                const all = [];
                for (let page = 1; page < 100; page++) {
                    const rows = await api('GET', `/api/v1/sources?limit=100&page=${page}`).catch(() => []);
                    all.push(...(Array.isArray(rows) ? rows : []));
                    if (!Array.isArray(rows) || rows.length < 100) break;
                }
                everySite = episodeSitesByHost(all.filter(s => s?.url));
            }
            return everySite.get(host) || null;
        };
        const notes = [
            opts.dryRun ? 'dry run: nothing is downloaded' : null,
            opts.limit ? `cap: ${count(opts.limit, 'title')} with new episodes` : null,
        ].filter(Boolean);
        say(c.bold(c.cyan('▶ Checking each title on its own website')) + (notes.length ? c.gray(` (${notes.join(', ')})`) : ''));
        const links = loadLinks();

        for (const [index, t] of titles.entries()) {
            // The cap counts titles that had new episodes, not titles checked.
            if (opts.limit && totals.withNew >= opts.limit) {
                totals.skipped = titles.length - index;
                say('');
                say(c.yellow(`■ Reached the cap of ${count(opts.limit, 'title')}. ${count(totals.skipped, 'title')} not checked this run.`));
                break;
            }
            const name = t.title || t.title_mn;
            const have = t.latest_episode;
            say('');
            say(`${c.gray(`[${index + 1}/${titles.length}]`)} ${c.bold(name)}  ${c.gray(`(Montoon #${t.id}, ${have === null ? 'no episodes yet' : `up to episode ${have}`})`)}`);

            try {
                if (have === null) {
                    say(c.gray('  – Skipped: no episodes on Montoon yet, so there is nothing to continue from.'));
                    totals.empty++;
                    continue;
                }

                /**
                 * Chapter list of a series page; never throws. Errors that look
                 * temporary (Cloudflare, timeouts) are retried, and if they
                 * persist the result is marked `transient`, so the title counts
                 * as failed this round instead of "not found", and its link is kept.
                 */
                const tryRead = async ({ url, site }) => {
                    let last = null;
                    for (let attempt = 1; attempt <= 3; attempt++) {
                        status(c.gray(`  ↳ Reading the chapter list on ${site.title}…${attempt > 1 ? ` (try ${attempt}/3)` : ''}`));
                        try {
                            const chapters = await api('GET', `/api/v1/sources/${site.id}/manga/${encodeURIComponent(url)}/chapters`);
                            if (chapters.length || attempt === 3) return { chapters, problem: null, transient: false };
                            last = { chapters: [], problem: null, transient: false };
                        } catch (error) {
                            // Madara sites fail this way when the series page redirects away.
                            if (/is not valid JSON/.test(error.message)) {
                                return { chapters: [], problem: 'its page no longer opens (removed or redirected)', transient: false };
                            }
                            last = { chapters: [], problem: error.message, transient: true };
                        }
                        await sleep(5000 * attempt);
                    }
                    return last;
                };

                /**
                 * Title search on each site in turn. A match only counts if its
                 * page has chapters: search lists can include removed series.
                 */
                const searchAndLink = async () => {
                    const closest = [];
                    const problems = [];
                    // Montoon's own other names (original/alternative titles) count as the title.
                    const ownNames = [name, ...(t.names || [])]
                        .filter((n, i, all) => isLatinName(n) && all.findIndex(m => normalize(m) === normalize(n)) === i)
                        .slice(0, 4);
                    for (const site of searchSites) for (const query of ownNames) {
                        status(c.gray(`  ↳ Searching ${site.title} for "${query}"…`));
                        const { matches, candidates } = await findOnSource(site, query)
                            .catch(error => (problems.push(`${site.title} search: ${error.message}`), { matches: [], candidates: [] }));
                        if (!matches.length && query === name) closest.push(...candidates);
                        for (const match of matches) {
                            const found = resultUrl(match.id, site);
                            const read = await tryRead({ url: found, site });
                            if (read.transient) problems.push(`${site.title}: ${read.problem}`);
                            if (!read.chapters.length) {
                                say(c.yellow(`  ↳ "${match.title}" is listed on ${site.title}, but ${read.problem || 'its page has no chapters'}.`));
                                continue;
                            }
                            links[t.id] = { url: found, title: match.title, how: 'auto', linkedAt: new Date().toISOString() };
                            saveLinks(links);
                            say(`  ${c.green(`✓ Found "${match.title}" on ${site.title}`)} ${c.gray(`→ ${found}`)}`);
                            if (query !== name) await saveSource(t, { url: found, site, title: match.title, how: 'alias' });
                            return { url: found, site, chapters: read.chapters };
                        }
                    }

                    // Other names from MangaUpdates (Plaything = "A Sense of Amusement").
                    // A title that wasn't found keeps that answer for a few days,
                    // so every plan doesn't search all sites under every name.
                    if (!problems.length && !recentlyMissed(t.id)) {
                        const other = await findByOtherNames({
                            names: [name, ...(t.names || [])],
                            cover: t.cover || null,
                            minNewest: have ?? 0,
                            tried: ownNames,
                            sites: searchSites,
                            read: async (site, url) => (await tryRead({ url, site })).chapters.map(ch => ({ ...ch, number: chapterNumber(ch) })),
                            search: async (site, query) => (await findOnSource(site, query)).matches,
                            toUrl: (match, site) => resultUrl(match.id, site),
                            say,
                        }).catch(error => (say(c.gray(`  ↳ Other-name search failed: ${error.message}`)), null));
                        if (other?.url) {
                            links[t.id] = { url: other.url, title: other.title, how: 'alias', linkedAt: new Date().toISOString() };
                            saveLinks(links);
                            say(`  ${c.green(`✓ Found as "${other.title}" on ${other.site.title}`)} ${c.gray(`(${other.proof}) → ${other.url}`)}`);
                            await saveSource(t, { url: other.url, site: other.site, title: other.title, how: 'alias', names: other.names, mangaupdatesId: other.mangaupdatesId });
                            return { url: other.url, site: other.site, chapters: other.chapters };
                        }
                        if (other?.candidates?.length) {
                            say(c.yellow(`  ↳ Listed under other names, but not provably the same series: ${other.candidates.slice(0, 4).join(' · ')}. Link the right one with --link ${t.id} <url>.`));
                        }
                        rememberMiss(t.id);
                    }

                    if (problems.length) {
                        // The site didn't answer properly: not the same as "not there".
                        say(c.red(`  ✖ Couldn't check this round (${problems[0]}). Tried again next plan.`));
                        broken.push(t);
                        mark(t, 'failed', { problem: problems[0] });
                        totals.failed++;
                        return null;
                    }
                    say(c.red(`  ✖ Not available on ${searchNames}.`) + (closest.length ? c.gray(` Closest titles: ${closest.slice(0, 3).join(' · ')}`) : ''));
                    unmatched.push(t);
                    mark(t, 'not_found');
                    totals.notFound++;
                    return null;
                };

                // 1. Which website, and where on it? A link saved here wins,
                // otherwise a title search. Montoon's own source_url is not
                // used: it records where the title's details came from, which
                // is often not where its episodes are (or a different edition).
                // A source another worker PC found (saved on Montoon) counts too.
                const given = links[t.id]?.url || t.episode_source?.url || null;
                const manual = (links[t.id] || t.episode_source)?.how === 'manual';
                let target = null;
                let chapters = [];
                if (given) {
                    const host = bareHost(given);
                    const site = host && await anySiteByHost(host);
                    if (site) {
                        target = { url: seriesUrl(given, site), site };
                        say(`  ${c.magenta(site.title)} ${c.gray(`↳ ${target.url}`)}`);
                        const read = await tryRead(target);
                        chapters = read.chapters;
                        if (!chapters.length && read.transient) {
                            say(c.red(`  ✖ Couldn't read the chapter list (${read.problem}). Link kept; tried again next plan.`));
                            broken.push(t);
                            mark(t, 'failed', { problem: read.problem });
                            totals.failed++;
                            continue;
                        }
                        if (!chapters.length) {
                            if (manual) {
                                // Your own link: report it, don't second-guess it.
                                say(c.red(`  ✖ No chapters at your linked page: ${read.problem || 'the list is empty'}.`));
                                broken.push(t);
                                mark(t, 'failed', { problem: read.problem || 'no chapters at the linked page' });
                                totals.failed++;
                                continue;
                            }
                            say(c.yellow(`  ↳ That link doesn't work (${read.problem || 'no chapters'}). Searching by title instead.`));
                            if (links[t.id]) {
                                delete links[t.id];
                                saveLinks(links);
                            }
                            target = null;
                        }
                    } else {
                        say(c.gray(`  ↳ The saved link is on ${host || given}, which isn't an episode site. Searching instead.`));
                    }
                }
                if (!target) {
                    if (!(target = await searchAndLink())) continue;
                    chapters = target.chapters;
                }

                // 2. What's new?
                perSite.set(target.site.title, (perSite.get(target.site.title) || 0) + 1);

                const numbered = chapters
                    .map(ch => ({ ...ch, number: chapterNumber(ch) }))
                    .filter(ch => Number.isFinite(ch.number));
                const newest = numbered.length ? Math.max(...numbered.map(ch => ch.number)) : null;
                // wanted (complaint fixes): exactly these episode numbers, not what's new.
                const wanted = opts.wanted?.(t);
                const fresh = numbered.filter(ch => (wanted ? wanted.has(ch.number) : ch.number > have)).sort((a, b) => a.number - b.number);
                if (wanted) {
                    const missing = [...wanted].filter(n => !fresh.some(ch => ch.number === n));
                    if (missing.length) say(c.yellow(`  ⚠ Not on ${target.site.title}: episode ${describeNumbers(missing)}. ${opts.wantedLabel === 'old' ? 'Those keep their old translation.' : 'Fix those by hand.'}`));
                    opts.onMissing?.({ title: t, numbers: missing });
                }
                say(c.gray(`  ↳ ${target.site.title} has ${chapters.length} chapters${newest !== null ? `, newest is ${newest}` : ''}.`));
                mark(t, 'found', { site: target.site.id, url: target.url, newest });
                // The title was read successfully: tell the caller what it wants now.
                opts.onChecked?.({ title: t, site: target.site, url: target.url, chapters: fresh });

                if (!fresh.length) {
                    say(c.green('  ✓ Up to date.'));
                    totals.upToDate++;
                    continue;
                }
                const plural = fresh.length === 1 ? 'episode' : 'episodes';
                totals.withNew++;
                say(c.bold(c.yellow(`  ★ ${fresh.length} ${opts.wanted ? (opts.wantedLabel || 'reported') : 'new'} ${plural} found: ${describeNumbers(fresh.map(ch => ch.number))}`)));
                if (opts.dryRun) {
                    totals.pending += fresh.length;
                    totals.updated++;
                    continue;
                }
                // Worker mode: queue them for whichever worker is free.
                if (opts.enqueue) {
                    const queued = await opts.enqueue({ title: t, titles, site: target.site, url: target.url, chapters: fresh });
                    say(c.cyan(`  ⇢ Queued ${count(queued.created, 'job')}`) + (queued.existing ? c.gray(` (${queued.existing} already queued earlier${queued.updated ? `, ${queued.updated} reprioritised` : ''})`) : ''));
                    totals.pending += fresh.length;
                    totals.updated++;
                    continue;
                }

                // 3. Download them.
                say(c.cyan(`  ⬇ Downloading ${fresh.length} ${plural} from ${target.site.title}…`));
                const download = await api('POST', '/api/v1/downloads', {
                    sourceId: target.site.id,
                    mangaUrl: target.url,
                    chapterIds: fresh.map(ch => ch.id),
                    format: opts.format,
                    downloadPath: outDir,
                });
                const [result] = await follow([download.id], name, '  ');
                if (result.status === 'completed') {
                    totals.updated++;
                    totals.chapters += fresh.length;
                    say(c.gray(`  ↳ Saved to ${path.join(outDir, result.mangaTitle || '')}`));
                } else {
                    totals.failed++;
                }
            } catch (error) {
                say(c.red(`  ✖ ${error.message}`));
                mark(t, 'failed', { problem: error.message });
                totals.failed++;
            }
        }
    } finally {
        stopServer();
    }

    const n = (value, color) => (value ? color(value) : c.gray(value));
    say('');
    say(c.bold(c.cyan('▶ Summary')));
    if (opts.enqueue) {
        say(`  ${c.bold(c.green(count(totals.updated, 'title')))} with ${c.bold(c.yellow(count(totals.pending, opts.wanted ? `${opts.wantedLabel || 'reported'} episode` : 'new episode')))} handed to the job queue.`);
    } else if (opts.dryRun) {
        say(`  ${c.bold(c.green(count(totals.updated, 'title')))} with ${c.bold(c.yellow(count(totals.pending, 'new episode')))} waiting.`);
    } else {
        say(`  ${c.bold(c.green(count(totals.updated, 'title')))} updated, ${c.bold(c.yellow(count(totals.chapters, 'new episode')))} downloaded to ${c.gray(outDir)}`);
    }
    say('  ' + [
        `${n(totals.upToDate, c.green)} up to date`,
        `${n(totals.notFound, c.yellow)} not found`,
        `${n(totals.empty, c.gray)} without episodes`,
        `${n(totals.failed, c.red)} failed`,
        totals.skipped ? `${c.yellow(totals.skipped)} not checked (cap)` : null,
    ].filter(Boolean).join(c.gray(' · ')));
    if (perSite.size) {
        say(c.gray(`  Checked on: ${[...perSite].map(([site, k]) => `${site} (${k})`).join(', ')}`));
    }
    const fixable = [...broken, ...unmatched];
    if (fixable.length) {
        say('');
        say('  Link the right series once and it is remembered:');
        for (const t of fixable.slice(0, 10)) {
            say(`    ${c.cyan(`download --montoon --link ${t.id} <series url>`)}    ${c.gray(`# ${t.title || t.title_mn}`)}`);
        }
        if (fixable.length > 10) say(c.gray(`    …and ${fixable.length - 10} more.`));
    }
    if (totals.failed && !opts.enqueue) process.exitCode = 1;
    const label = t => `${t.title || t.title_mn} (#${t.id})`;
    return { ...totals, notFoundTitles: unmatched.map(label), failedTitles: broken.map(label), sourceChecks: [...sourceChecks.values()] };
}
