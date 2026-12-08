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
import { playsHistorical } from '../../common/database/drizzle/schema/schema.ts';
import { generatePlay } from '../../../core/tests/utils/PlayTestUtils.ts';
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
});
