import { expect } from 'chai';
import { afterEach, describe, it } from 'mocha';
import { EventEmitter } from "events";
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import dayjs from 'dayjs';
import sinon from 'sinon';
import { eq } from 'drizzle-orm';
import { loggerTest } from '@foxxmd/logging';
import TealScrobbler from '../../scrobblers/TealfmScrobbler.ts';
import AbstractScrobbleClient from '../../scrobblers/AbstractScrobbleClient.ts';
import { generatePlayHistoricalEntity } from '../../common/database/drizzle/entityUtils.ts';
import { playsHistorical } from '../../common/database/drizzle/schema/schema.ts';
import { generatePlay } from '../../../core/tests/utils/PlayTestUtils.ts';

const buildTeal = async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ms-scrobble-mirror-'));
    const tfm = new TealScrobbler('test',
        {id: `test-${Date.now()}`, name: 'test', data: {identifier: 'test', appPassword: 'test'}},
        {configDir: dataDir, dataDir, localUrl: new URL('https://example.com'), version: 'test'},
        new EventEmitter(),
        loggerTest
    );
    await tfm.buildDatabase();
    fs.rmSync(dataDir, {recursive: true, force: true});
    return tfm as any;
}

describe('#tealfm Mirroring a scrobble', function () {

    afterEach(function () {
        sinon.restore();
    });

    it('returns the scrobbled play when it cannot be added to the historical mirror', async function () {
        const t = await buildTeal();
        const play = generatePlay({playDate: dayjs().subtract(5, 'minutes')}, {playId: 'rkeyTaken'});
        // the mirror sync already pulled this record in
        await t.db.insert(playsHistorical).values(
            generatePlayHistoricalEntity(play, {componentId: t.dbComponent.id, uid: 'rkeyTaken', mirrorId: null}));

        sinon.stub(AbstractScrobbleClient.prototype, 'scrobble').resolves(play);

        const res = await t.scrobble(play);

        expect(res).eq(play);
        const rows = await t.db.select().from(playsHistorical).where(eq(playsHistorical.uid, 'rkeyTaken'));
        expect(rows).length(1);
    });
});
