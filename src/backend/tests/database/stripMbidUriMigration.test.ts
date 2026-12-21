import { describe, it } from 'mocha';
import { expect } from 'chai';
import { loggerTest } from '@foxxmd/logging';
import { generatePlay, generateMbid } from '../../../core/tests/utils/PlayTestUtils.ts';
import { nameToCredit, mbMeta, creditMbid } from '../../../core/MusicMetadata.ts';
import { up } from '../../common/database/appMigrations/012_stripMbidUri.ts';
import { components, playsHistorical } from '../../common/database/drizzle/schema/schema.ts';
import { generatePlayHistoricalEntity } from '../../common/database/drizzle/entityUtils.ts';
import { recordToPlay } from '../../common/vendor/teal/TealApiClient.ts';
import { fixtureCreateComponent } from '../utils/databaseFixtures.ts';
import { transientDb } from '../utils/TransientTestUtils.ts';

describe('Teal MBID URI prefix', function () {

    it('recordToPlay strips mbid: prefix', function () {
        const [rec, art, rel] = [generateMbid(), generateMbid(), generateMbid()];
        const play = recordToPlay({
            $type: 'fm.teal.alpha.feed.play',
            trackName: 'Human',
            artists: [{ artistName: 'Ghost Town', artistMbId: `mbid:${art}` }],
            releaseName: 'Evolution',
            recordingMbId: `mbid:${rec}`,
            releaseMbId: `mbid:${rel}`,
            playedTime: new Date().toISOString()
        } as any);
        expect(creditMbid(play.data.track, 'recording')).eq(rec);
        expect(creditMbid(play.data.artists?.[0], 'artist')).eq(art);
        expect(creditMbid(play.data.album, 'release')).eq(rel);
    });

    it('migration strips prefix from stored plays and is idempotent', async function () {
        const db = await transientDb();
        const [client] = await db.insert(components).values(fixtureCreateComponent({mode: 'client', type: 'tealfm', uid: 'teal', name: 'teal'})).returning();
        const [rec, rel] = [generateMbid(), generateMbid()];
        const base = generatePlay();
        const play = {...base, data: {...base.data,
            track: nameToCredit('T', mbMeta(`mbid:${rec}`, 'recording')),
            album: nameToCredit('A', mbMeta(`mbid:${rel}`, 'release'))}};
        await db.insert(playsHistorical).values({...generatePlayHistoricalEntity(play, {componentId: client.id}), mbidIdentifier: `mbid:${rec}-mbid:${rel}`});

        const ctx = {db, logger: loggerTest};
        await up(db.$client, ctx);
        await up(db.$client, ctx);

        const [row] = await db.select().from(playsHistorical);
        expect(creditMbid(row.play.data.track, 'recording')).eq(rec);
        expect(creditMbid(row.play.data.album, 'release')).eq(rel);
        expect(row.mbidIdentifier).eq(`${rec}-${rel}`);
    });
});
