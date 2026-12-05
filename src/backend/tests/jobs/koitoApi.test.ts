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
import { KoitoApiImportProvider, koitoListenToRecord, type KoitoImportSource } from '../../jobs/koito/KoitoApiImportProvider.ts';
import { fixtureCreateComponent } from '../utils/databaseFixtures.ts';

/** Simulates Koito's /listens: newest first, `from`/`to` unix seconds both inclusive, `to` ignored without `from`, 1-based pages */
class FakeKoitoApi {
    calls: {from?: number, to?: number, page?: number, limit?: number}[] = [];
    listens: {uts: number, n: number}[];
    onCall?: (n: number) => void;

    constructor(uts: number[]) {
        this.listens = uts.map((u, n) => ({uts: u, n})).sort((a, b) => b.uts - a.uts || b.n - a.n);
    }

    getUserListens = async (opts: {from?: number, to?: number, page?: number, limit?: number}) => {
        this.calls.push(opts);
        this.onCall?.(this.calls.length);
        const {from, to, page = 1, limit = 100} = opts;
        const matched = this.listens.filter(x => (from === undefined || x.uts >= from) && (from === undefined || to === undefined || x.uts <= to));
        const items = matched.slice((page - 1) * limit, page * limit);
        return {
            items: items.map(x => ({time: dayjs.unix(x.uts).toISOString(), track: {id: x.n, title: `Track ${x.n}`, artists: [{id: 1, name: `Artist ${x.n}`}], musicbrainz_id: null, listen_count: 1, duration: 0, image: null}})),
            total_record_count: matched.length,
            items_per_page: limit,
            has_next_page: page * limit < matched.length,
            current_page: page
        };
    }
}

const timings = {importPageDelay: 0, importRetries: 0, importRetryBase: 1, readyTimeout: 10, readyPoll: 5, emitThrottle: 0};

const runImport = async (api: FakeKoitoApi, opts: {rangeFrom?: number, rangeTo?: number, manager?: (m: JobManager) => void} = {}) => {
    const db = await transientDb();
    const owner = await ensureOwner(db);
    const mirrors = new MirrorRepository(db);
    const mirror = await mirrors.findOrCreate({userId: owner.id, service: 'mixed', account: null, name: 'koito'});
    const component = await db.insert(components).values(fixtureCreateComponent({mode: 'source', type: 'koito'})).returning();
    const jobs = new JobRepository(db);
    const job = await jobs.create({userId: owner.id, name: 'api', mirrorId: mirror.id, componentFromId: component[0].id, rangeFrom: opts.rangeFrom !== undefined ? dayjs(opts.rangeFrom) : undefined, rangeTo: dayjs(opts.rangeTo ?? 2_000_000_000_000)});
    const source: KoitoImportSource = {api: api as unknown as KoitoImportSource['api'], isReady: () => true, name: 'koito'};
    const newManager = () => new JobManager({db, logger: loggerTest, timings, createProvider: () => new KoitoApiImportProvider(source)});
    const settle = async (m: JobManager) => {
        // @ts-expect-error reading protected task for test
        await m.getRunner(job.id).importTask?.promise;
    }
    const m = newManager();
    opts.manager?.(m);
    await m.startImport(job.id);
    await settle(m);
    return {db, jobs, job, mirrors, mirror, newManager, settle};
}

// 1.6B..: whole seconds, with some listens sharing a second
const uts = (count: number) => Array.from({length: count}, (_, i) => 1_600_000_000 + Math.floor(i / 2) * 37);

