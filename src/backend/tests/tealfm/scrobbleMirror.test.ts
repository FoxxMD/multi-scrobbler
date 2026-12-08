import { expect } from 'chai';
import { afterEach, describe, it } from 'mocha';
import { EventEmitter } from "events";
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import dayjs from 'dayjs';
import sinon from 'sinon';
import { asc, eq } from 'drizzle-orm';
import { loggerTest } from '@foxxmd/logging';
import TealScrobbler from '../../scrobblers/TealfmScrobbler.ts';
import AbstractScrobbleClient from '../../scrobblers/AbstractScrobbleClient.ts';
import { generatePlayHistoricalEntity } from '../../common/database/drizzle/entityUtils.ts';
import { playsHistorical } from '../../common/database/drizzle/schema/schema.ts';
import { generatePlay } from '../../../core/tests/utils/PlayTestUtils.ts';
import { MirrorInsertError } from '../../common/errors/MSErrors.ts';
import type { PlayObject } from '../../../core/PlaySchema.ts';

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

const uriFor = (rkey: string) => `at://did:plc:abc/fm.teal.feed.play/${rkey}`;
/** what AbstractScrobbleClient.scrobble does to the play after a successful doScrobble */
const withResponse = (play: PlayObject, rkey: string): PlayObject => ({...play, scrobble: {...play.scrobble, response: {uri: uriFor(rkey)}} as any});

describe('#tealfm Mirroring a scrobble', function () {

    afterEach(function () {
        sinon.restore();
    });

    it('mirrors the scrobble with the rkey of the created record as its uid', async function () {
        const t = await buildTeal();
        const play = generatePlay({playDate: dayjs().subtract(5, 'minutes')}, {playId: 'source-play-id'});
        sinon.stub(AbstractScrobbleClient.prototype, 'scrobble').resolves(withResponse(play, 'rkeyA'));

        const res = await t.scrobble(play);

        // the returned play is untouched
        expect(res.meta.playId).eq('source-play-id');
        const rows = await t.db.select().from(playsHistorical);
        expect(rows).length(1);
        expect(rows[0].uid).eq('rkeyA');
        expect(rows[0].play.meta.playId).eq('rkeyA');
    });

    it('mirrors plays that share a source playId at different times', async function () {
        const t = await buildTeal();
        const first = generatePlay({playDate: dayjs().subtract(20, 'minutes')}, {playId: 'shared-msid'});
        const second = generatePlay({playDate: dayjs().subtract(5, 'minutes')}, {playId: 'shared-msid'});
        const stub = sinon.stub(AbstractScrobbleClient.prototype, 'scrobble');
        stub.onFirstCall().resolves(withResponse(first, 'rkeyA'));
        stub.onSecondCall().resolves(withResponse(second, 'rkeyB'));

        await t.scrobble(first);
        await t.scrobble(second);

        const rows = await t.db.select().from(playsHistorical).orderBy(asc(playsHistorical.playedAt));
        expect(rows.map((x: {uid: string | null}) => x.uid)).eql(['rkeyA', 'rkeyB']);
    });

    it('returns the scrobbled play when it cannot be added to the mirror', async function () {
        const t = await buildTeal();
        const play = generatePlay({playDate: dayjs().subtract(5, 'minutes')}, {playId: 'source-play-id'});
        // the mirror already has this record, so its uid is taken
        await t.db.insert(playsHistorical).values(
            generatePlayHistoricalEntity(play, {componentId: t.dbComponent.id, uid: 'rkeyTaken', mirrorId: null}));
        const scrobbled = withResponse(play, 'rkeyTaken');
        sinon.stub(AbstractScrobbleClient.prototype, 'scrobble').resolves(scrobbled);

        const res = await t.scrobble(play);

        expect(res).eq(scrobbled);
        expect(await t.db.select().from(playsHistorical).where(eq(playsHistorical.uid, 'rkeyTaken'))).length(1);
    });

    it('returns the scrobbled play when the mirror insert throws', async function () {
        const t = await buildTeal();
        const play = generatePlay({playDate: dayjs().subtract(5, 'minutes')});
        const scrobbled = withResponse(play, 'rkeyA');
        sinon.stub(AbstractScrobbleClient.prototype, 'scrobble').resolves(scrobbled);
        sinon.stub(t, 'createHistoricalPlays').rejects(new Error('db is gone'));

        expect(await t.scrobble(play)).eq(scrobbled);
    });

    it('keeps only the latest mirror failure as a component warning', async function () {
        const t = await buildTeal();
        const first = generatePlay({playDate: dayjs().subtract(20, 'minutes')});
        const second = generatePlay({playDate: dayjs().subtract(5, 'minutes')});
        const other = new Error('unrelated warning');
        t.warnings.push(other);
        const stub = sinon.stub(AbstractScrobbleClient.prototype, 'scrobble');
        stub.onFirstCall().resolves(withResponse(first, 'rkeyA'));
        stub.onSecondCall().resolves(withResponse(second, 'rkeyB'));
        sinon.stub(t, 'createHistoricalPlays').rejects(new Error('db is gone'));

        await t.scrobble(first);
        await t.scrobble(second);

        const mirrorWarnings = t.warnings.filter((x: Error) => x instanceof MirrorInsertError);
        expect(mirrorWarnings).length(1);
        expect(mirrorWarnings[0].message).contains(second.data.track!.name);
        expect(t.warnings).includes(other);
    });
});
