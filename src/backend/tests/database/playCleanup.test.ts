import { expect } from 'chai';
import dayjs from 'dayjs';
import { eq } from 'drizzle-orm';
import { components, playEvents, playInputs, plays } from '../../common/database/drizzle/schema/schema.ts';
import { fixtureCreateComponent, fixtureCreatePlay } from '../utils/databaseFixtures.ts';
import { DrizzlePlayRepository } from '../../common/database/drizzle/repositories/PlayRepository.ts';
import { transientDb } from '../utils/TransientTestUtils.ts';
import type { RetentionOptions } from '../../common/infrastructure/config/database.ts';
import { loggerTest } from '@foxxmd/logging';
import type { DbConcrete } from '../../common/database/drizzle/drizzleUtils.ts';
import { WildcardEmitter } from '../../common/WildcardEmitter.ts';
import type { MSBackendEventMap } from '../../common/infrastructure/MSBackendEventMap.ts';
import { TestSource } from '../source/TestSource.ts';

const days = (n: number) => dayjs.duration(n, 'days');

const retention = (opts: Partial<RetentionOptions> = {}): RetentionOptions => ({
    deleteAfter: {completed: days(30), failed: days(30), duped: days(30)},
    compactAfter: {completed: days(3), failed: days(3), duped: days(3)},
    compact: ['input', 'transform'],
    playerReplayAfter: days(1),
    ...opts,
});

const transformData = [{stageName: 'a', stageType: 'user', hook: 'preCompare', source: 'x', inputs: [{type: 'musicbrainz', input: {secret: 'raw'}}]}];

let sharedDb: DbConcrete;

/** Both components use one database, as they do in the app */
class SharedDbSource extends TestSource {
    protected override async getDatabase() {
        return sharedDb;
    }
}

const startSource = async (id: string, retention: {deleteAfter?: number, compactAfter?: number} = {}) => {
    const source = new SharedDbSource('spotify', id, {id, options: {retention}}, {localUrl: new URL('https://example.com'), configDir: 'fake', dataDir: 'fake', logger: loggerTest, version: 'test'}, new WildcardEmitter<MSBackendEventMap>());
    await source.initialize();
    return source;
}

const seed = async (age: number, state: 'scrobbled' | 'failed' | 'duped' | 'queued' = 'scrobbled') => {
    const db = await transientDb();
    const [component] = await db.insert(components).values(fixtureCreateComponent()).returning();
    const repo = new DrizzlePlayRepository(db, {componentId: component.id});
    const at = dayjs().subtract(age, 'days');
    const [row] = await db.insert(plays).values({...fixtureCreatePlay({state, componentId: component.id}), seenAt: at, updatedAt: at}).returning();
    await db.insert(playInputs).values({playId: row.id, play: row.play, data: {raw: true}});
    await db.insert(playEvents).values({playId: row.id, eventName: 'transform', data: transformData} as typeof playEvents.$inferInsert);
    return {db, repo, component, row};
}

