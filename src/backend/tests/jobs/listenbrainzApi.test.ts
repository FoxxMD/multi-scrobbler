import { expect } from 'chai';
import { describe, it } from 'mocha';
import dayjs from 'dayjs';
import { loggerTest } from '@foxxmd/logging';
import { transientDb } from '../utils/TransientTestUtils.ts';
import { ensureOwner } from '../../common/auth/owner.ts';
import { MirrorRepository } from '../../common/database/drizzle/repositories/MirrorRepository.ts';
import { JobRepository } from '../../common/database/drizzle/repositories/JobRepository.ts';
import { components, playsHistorical } from '../../common/database/drizzle/schema/schema.ts';
import { JobManager } from '../../jobs/JobManager.ts';
import { ListenbrainzApiImportProvider, type ListenbrainzImportSource } from '../../jobs/listenbrainz/ListenbrainzApiImportProvider.ts';
import { fixtureCreateComponent } from '../utils/databaseFixtures.ts';

/** Simulates Listenbrainz /listens: `min_ts`/`max_ts` unix seconds both exclusive, no pages. Like the server, `min_ts` selects the OLDEST `count` listens above it, always returned newest first */
class FakeLzApi {
    calls: {min_ts?: number, max_ts?: number, count?: number}[] = [];
    listens: {uts: number, n: number}[];

    constructor(uts: number[]) {
        this.listens = uts.map((u, n) => ({uts: u, n})).sort((a, b) => b.uts - a.uts || b.n - a.n);
    }

    getUserListens = async (opts: {min_ts?: number, max_ts?: number, count?: number}) => {
        this.calls.push(opts);
        const {min_ts = 0, max_ts = Infinity, count = 25} = opts;
        const matched = this.listens.filter(x => x.uts > min_ts && x.uts < max_ts);
        const items = opts.min_ts !== undefined ? matched.slice(-count) : matched.slice(0, count);
        return {
            count: items.length,
            latest_listen_ts: items[0]?.uts,
            oldest_listen_ts: items[items.length - 1]?.uts,
            listens: items.map(x => ({listened_at: x.uts, track_metadata: {artist_name: `Artist ${x.n}`, track_name: `Track ${x.n}`}}))
        };
    }
}

const timings = {importPageDelay: 0, importRetries: 0, importRetryBase: 1, readyTimeout: 10, readyPoll: 5, emitThrottle: 0};

const runImport = async (api: FakeLzApi, opts: {rangeFrom?: number, rangeTo?: number} = {}) => {
    const db = await transientDb();
    const owner = await ensureOwner(db);
    const mirrors = new MirrorRepository(db);
    const mirror = await mirrors.findOrCreate({userId: owner.id, service: 'mixed', account: null, name: 'lz'});
    const component = await db.insert(components).values(fixtureCreateComponent({mode: 'source', type: 'listenbrainz'})).returning();
    const jobs = new JobRepository(db);
    const job = await jobs.create({userId: owner.id, name: 'api', mirrorId: mirror.id, componentFromId: component[0].id, rangeFrom: opts.rangeFrom !== undefined ? dayjs(opts.rangeFrom) : undefined, rangeTo: dayjs(opts.rangeTo ?? 2_000_000_000_000)});
    const source: ListenbrainzImportSource = {api: api as unknown as ListenbrainzImportSource['api'], isReady: () => true, name: 'lz'};
    const m = new JobManager({db, logger: loggerTest, timings, createProvider: () => new ListenbrainzApiImportProvider(source)});
    await m.startImport(job.id);
    // @ts-expect-error reading protected task for test
    await m.getRunner(job.id).importTask?.promise;
    return {db, jobs, job, mirrors, mirror};
}

// whole seconds, with some listens sharing a second
const uts = (count: number) => Array.from({length: count}, (_, i) => 1_600_000_000 + Math.floor(i / 2) * 37);

describe('Listenbrainz API import provider', function () {

    it('imports every listen exactly once across many pages, including listens that share a second', async function () {
        const api = new FakeLzApi(uts(2500));
        const {db, jobs, job, mirrors, mirror} = await runImport(api);
        const done = (await jobs.getById(job.id))!;
        expect(done.importStatus).eq('completed');
        expect(await db.select().from(playsHistorical)).length(2500);
        expect((await mirrors.getById(mirror.id))!.coverage).to.deep.eq([[0, 2_000_000_000_000]]);
        expect(api.calls.length).gte(3);
    });

    it('only requests the range of the job (inclusive seconds)', async function () {
        const api = new FakeLzApi([100, 200, 300, 400, 500]);
        const {db, jobs, job} = await runImport(api, {rangeFrom: 200_000, rangeTo: 400_000});
        expect((await jobs.getById(job.id))!.importStatus).eq('completed');
        expect(await db.select().from(playsHistorical)).length(3);
        expect(api.calls[0]).to.deep.eq({max_ts: 401, count: 1000});
    });

    it('imports a range with more than one page above its start', async function () {
        const api = new FakeLzApi(uts(3000));
        const from = 1_600_000_000 + 200 * 37;
        const {db, jobs, job} = await runImport(api, {rangeFrom: from * 1000});
        expect((await jobs.getById(job.id))!.importStatus).eq('completed');
        // listens 0..399 are older than `from`
        expect(await db.select().from(playsHistorical)).length(2600);
        expect(api.calls.every(c => c.min_ts === undefined)).is.true;
    });

    it('completes with nothing to import', async function () {
        const {jobs, job, mirrors, mirror} = await runImport(new FakeLzApi([]));
        expect((await jobs.getById(job.id))!.importStatus).eq('completed');
        expect((await mirrors.getById(mirror.id))!.coverage).to.deep.eq([[0, 2_000_000_000_000]]);
    });

    it('does not loop when more than a page of listens share one second', async function () {
        const api = new FakeLzApi([...uts(10), ...Array(1100).fill(1_700_000_000)]);
        const {jobs, job} = await runImport(api);
        expect((await jobs.getById(job.id))!.importStatus).eq('completed');
    });
});
