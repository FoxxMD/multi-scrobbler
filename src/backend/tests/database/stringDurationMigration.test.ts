import { describe, it } from 'mocha';
import { expect } from 'chai';
import { loggerTest } from '@foxxmd/logging';
import { generatePlay } from '../../../core/tests/utils/PlayTestUtils.ts';
import type { PlayObject } from '../../../core/PlaySchema.ts';
import { up } from '../../common/database/appMigrations/012_stringDuration.ts';
import { components, plays, playsHistorical } from '../../common/database/drizzle/schema/schema.ts';
import { generatePlayEntity, generatePlayHistoricalEntity } from '../../common/database/drizzle/entityUtils.ts';
import { fixtureCreateComponent } from '../utils/databaseFixtures.ts';
import { transientDb } from '../utils/TransientTestUtils.ts';

const durationPlay = (duration: string | number) => {
    const generated = generatePlay();
    const data = {...generated.data, duration};
    return {...generated, data, original: {play: {data, meta: generated.meta}}} as unknown as PlayObject;
}

describe('String duration migration', function () {

    it('converts string duration of stored plays to a number so they load', async function () {
        const db = await transientDb();
        const [source] = await db.insert(components).values(fixtureCreateComponent({mode: 'source', type: 'deezer', uid: 'dz', name: 'dz'})).returning();
        await db.insert(plays).values([
            generatePlayEntity(durationPlay('215'), {componentId: source.id}),
            generatePlayEntity(durationPlay(215), {componentId: source.id}),
            generatePlayEntity(durationPlay(''), {componentId: source.id}),
        ]);
        await db.insert(playsHistorical).values(generatePlayHistoricalEntity(durationPlay('215'), {componentId: source.id}));

        await expect(db.select().from(plays)).to.be.rejected;

        const ctx = {db, logger: loggerTest};
        await up(db.$client, ctx);
        // idempotent
        await up(db.$client, ctx);

        const rows = await db.select().from(plays).orderBy(plays.id);
        expect(rows.map(x => x.play.data.duration)).eql([215, 215, undefined]);
        expect(rows.map(x => x.play.original?.play?.data.duration)).eql([215, 215, undefined]);
        const historical = await db.select().from(playsHistorical);
        expect(historical[0].play.data.duration).eq(215);
    });
});
