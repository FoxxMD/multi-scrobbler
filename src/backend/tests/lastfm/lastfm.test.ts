import { creditIds, creditMbid, creditsToNames } from "../../../core/MusicMetadata.ts";
import chai, { expect } from 'chai';
import asPromised from 'chai-as-promised';
import { describe, it } from 'mocha';
import { generateLastfmTrackObject, generateMbid, generatePlay } from "../../../core/tests/utils/PlayTestUtils.ts";

import LastfmApiClient, { playToClientPayload, formatPlayObj } from '../../common/vendor/LastfmApiClient.ts';
import { namesToCredits } from "../../../core/MusicMetadata.ts";
import { withRequestInterception } from '../utils/networking.ts';
import { http, HttpResponse } from "msw";
import { loggerTest } from '@foxxmd/logging';
import { findCauseByReference } from '../../utils/ErrorUtils.ts';
import { LastFMResponseError } from 'lastfm-ts-api';
import { SimpleError } from '../../common/errors/MSErrors.ts';
import { sleep } from '../../utils.ts';
import { AuthError } from '../../common/errors/MSErrors.ts';
import { LastfmProRequiredError } from '../../common/vendor/LastfmApiClient.ts';
import LastfmScrobbler from '../../scrobblers/LastfmScrobbler.ts';
import LastfmSource from '../../sources/LastfmSource.ts';
import EventEmitter from 'events';

chai.use(asPromised);

describe('#LFM Scrobble Payload Behavior', function () {

        it('Should remove VA from album artist', function() {
            const play = generatePlay({albumArtists: namesToCredits(['VA'])});
            expect(playToClientPayload(play).albumArtist).to.be.undefined;

            const okPlay = generatePlay({albumArtists: namesToCredits(['My Dude'])});
            expect(playToClientPayload(okPlay).albumArtist).eq('My Dude');
        });
});

describe('#LFM Track to Play', function() {

    it('Does not split artist with comma when it has a single mbid', function() {
        const to = generateLastfmTrackObject();
        to.artist['#text'] = 'Earth, Wind & Fire';
        to.artist.name = 'Earth, Wind & Fire';
        to.artist.mbid = generateMbid();
        const play = formatPlayObj(to);
        expect(creditsToNames(play.data.artists)).to.eql(['Earth, Wind & Fire']);
        expect(creditIds(play.data.artists, 'musicbrainz', 'artist')).to.eql([to.artist.mbid]);
    });

    it('Splits artist with comma into trimmed names when it has no mbid', function() {
        const to = generateLastfmTrackObject();
        to.artist['#text'] = 'Artist A, Artist B';
        to.artist.name = 'Artist A, Artist B';
        const play = formatPlayObj(to);
        expect(creditsToNames(play.data.artists)).to.eql(['Artist A', 'Artist B']);
    });

    it('Sets mbids to undefined when values are empty strings', function() {

        const to = generateLastfmTrackObject();
        const play = formatPlayObj(to);

        expect(creditMbid(play.data.album, 'release')).to.be.undefined;
        expect(creditIds(play.data.artists, 'musicbrainz', 'artist')).to.be.empty;
        expect(creditMbid(play.data.track, 'recording')).to.be.undefined;
    });

    it('Sets mbids on credits if any mbid is not undefined', function() {

        const toAlbum = generateLastfmTrackObject();
        toAlbum.album.mbid = generateMbid();
        expect(creditMbid(formatPlayObj(toAlbum).data.album, 'release')).to.eq(toAlbum.album.mbid);

        const toArtist = generateLastfmTrackObject();
        toArtist.artist.mbid = generateMbid();
        expect(creditIds(formatPlayObj(toArtist).data.artists, 'musicbrainz', 'artist')).to.eql([toArtist.artist.mbid]);

        const toTrack = generateLastfmTrackObject();
        toTrack.mbid = generateMbid();
        expect(creditMbid(formatPlayObj(toTrack).data.track, 'recording')).to.eq(toTrack.mbid);
    });

        it('Sets artist correctly from #text or name', function() {

        const toArtText = generateLastfmTrackObject();
        delete toArtText.artist.name;
        expect(toArtText.artist['#text']).to.not.be.undefined;
        expect(formatPlayObj(toArtText).data.artists![0].name).to.eq(toArtText.artist['#text']);

        const toArtTextEmptyNAme = generateLastfmTrackObject();
        toArtTextEmptyNAme.artist.name = '';
        expect(toArtTextEmptyNAme.artist['#text']).to.not.be.undefined;
        expect(formatPlayObj(toArtTextEmptyNAme).data.artists![0].name).to.eq(toArtTextEmptyNAme.artist['#text']);

        const toArtName = generateLastfmTrackObject();
        delete (toArtName.artist as Partial<typeof toArtName.artist>)['#text'];
        expect(toArtName.artist.name).to.not.be.undefined;
        expect(formatPlayObj(toArtName).data.artists![0].name).to.eq(toArtName.artist.name);
    });

    it('should use artist name when #text is missing and artist has an mbid (extended response)', function () {
        const extended = generateLastfmTrackObject();
        delete (extended.artist as Partial<typeof extended.artist>)['#text'];
        extended.artist.mbid = '0b0c25f4-f31c-46a5-a4fb-ccbf53d663bd';
        expect(formatPlayObj(extended).data.artists![0].name).to.eq(extended.artist.name);
    });

});