describe('Play cleanup', function () {

    describe('retentionCleanup', function () {

        it('compacts inputs and transform events of old plays', async function () {
            const {db, repo, component, row} = await seed(5);
            await repo.retentionCleanup('client', {...retention(), componentId: component.id});

            const play = await db.query.plays.findFirst({where: {id: row.id}});
            expect(play?.compacted).eq('input-transform');
            const input = await db.query.playInputs.findFirst({where: {playId: row.id}});
            expect(input?.data).eql({removedReason: 'Removed by compaction'});
            const ev = await db.query.playEvents.findFirst({where: {playId: row.id}});
            expect((ev?.data as typeof transformData)[0].inputs).eql([{type: 'musicbrainz', input: 'Removed by compaction'}]);
        });

        it('compacts only the configured types', async function () {
            const {db, repo, component, row} = await seed(5);
            await repo.retentionCleanup('client', {...retention({compact: ['input']}), componentId: component.id});

            expect((await db.query.plays.findFirst({where: {id: row.id}}))?.compacted).eq('input');
            expect((await db.query.playInputs.findFirst({where: {playId: row.id}}))?.data).eql({removedReason: 'Removed by compaction'});
            expect(((await db.query.playEvents.findFirst({where: {playId: row.id}}))?.data as typeof transformData)[0].inputs[0].input).eql({secret: 'raw'});
        });

        it('does not compact recent plays', async function () {
            const {db, repo, component, row} = await seed(1);
            await repo.retentionCleanup('client', {...retention(), componentId: component.id});

            expect((await db.query.plays.findFirst({where: {id: row.id}}))?.compacted).eq(null);
            expect((await db.query.playInputs.findFirst({where: {playId: row.id}}))?.data).eql({raw: true});
        });

        it('deletes old plays with their inputs and events', async function () {
            const {db, repo, component, row} = await seed(40, 'failed');
            await repo.retentionCleanup('client', {...retention(), componentId: component.id});

            expect(await db.query.plays.findFirst({where: {id: row.id}})).eq(undefined);
            expect(await db.select().from(playInputs).where(eq(playInputs.playId, row.id))).length(0);
            expect(await db.select().from(playEvents).where(eq(playEvents.playId, row.id))).length(0);
        });

        it('removes player replays older than playerReplayAfter and keeps the play', async function () {
            const {db, repo, component, row} = await seed(5);
            const replayAt = (age: number) => ({playId: row.id, eventName: 'playerReplay', data: {version: 1}, createdAt: dayjs().subtract(age, 'hours')} as typeof playEvents.$inferInsert);
            await db.insert(playEvents).values([replayAt(30), replayAt(2)]);
            await repo.retentionCleanup('client', {...retention(), componentId: component.id});

            const replays = await db.select().from(playEvents).where(eq(playEvents.eventName, 'playerReplay'));
            expect(replays).length(1);
            expect(await db.query.plays.findFirst({where: {id: row.id}})).not.eq(undefined);
        });

        it('keeps player replays when playerReplayAfter is false', async function () {
            const {db, repo, component, row} = await seed(5);
            await db.insert(playEvents).values({playId: row.id, eventName: 'playerReplay', data: {version: 1}, createdAt: dayjs().subtract(30, 'days')} as typeof playEvents.$inferInsert);
            await repo.retentionCleanup('client', {...retention({playerReplayAfter: false}), componentId: component.id});

            expect(await db.select().from(playEvents).where(eq(playEvents.eventName, 'playerReplay'))).length(1);
        });

        it('does not touch queued plays', async function () {
            const {db, repo, component, row} = await seed(40, 'queued');
            await repo.retentionCleanup('client', {...retention(), componentId: component.id});

            const play = await db.query.plays.findFirst({where: {id: row.id}});
            expect(play).not.eq(undefined);
            expect(play?.compacted).eq(null);
        });
    });

    describe('component retention cleanup', function () {

        it("deletes and compacts only the component's own plays", async function () {
            sharedDb = await transientDb();
            const day = 24 * 60 * 60;
            const other = await startSource('other');
            const deletes = await startSource('deletes', {deleteAfter: day});
            const compacts = await startSource('compacts', {compactAfter: day});
            const at = dayjs().subtract(2, 'days');
            const seedPlay = async (componentId: number) => {
                const [row] = await sharedDb.insert(plays).values({...fixtureCreatePlay({state: 'discovered', componentId}), seenAt: at, updatedAt: at}).returning();
                await sharedDb.insert(playInputs).values({playId: row.id, play: row.play, data: {raw: true}});
                return row;
            };
            const otherPlay = await seedPlay(other.componentId);
            const deletedPlay = await seedPlay(deletes.componentId);
            const compactedPlay = await seedPlay(compacts.componentId);

            await deletes.retentionCleanup();
            await compacts.retentionCleanup();

            expect(await sharedDb.query.plays.findFirst({where: {id: deletedPlay.id}})).eq(undefined);
            expect((await sharedDb.query.plays.findFirst({where: {id: compactedPlay.id}}))?.compacted).eq('input-transform');
            const play = await sharedDb.query.plays.findFirst({where: {id: otherPlay.id}});
            expect(play).not.eq(undefined);
            expect(play?.compacted).eq(null);
        });
    });

    describe('compactPlays', function () {

        it('compacts the given plays regardless of age', async function () {
            const {db, repo, row} = await seed(0);
            await repo.compactPlays([row.id], ['transform']);

            expect((await db.query.plays.findFirst({where: {id: row.id}}))?.compacted).eq('transform');
            expect((await db.query.playInputs.findFirst({where: {playId: row.id}}))?.data).eql({raw: true});
            expect(((await db.query.playEvents.findFirst({where: {playId: row.id}}))?.data as typeof transformData)[0].inputs[0].input).eq('Removed by compaction');
        });

        it('does nothing without ids', async function () {
            const {db, repo, row} = await seed(0);
            await repo.compactPlays([], ['input']);
            expect((await db.query.plays.findFirst({where: {id: row.id}}))?.compacted).eq(null);
        });
    });
});
