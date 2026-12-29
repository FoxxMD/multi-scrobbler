import { expect } from 'chai';
import { describe, it } from 'mocha';
import request from 'supertest';
import { loggerTest } from '@foxxmd/logging';
import ScrobbleSources from '../../sources/ScrobbleSources.ts';
import ScrobbleClients from '../../scrobblers/ScrobbleClients.ts';
import { WildcardEmitter } from '../../common/WildcardEmitter.ts';
import { initServer, type ServerLocals } from '../../server/index.ts';
import { JobManager } from '../../jobs/JobManager.ts';
import { getRoot } from '../../ioc.ts';
import { getOwnerId } from '../../common/auth/owner.ts';
import { components, playInputs, plays } from '../../common/database/drizzle/schema/schema.ts';
import type { DbConcrete } from '../../common/database/drizzle/drizzleUtils.ts';
import { TestScrobbler } from '../scrobbler/TestScrobbler.ts';
import { fastPasswordHasher } from '../utils/authTestUtils.ts';
import { fixtureCreateComponent, fixtureCreatePlay } from '../utils/databaseFixtures.ts';

const internalConfig = { localUrl: new URL('http://localhost:9078'), configDir: 'fake', dataDir: 'fake', logger: loggerTest, version: 'test' };

const buildApp = async () => {
    const sources = new ScrobbleSources(new WildcardEmitter(), internalConfig, loggerTest);
    const clients = new ScrobbleClients(new WildcardEmitter(), new WildcardEmitter(), internalConfig, loggerTest);
    // the test root creates a new in-memory db per call, the manager is pointed at the server's below
    const jobs = new JobManager({ db: await getRoot().items.db(), logger: loggerTest, importsDir: 'fake', resolveComponent: () => undefined });
    const [app] = await initServer({ sources, clients, jobs }, { testMode: true, passwordHasher: fastPasswordHasher });
    const db: DbConcrete = (app.locals as ServerLocals).db;
    jobs.db = db;

    class ServerDbScrobbler extends TestScrobbler {
        protected override async getDatabase() {
            return db;
        }
    }
    const loaded = new ServerDbScrobbler({ name: 'loaded', id: 'orphan-loaded' });
    await loaded.initialize();
    clients.clients.push(loaded);

    const [removed] = await db.insert(components).values({ ...fixtureCreateComponent({ mode: 'client' }), uid: 'orphan-removed', userId: await getOwnerId(db) }).returning();

    for (const componentId of [loaded.componentId, removed.id]) {
        const [play] = await db.insert(plays).values(fixtureCreatePlay({ componentId, state: 'queued' })).returning();
        await db.insert(playInputs).values({ playId: play.id, play: play.play, data: {} });
    }

    return { app, db, sources, clients, loadedId: loaded.componentId, removedId: removed.id };
}

describe('Orphaned component cleanup API', function () {

    it('refuses while configuration is not loaded', async function () {
        const { app, db, sources, removedId } = await buildApp();
        sources.configLoaded = true;

        expect((await request(app).get('/api/components/orphaned')).status).eq(409);
        expect((await request(app).post('/api/components/orphaned/cleanup').send({ ids: [removedId] })).status).eq(409);
        expect(await db.select().from(plays)).length(2);
    });

    it('lists and deletes only the Plays of components that are not loaded', async function () {
        const { app, db, sources, clients, loadedId, removedId } = await buildApp();
        sources.configLoaded = true;
        clients.configLoaded = true;

        const list = await request(app).get('/api/components/orphaned');
        expect(list.status).eq(200);
        expect(list.body.map((x: { id: number }) => x.id)).eql([removedId]);
        expect(list.body[0].plays).eq(1);

        const res = await request(app).post('/api/components/orphaned/cleanup').send({ ids: [removedId, loadedId] });
        expect(res.status, JSON.stringify(res.body)).eq(200);
        expect(res.body.deleted).eq(1);
        expect((await db.select().from(plays)).map(x => x.componentId)).eql([loadedId]);
        expect(await db.select().from(playInputs)).length(1);
    });
});