describe('#LFM Error Response Handling', function () {

    it('should catch error and include unexpected json message', async function () {
        await withRequestInterception([
            http.all('https://lfmtest.local/2.0', async () => {
                return HttpResponse.html('<html>You have made too many retries</html>', { status: 429 });
            })
        ], async function () {

            const lfm = new LastfmApiClient('mylfm-client-test', {
                apiKey: '',
                secret: '',
                session: '',
                urlBase: 'https://lfmtest.local/2.0'
            }, {
                logger: loggerTest,
                localUrl: new URL('http://localhost:9078'),
                configDir: '.',
                dataDir: '.',
                version: 'test'
            });

            await lfm.initialize({ name: 'test', sessionKey: 'test' });

            try {
                await lfm.testAuth();
            } catch (e) {
                const cause = findCauseByReference(e, LastFMResponseError);
                expect(cause).is.not.undefined;
                expect(cause!.message).includes('Expected JSON response');
            }
        })();
    });

    it('should catch non-retryable error', async function () {
        await withRequestInterception([
            http.all('https://lfmtest.local/2.0', async () => {
                return HttpResponse.json({ error: { '#text': 'unspecified resource', code: 7 } }, { status: 200 });
            })
        ], async function () {

            const lfm = new LastfmApiClient('mylfm-client-test', {
                apiKey: '',
                secret: '',
                session: '',
                urlBase: 'https://lfmtest.local/2.0'
            }, {
                logger: loggerTest,
                localUrl: new URL('http://localhost:9078'),
                configDir: '.',
                dataDir: '.',
                version: 'test'
            });

            await lfm.initialize({ name: 'test', sessionKey: 'test' });

            try {
                await lfm.testAuth();
            } catch (e) {
                const cause = findCauseByReference(e, SimpleError);
                expect(cause).is.not.undefined;
                expect(cause!.message).includes('Request attempt 1 failed');
            }
        })();
    });
});

const proRequiredResponse = () => HttpResponse.json({ error: 33, message: 'Pro Required - The owner of this API key must have an active Pro subscription to call this method' }, { status: 403 });
const getInfoResponse = () => HttpResponse.json({ user: { name: 'test' } }, { status: 200 });

const internalTestOpts = {
    logger: loggerTest,
    localUrl: new URL('http://localhost:9078'),
    configDir: '.',
    dataDir: '.',
    version: 'test'
};

const testLfmClient = async () => {
    const lfm = new LastfmApiClient('mylfm-client-test', {
        apiKey: '',
        secret: '',
        session: '',
        urlBase: 'https://lfmtest.local/2.0'
    }, internalTestOpts);
    await lfm.initialize({ name: 'test', sessionKey: 'test' });
    return lfm;
}