describe('Koito API import provider', function () {

    it('imports every listen exactly once across many pages, including listens that share a second', async function () {
        const api = new FakeKoitoApi(uts(1200));
        const {db, jobs, job, mirrors, mirror} = await runImport(api);
        const done = (await jobs.getById(job.id))!;
        expect(done.importStatus).eq('completed');
        expect(await db.select().from(playsHistorical)).length(1200);
        expect(done.imported).eq(1200);
        expect(done.importTotal).eq(1200);
        expect((await mirrors.getById(mirror.id))!.coverage).to.deep.eq([[0, 2_000_000_000_000]]);
        expect(api.calls.every(c => (c.page ?? 1) === 1)).is.true;
        expect(api.calls.every(c => c.from !== undefined && c.from >= 1)).is.true;
    });

    it('only requests the range of the job (inclusive seconds)', async function () {
        const api = new FakeKoitoApi([100, 200, 300, 400, 500]);
        const {db, jobs, job} = await runImport(api, {rangeFrom: 200_000, rangeTo: 400_000});
        expect((await jobs.getById(job.id))!.importStatus).eq('completed');
        expect(await db.select().from(playsHistorical)).length(3);
        expect(api.calls[0]).to.deep.include({from: 200, to: 400});
    });

    it('completes with nothing to import', async function () {
        const {jobs, job, mirrors, mirror} = await runImport(new FakeKoitoApi([]));
        expect((await jobs.getById(job.id))!.importStatus).eq('completed');
        expect((await mirrors.getById(mirror.id))!.coverage).to.deep.eq([[0, 2_000_000_000_000]]);
    });

    it('resumes after shutdown without missing or duplicating listens', async function () {
        const api = new FakeKoitoApi(uts(1800));
        let first!: JobManager;
        const {db, jobs, job, newManager, settle} = await runImport(api, {manager: (m) => {
            first = m;
            api.onCall = (n) => { if (n === 2) { void first.shutdown(); } };
        }});
        expect((await jobs.getById(job.id))!.importStatus).eq('running');

        api.onCall = undefined;
        const second = newManager();
        await second.resumeAll();
        await settle(second);
        const done = (await jobs.getById(job.id))!;
        expect(done.importStatus).eq('completed');
        expect(await db.select().from(playsHistorical)).length(1800);
        expect(done.importTotal).eq(1800);
    });

    it('pages inside a second that holds more than one page of listens', async function () {
        const all = [...uts(100), ...Array(1300).fill(1_700_000_000), ...Array(10).fill(1_800_000_000)];
        const api = new FakeKoitoApi(all);
        const {db, jobs, job, mirrors, mirror} = await runImport(api);
        const done = (await jobs.getById(job.id))!;
        expect(done.importStatus).eq('completed');
        expect(await db.select().from(playsHistorical)).length(all.length);
        expect(done.importTotal).eq(all.length);
        expect((await mirrors.getById(mirror.id))!.coverage).to.deep.eq([[0, 2_000_000_000_000]]);
    });

    it('does not claim coverage above a resumed cursor when the gap grew while stopped', async function () {
        const provider = new KoitoApiImportProvider({api: new FakeKoitoApi([1000, 2000, 3000]) as unknown as KoitoImportSource['api'], isReady: () => true, name: 'koito'});
        // gap now reaches 10_000s, but the stored cursor is back at 2_500s
        const batch = await provider.fetch({gap: [0, 10_000_000], cursor: {gapTo: 10_000_000, to: 2_500_000}, signal: new AbortController().signal});
        expect(batch.done).is.true;
        expect(batch.records).length(2);
        expect(batch.covered).to.deep.eq([0, 2_500_000]);
    });

    it('reports coverage above the oldest second of a full page so exports can start early', async function () {
        const api = new FakeKoitoApi(uts(1200));
        const provider = new KoitoApiImportProvider({api: api as unknown as KoitoImportSource['api'], isReady: () => true, name: 'koito'});
        const batch = await provider.fetch({gap: [0, 2_000_000_000_000], cursor: {gapTo: 2_000_000_000_000, to: 2_000_000_000_000}, signal: new AbortController().signal});
        expect(batch.done).is.false;
        const oldest = Math.floor(batch.records[batch.records.length - 1].play.data.playDate!.valueOf() / 1000);
        expect(batch.covered).to.deep.eq([(oldest + 1) * 1000, 2_000_000_000_000]);
        expect(batch.cursor).to.deep.include({to: oldest * 1000 + 999});
    });

    it('builds the same key whatever order the artists come in', function () {
        const track = {id: 5, title: 'Shining', musicbrainz_id: null, listen_count: 1, duration: 0, image: null, album_id: 1, time_listened: 0};
        const a = koitoListenToRecord({time: '2026-12-05T22:29:59Z', track: {...track, artists: [{id: 1, name: 'A'}, {id: 2, name: 'B'}]}});
        const b = koitoListenToRecord({time: '2026-12-05T22:29:59Z', track: {...track, artists: [{id: 2, name: 'B'}, {id: 1, name: 'A'}]}});
        expect(a.key).eq(b.key);
    });

    it('builds a stable, origin-prefixed key and keeps the raw listen', function () {
        const listen = {time: '2026-12-05T22:29:59Z', track: {id: 5, title: ' Shining ', artists: [{id: 1, name: 'Tentendo'}, {id: 2, name: 'Annalisa'}], musicbrainz_id: null, listen_count: 1, duration: 0, image: null, album_id: 1, time_listened: 0}};
        const a = koitoListenToRecord(listen);
        const b = koitoListenToRecord({...listen, track: {...listen.track, id: 9, title: 'shining'}});
        expect(a.key).match(/^koito:1796509799:[0-9a-f]{16}$/);
        expect(a.key).eq(b.key);
        expect(a.play.original?.data).to.deep.eq(listen);
    });

    it('is not ready until the component is ready', async function () {
        let ready = false;
        const provider = new KoitoApiImportProvider({api: new FakeKoitoApi([]) as unknown as KoitoImportSource['api'], isReady: () => ready, name: 'koito'});
        let err: unknown;
        try { await provider.ready(); } catch (e) { err = e; }
        expect((err as Error).message).to.include('not ready');
        ready = true;
        await provider.ready();
    });
});