describe('#LFM Pro API Key Detection', function () {

    it('detects free API key from Pro Required error without retrying', async function () {
        let calls = 0;
        await withRequestInterception([
            http.all('https://lfmtest.local/2.0', async () => {
                calls++;
                return proRequiredResponse();
            })
        ], async function () {
            const lfm = await testLfmClient();
            expect(await lfm.testAuth()).to.be.true;
            expect(lfm.isPro).to.be.false;
            expect(calls).to.eq(1);
        })();
    });

    it('detects Pro API key when getInfo succeeds', async function () {
        await withRequestInterception([
            http.all('https://lfmtest.local/2.0', async () => getInfoResponse())
        ], async function () {
            const lfm = await testLfmClient();
            expect(await lfm.testAuth()).to.be.true;
            expect(lfm.isPro).to.be.true;
        })();
    });

    it('treats suspended API key as unrecoverable auth error', async function () {
        await withRequestInterception([
            http.all('https://lfmtest.local/2.0', async () => HttpResponse.json({ error: 26, message: 'Suspended API key' }, { status: 403 }))
        ], async function () {
            const lfm = await testLfmClient();
            try {
                await lfm.testAuth();
                expect.fail('testAuth should have thrown');
            } catch (e) {
                expect(e).to.be.instanceOf(AuthError);
                expect((e as AuthError).unrecoverable).to.be.true;
            }
            expect(lfm.isPro).to.be.undefined;
        })();
    });

    it('disables pro features and warns once on Scrobbler with free API key', async function () {
        await withRequestInterception([
            http.all('https://lfmtest.local/2.0', async () => proRequiredResponse())
        ], async function () {
            const scrobbler = new LastfmScrobbler('test', { name: 'test', data: { apiKey: '', secret: '' } } as any, internalTestOpts, new EventEmitter(), loggerTest);
            scrobbler.api = await testLfmClient();
            expect(await scrobbler.doAuthentication()).to.be.true;
            expect(scrobbler.preloadScrobbles).to.be.false;
            expect(scrobbler.upstreamRefresh.refreshEnabled).to.be.false;
            await scrobbler.doAuthentication();
            expect(scrobbler.warnings.filter(x => x instanceof LastfmProRequiredError)).to.have.length(1);
        })();
    });

    it('keeps pro features on Scrobbler with Pro API key', async function () {
        await withRequestInterception([
            http.all('https://lfmtest.local/2.0', async () => getInfoResponse())
        ], async function () {
            const scrobbler = new LastfmScrobbler('test', { name: 'test', data: { apiKey: '', secret: '' } } as any, internalTestOpts, new EventEmitter(), loggerTest);
            scrobbler.api = await testLfmClient();
            await scrobbler.doAuthentication();
            expect(scrobbler.preloadScrobbles).to.be.true;
            expect(scrobbler.upstreamRefresh.refreshEnabled).to.be.true;
            expect(scrobbler.warnings).to.have.length(0);
        })();
    });

    it('fails Source auth with unrecoverable error for free API key', async function () {
        await withRequestInterception([
            http.all('https://lfmtest.local/2.0', async () => proRequiredResponse())
        ], async function () {
            const source = new LastfmSource('test', { name: 'test', data: { apiKey: '', secret: '' } } as any, internalTestOpts, new EventEmitter());
            source.api = await testLfmClient();
            try {
                await source.doAuthentication();
                expect.fail('doAuthentication should have thrown');
            } catch (e) {
                expect(e).to.be.instanceOf(AuthError);
                expect((e as AuthError).unrecoverable).to.be.true;
                expect((e as Error).message).to.include('Pro');
            }
        })();
    });
});

/*
* this test is inconsistent (callCount) and i don't know why
*
* it may be due to how the timer/setTimeout works for the bucket or the specific `duration` used
* but it varies between 3 and 4 for callCount
* 
* I know it works in practice so for now gate it behind an ENV
* and remember to test it manually if anything changes in related code
*/

describe('#LFM Rate Limiting', function () {

    before(function () {
        if (process.env.RATE_LIMIT_TEST !== 'true') {
            this.skip();
        }
    });

    it('should limit calls based on rate', async function () {
        let callCount = 0;
        await withRequestInterception([
            http.all('https://lfmtest.local/2.0', async () => {
                callCount++;
                return HttpResponse.json({ user: {name: 'test'} }, { status: 200 });
            })
        ], async function () {

            const lfm = new LastfmApiClient('mylfm-client-test', {
                apiKey: '',
                secret: '',
                session: '',
                urlBase: 'https://lfmtest.local/2.0',
                rateLimit: {points: 1, duration: 0.03}
            }, {
                logger: loggerTest,
                localUrl: new URL('http://localhost:9078'),
                configDir: '.',
                dataDir: '.',
                version: 'test'
            });

            await lfm.initialize({ name: 'test', sessionKey: 'test' });

            //const sp = spy(lfm, 'callApi');
            for(let i = 0; i < 5; i++) {
                lfm.testAuth().then(() => null).catch((e) => {throw e;});
            }
            await sleep(90);
            expect(callCount).to.eq(3);
        })();
    });
});