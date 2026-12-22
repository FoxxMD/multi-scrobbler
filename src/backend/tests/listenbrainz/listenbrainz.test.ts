import { loggerTest } from "@foxxmd/logging";
import { assert, expect } from 'chai';
import dayjs from "dayjs";
import { describe, it } from 'mocha';
import { delay, http, HttpResponse } from "msw";
import sinon from 'sinon';
import request from 'superagent';
import { NO_DEVICE } from "../../../core/Atomic.ts";
import type { PlayObject } from "../../../core/PlaySchema.ts";
import { UpstreamError } from "../../common/errors/UpstreamError.ts";

import { ListenbrainzApiClient, listenResponseToPlay, listenPayloadToPlay } from "../../common/vendor/ListenbrainzApiClient.ts";
import { playToListenPayload } from '../../common/vendor/listenbrainz/lzUtils.ts';
import type {AdditionalTrackInfoResponse, ListenPayload, ListenResponse} from '../../../core/vendor/listenbrainz/interfaces.ts';
import type {ExpectedResults} from "../utils/interfaces.ts";
import { withRequestInterception } from "../utils/networking.ts";
import { segmentByReferenceArtists } from "../../utils/CreditPipeline.ts";
import artistWithProperJoiner from './correctlyMapped/artistProperHasJoinerInName.json' with { type: "json" };
// correct mappings
import multiArtistInArtistName from './correctlyMapped/multiArtistInArtistName.json' with { type: "json" };
import multiArtistsInTrackName from './correctlyMapped/multiArtistInTrackName.json' with { type: "json" };
import multiMappedArtistsWithSingleUserArtist from './correctlyMapped/multiArtistMappingWithSingleRecordedArtist.json' with { type: "json" };
import noArtistMapping from './correctlyMapped/noArtistMapping.json' with { type: "json" };
import normalizedValues from './correctlyMapped/normalizedName.json' with { type: "json" };
import slightlyDifferentNames from './correctlyMapped/trackNameSlightlyDifferent.json' with { type: "json" };

// incorrect mappings
import incorrectMultiArtistsTrackName from './incorrectlyMapped/multiArtistsInTrackName.json' with { type: "json" };
import veryWrong from './incorrectlyMapped/veryWrong.json' with { type: "json" };
import partialArtistMatch from './incorrectlyMapped/partialArtistMatch.json' with { type: "json" };
import unusualJoinPhrases from './correctlyMapped/unusualJoinPhrases.json' with { type: "json" };
import { generatePlay } from "../../../core/tests/utils/PlayTestUtils.ts";
import { nameToCredit, creditsToNames, namesToCredits, creditMbid } from "../../../core/MusicMetadata.ts";
import { playStateFromRequest } from "../../sources/EndpointListenbrainzSource.ts";

interface LZTestFixture {
    data: ListenResponse
    expected: ExpectedResults
}
describe('#PlayParse Listenbrainz Listen Parsing', function () {

    describe('When user-submitted artist/track do NOT match MB mappings', function() {
        it('Uses user submitted values when no artist mappings', async function () {
            for(const test of noArtistMapping as unknown as LZTestFixture[]) {
                const play = listenResponseToPlay(test.data);
                assert.equal(play.data.track?.name, test.expected.track);
                assert.sameDeepMembers(creditsToNames(play.data.artists!), test.expected.artists);
            }
        });

        it('Uses user-submitted values when when either mapped track/artist do not match', async function () {
            for(const test of veryWrong as unknown as LZTestFixture[]) {
                const play = listenResponseToPlay(test.data);
                assert.equal(play.data.track?.name, test.expected.track);
                assert.sameDeepMembers( creditsToNames(play.data.artists!), test.expected.artists);
            }
        });

        it('Uses user-submitted values when mapped artists only partially explain user artist', async function () {
            for(const test of partialArtistMatch as unknown as LZTestFixture[]) {
                const play = listenResponseToPlay(test.data);
                assert.equal(play.data.track?.name, test.expected.track);
                assert.sameDeepMembers(creditsToNames(play.data.artists!), test.expected.artists);
            }
        });

        it('Should extract additional artists from track name', async function () {
            for(const test of incorrectMultiArtistsTrackName as unknown as LZTestFixture[]) {
                const play = listenResponseToPlay(test.data);
                assert.equal(play.data.track?.name, test.expected.track);
                assert.sameDeepMembers(creditsToNames(play.data.artists!), test.expected.artists);
            }
        });
    })


    describe('#PlayParse When user-submitted artist/track matches a MB mapped value', function() {

        it('Detects slightly different track names as equal', async function () {
            for(const test of slightlyDifferentNames as unknown as LZTestFixture[]) {
                const play = listenResponseToPlay(test.data);
                assert.equal(play.data.track?.name, test.expected.track);
                assert.sameDeepMembers(creditsToNames(play.data.artists!), test.expected.artists);
            }
        });

        it('Preserves unused additional_info properties in meta.brainz.additionalInfo', async function () {
            const listen: ListenResponse = {
                listened_at: 1700000000,
                track_metadata: {
                    track_name: 'My Song',
                    artist_name: 'My Artist',
                    additional_info: {
                        duration: 200,
                        my_custom_prop: 'custom',
                        nested_custom: {a: 1, b: ['x']},
                    }
                }
            };
            const play = listenResponseToPlay(listen);
            const additionalInfo = play.data.meta?.brainz?.additionalInfo;
            expect(additionalInfo).to.exist;
            expect(additionalInfo).to.deep.include({
                my_custom_prop: 'custom',
                nested_custom: {a: 1, b: ['x']},
            });
        });

        it('Uses mapped release group MBID', async function () {
            const listen: ListenResponse = {
                listened_at: 1700000000,
                track_metadata: {
                    track_name: 'My Song',
                    artist_name: 'My Artist',
                    release_name: 'My Album',
                    additional_info: {},
                    mbid_mapping: {
                        recording_name: 'My Song',
                        artists: [{artist_credit_name: 'My Artist', artist_mbid: '1d0c7c8b-6e2c-4b8b-9a3d-3f1e1f6c2a11', join_phrase: ''}],
                        recording_mbid: 'b802961e-5371-4d8f-b356-8f58b57e2884',
                        release_mbid: 'ae1c552a-0231-4659-95f3-37eaf5039ba8',
                        release_group_mbid: 'aad8a495-d447-477f-b4eb-15bef65aa311',
                    }
                }
            };
            const play = listenResponseToPlay(listen);
            expect(creditMbid(play.data.album, 'release')).eq('ae1c552a-0231-4659-95f3-37eaf5039ba8');
            expect(creditMbid(play.data.album, 'release-group')).eq('aad8a495-d447-477f-b4eb-15bef65aa311');
        });

        it('Uses all mapped artists', async function () {
            for(const test of multiMappedArtistsWithSingleUserArtist as unknown as LZTestFixture[]) {
                const play = listenResponseToPlay(test.data);
                assert.equal(play.data.track?.name, test.expected.track);
                assert.sameDeepMembers(creditsToNames(play.data.artists!), test.expected.artists);
            }
        });

        it('Respects artists with joiner symbols in proper names', async function () {
            for(const test of artistWithProperJoiner as unknown as LZTestFixture[]) {
                const play = listenResponseToPlay(test.data);
                assert.equal(play.data.track?.name, test.expected.track);
                assert.sameDeepMembers( creditsToNames(play.data.artists!), test.expected.artists);
            }
        });

        it('Detects user-submitted artists have joiners', async function () {
            for(const test of multiArtistInArtistName as unknown as LZTestFixture[]) {
                const play = listenResponseToPlay(test.data);
                assert.equal(play.data.track?.name, test.expected.track);
                assert.sameDeepMembers(creditsToNames(play.data.artists!), test.expected.artists);
            }
        });

        it('Detects artists in user-submitted track', async function () {
            for(const test of multiArtistsInTrackName as unknown as LZTestFixture[]) {
                const play = listenResponseToPlay(test.data);
                assert.equal(play.data.track?.name, test.expected.track);
                assert.sameDeepMembers(creditsToNames(play.data.artists!), test.expected.artists);
            }
        });

        it('Uses mapped artists when user artist is fully explained by mapped artists and joiners', async function () {
            for(const test of unusualJoinPhrases as unknown as LZTestFixture[]) {
                const play = listenResponseToPlay(test.data);
                assert.equal(play.data.track?.name, test.expected.track);
                assert.deepEqual(creditsToNames(play.data.artists!), test.expected.artists);
                const mappings = test.data.track_metadata.mbid_mapping!.artists!;
                for(const artist of play.data.artists!) {
                    assert.equal(creditMbid(artist, 'artist'), mappings.find(x => x.artist_credit_name === artist.name)?.artist_mbid);
                }
            }
        });

        it('Does not segment when a user word is only symbols', async function () {
            assert.isUndefined(segmentByReferenceArtists('Foo & !!!', [{name: 'Foo', joinPhrase: ''}]));
            assert.deepEqual(segmentByReferenceArtists('Foo & Bar', [{name: 'Foo', joinPhrase: ' & '}, {name: 'Bar', joinPhrase: ''}]), ['Foo', 'Bar']);
        });

        it('Detects and uses normalized artist/track names', async function () {
            for(const test of normalizedValues as unknown as LZTestFixture[]) {
                const play = listenResponseToPlay(test.data);
                assert.equal(play.data.track?.name, test.expected.track);
                assert.sameDeepMembers(creditsToNames(play.data.artists!), test.expected.artists);
            }
        });
    });
});

describe('Listenbrainz Response Behavior', function() {

    const client = new ListenbrainzApiClient('test',
        {
            token: 'test',
            username: 'test'
        }, {logger: loggerTest});

    it('Should recognize bad requests as non-showstopping',withRequestInterception(
        [
            http.post('https://api.listenbrainz.org/1/submit-listens', () => {
                return HttpResponse.json({code: 400, error: 'artist_mbids MBID format invalid'}, {status: 400});
            })
        ],
        async function() {
            const play: PlayObject = {
                data: {
                    artists: namesToCredits(['Celldweller']),
                    album: nameToCredit('The Complete Cellout, Volume 01'),
                    track: nameToCredit('Frozen'),
                    duration: 299,
                    playDate: dayjs(),
                    meta: {
                        brainz: {
                            // @ts-expect-error wrong on purpose
                            artist: 'fad8967c-a327-4af5-a64a-d4de66ece652;100846a7-06f6-4129-97ce-4409b9a9a311',
                            album: '2eb6a8fb-14f6-436e-9bdf-2f9d0d8cbae0',
                            recording: '677862e0-3603-4120-8c44-ee9a70893647',
                            releaseGroup: 'bd3bb964-6da7-4d59-b0aa-f8bf639cd419'
                        }
                    }
                },
                meta: {
                }
            }
            try {
                await client.submitListen(play);
            } catch (e: any) {
                assert.isTrue(e instanceof UpstreamError);
                assert.isTrue(e.showStopper === false);
            }
        }
    ));

    it('Should retry non bad-requests',async function () {
        await withRequestInterception(
        [
            http.post('https://api.listenbrainz.org/1/submit-listens', function* () {
                let hit = false;

                while(!hit) {
                    hit = true;
                    yield HttpResponse.text('Gateway', {status: 503});
                }
                return HttpResponse.text('OK', {status: 200});
            })
        ],
        async function() {
            const play: PlayObject = {
                data: {
                    artists: namesToCredits(['Celldweller']),
                    album: nameToCredit('The Complete Cellout, Volume 01'),
                    track: nameToCredit('Frozen'),
                    duration: 299,
                    playDate: dayjs(),
                    meta: {
                        brainz: {
                            // @ts-expect-error wrong on purpose
                            artist: 'fad8967c-a327-4af5-a64a-d4de66ece652;100846a7-06f6-4129-97ce-4409b9a9a311',
                            album: '2eb6a8fb-14f6-436e-9bdf-2f9d0d8cbae0',
                            recording: '677862e0-3603-4120-8c44-ee9a70893647',
                            releaseGroup: 'bd3bb964-6da7-4d59-b0aa-f8bf639cd419'
                        }
                    }
                },
                meta: {
                }
            }
            const res = await client.submitListen(play);
            expect(res.response).eq('OK');
        }
    )();
    });

    it('Should throw auth error when validate-token is a 2xx response but reports invalid token', async function () {
        await withRequestInterception(
        [
            http.get('https://api.listenbrainz.org/1/validate-token', () => HttpResponse.json({code: 0, valid: false}, {status: 200}))
        ],
        async function() {
            await expect(client.testAuth()).to.be.rejected;
        }
    )();
    })

    const listensResponse = () => HttpResponse.json({payload: {count: 0, listens: []}});

    it('Should retry getting listens when a 200 response is missing the payload', async function () {
        let requests = 0;
        await withRequestInterception(
        [
            http.get('https://api.listenbrainz.org/1/user/test/listens', () => {
                requests++;
                return requests === 1 ? HttpResponse.text('', {status: 200}) : listensResponse();
            })
        ],
        async function() {
            const res = await client.getUserListens();
            expect(res.count).eq(0);
            expect(requests).eq(2);
        }
    )();
    });

    it('Should retry getting listens when the response times out', async function () {
        let attempts = 0;
        const proto = (request as any).Request.prototype;
        const timeout = proto.timeout;
        const stub = sinon.stub(proto, 'timeout').callsFake(function (this: unknown, opts: unknown) {
            attempts++;
            return timeout.call(this, attempts === 1 ? {response: 5} : opts);
        });
        try {
            await withRequestInterception(
            [
                http.get('https://api.listenbrainz.org/1/user/test/listens', async () => {
                    if (attempts === 1) {
                        await delay('infinite');
                    }
                    return listensResponse();
                })
            ],
            async function() {
                const res = await client.getUserListens();
                expect(res.count).eq(0);
                expect(attempts).eq(2);
            }
        )();
        } finally {
            stub.restore();
        }
    });
});

describe('#PlayParse Listenbrainz playId', function() {

    const listen = (listened_at: number, msid?: string): ListenPayload => ({
        listened_at,
        track_metadata: {artist_name: 'Artist A', track_name: 'Track A', additional_info: {recording_msid: msid}}
    });

    it('Differs for the same MSID at different listened_at', function() {
        const a = listenPayloadToPlay(listen(1000, 'msid-1'));
        const b = listenPayloadToPlay(listen(2000, 'msid-1'));
        expect(a.meta.playId).to.not.eq(b.meta.playId);
    });

    it('Is stable for the same MSID and listened_at', function() {
        expect(listenPayloadToPlay(listen(1000, 'msid-1')).meta.playId).eq(listenPayloadToPlay(listen(1000, 'msid-1')).meta.playId);
    });

    it('Is undefined without an MSID', function() {
        expect(listenPayloadToPlay(listen(1000)).meta.playId).is.undefined;
    });
});

describe('Listenbrainz Endpoint Behavior', function() {

    it('Passes through unused additionalInfo properties to additional_info', function() {
        const play = generatePlay({artists: namesToCredits(['Artist A']), albumArtists: []});
        play.data.meta = {brainz: {additionalInfo: {my_custom_prop: 'custom', nested_custom: {a: 1}, recording_msid: 'msid-123'} as AdditionalTrackInfoResponse}};

        const info = playToListenPayload(play).track_metadata.additional_info!;

        expect(info).to.deep.include({my_custom_prop: 'custom', nested_custom: {a: 1}, recording_msid: 'msid-123'});
    });

    it('Does not let passed-through additionalInfo overwrite explicitly transformed properties', function() {
        const play = generatePlay({artists: namesToCredits(['Artist A']), albumArtists: []});
        play.meta.mediaPlayerName = 'Real Player';
        play.meta.musicService = 'Spotify';
        play.data.meta = {brainz: {additionalInfo: {
            media_player: 'Stale Player',
            music_service: 'stale.com',
            artist_names: ['Stale Artist'],
            submission_client: 'stale-client',
            my_custom_prop: 'custom'
        } as AdditionalTrackInfoResponse}};

        const info = playToListenPayload(play).track_metadata.additional_info! as Record<string, unknown>;

        expect(info.media_player).eq('Real Player');
        expect(info.music_service).eq('spotify.com');
        expect(info.artist_names).eql(['Artist A']);
        expect(info.submission_client).eq('multi-scrobbler');
        expect(info.my_custom_prop).eq('custom');
    });

    it('Should combine artist and artist_names', function() {

        const play = generatePlay({artists: namesToCredits(['Artist A']), albumArtists: []});
        const submitPayload = playToListenPayload(play);

        const additionalArtists = [...submitPayload.track_metadata.additional_info!.artist_names!, 'Artist B'];

        submitPayload.track_metadata.additional_info!.artist_names = additionalArtists;

        const playFromPayload = listenPayloadToPlay(submitPayload);

        expect(creditsToNames(playFromPayload.data.artists!)).to.be.eql(additionalArtists)
        
    });

    it('Should combine artist and artist_names into a unique array', function() {

        const play = generatePlay({artists: namesToCredits(['Artist A']), albumArtists: []});
        const submitPayload = playToListenPayload(play);

        const additionalArtists = ['Artist A', 'Artist B'];

        submitPayload.track_metadata.additional_info!.artist_names = additionalArtists;

        const playFromPayload = listenPayloadToPlay(submitPayload);

        expect(creditsToNames(playFromPayload.data.artists!)).to.be.eql(['Artist A', 'Artist B'])
        
    });

    it('Should prefer music_service_name from Brainz additionalInfo over source', function() {
        const play = generatePlay(
            {
                artists: namesToCredits(['Artist A']),
                albumArtists: [],
                meta: {
                    brainz: {
                        additionalInfo: {
                            music_service_name: 'Spotify'
                        }
                    }
                }
            },
            {source: 'Plex'}
        );

        const submitPayload = playToListenPayload(play);

        expect(
            submitPayload.track_metadata.additional_info!.music_service_name
        ).to.be.eql('Spotify');
    });


    it('Should set music_service_name from source', function() {

        const play = generatePlay({artists: namesToCredits(['Artist A']), albumArtists: []}, {source: 'Plex'});
        const submitPayload = playToListenPayload(play);

        expect(submitPayload.track_metadata.additional_info!.music_service_name).to.be.eql('Plex')
        
    });

    it('Should not include any device info as media_player by default', function() {

        const play = generatePlay({artists: namesToCredits(['Artist A']), albumArtists: []}, {deviceId: 'a1b2c3d4e5-iPhone'});
        const submitPayload = playToListenPayload(play);

        expect(submitPayload.track_metadata.additional_info!.media_player).to.be.undefined;

    });

    it('Should submit the allowlist KEY, never the raw device id, when the label is empty', function() {

        const play = generatePlay({artists: namesToCredits(['Artist A']), albumArtists: []}, {deviceId: 'a1b2c3d4e5-iPhone'});
        const submitPayload = playToListenPayload(play, {allowDeviceList: {'iphone': ''}});

        expect(submitPayload.track_metadata.additional_info!.media_player).to.be.eql('iphone');

    });

    it('Should submit the allowlist LABEL when the key has one', function() {

        const play = generatePlay({artists: namesToCredits(['Artist A']), albumArtists: []}, {deviceId: 'a1b2c3d4e5-iPhone'});
        const submitPayload = playToListenPayload(play, {allowDeviceList: {'a1b2c3d4e5': 'phone'}});

        expect(submitPayload.track_metadata.additional_info!.media_player).to.be.eql('phone');

    });

    it('Should prefer the most specific (longest) matching key regardless of order', function() {

        const play = generatePlay({artists: namesToCredits(['Artist A']), albumArtists: []}, {deviceId: 'a1b2c3d4e5-iPhone'});
        const submitPayload = playToListenPayload(play, {allowDeviceList: {'iphone': '', 'a1b2c3d4e5-iphone': 'kitchen ipad'}});

        expect(submitPayload.track_metadata.additional_info!.media_player).to.be.eql('kitchen ipad');

    });

    it('Should not report devices that are not enumerated in the allowlist', function() {

        const play = generatePlay({artists: namesToCredits(['Artist A']), albumArtists: []}, {deviceId: 'SmithsLivingRoom-Roku'});
        const submitPayload = playToListenPayload(play, {allowDeviceList: {'iphone': '', 'android-auto': ''}});

        expect(submitPayload.track_metadata.additional_info!.media_player).to.be.undefined;

    });

    it('Should not report a device when the device is not known', function() {

        const play = generatePlay({artists: namesToCredits(['Artist A']), albumArtists: []}, {deviceId: NO_DEVICE});
        const submitPayload = playToListenPayload(play, {allowDeviceList: {[NO_DEVICE.toLocaleLowerCase()]: ''}});

        expect(submitPayload.track_metadata.additional_info!.media_player).to.be.undefined;

    });

    it('Should prefer mediaPlayerName over the allowlist label for media_player', function() {

        const play = generatePlay({artists: namesToCredits(['Artist A']), albumArtists: []}, {deviceId: 'a1b2c3d4e5-iPhone', mediaPlayerName: 'Rhythmbox'});
        const submitPayload = playToListenPayload(play, {allowDeviceList: {'iphone': ''}});

        expect(submitPayload.track_metadata.additional_info!.media_player).to.be.eql('Rhythmbox');

    });

    it('Should not include any device info as media_player by default', function() {

        const play = generatePlay({artists: namesToCredits(['Artist A']), albumArtists: []}, {deviceId: 'a1b2c3d4e5-iPhone'});
        const submitPayload = playToListenPayload(play);

        expect(submitPayload.track_metadata.additional_info!.media_player).to.be.undefined;

    });

    it('Should submit the allowlist KEY, never the raw device id, when the label is empty', function() {

        const play = generatePlay({artists: namesToCredits(['Artist A']), albumArtists: []}, {deviceId: 'a1b2c3d4e5-iPhone'});
        const submitPayload = playToListenPayload(play, {allowDeviceList: {'iphone': ''}});

        expect(submitPayload.track_metadata.additional_info!.media_player).to.be.eql('iphone');

    });

    it('Should submit the allowlist LABEL when the key has one', function() {

        const play = generatePlay({artists: namesToCredits(['Artist A']), albumArtists: []}, {deviceId: 'a1b2c3d4e5-iPhone'});
        const submitPayload = playToListenPayload(play, {allowDeviceList: {'a1b2c3d4e5': 'phone'}});

        expect(submitPayload.track_metadata.additional_info!.media_player).to.be.eql('phone');

    });

    it('Should prefer the most specific (longest) matching key regardless of order', function() {

        const play = generatePlay({artists: namesToCredits(['Artist A']), albumArtists: []}, {deviceId: 'a1b2c3d4e5-iPhone'});
        const submitPayload = playToListenPayload(play, {allowDeviceList: {'iphone': '', 'a1b2c3d4e5-iphone': 'kitchen ipad'}});

        expect(submitPayload.track_metadata.additional_info!.media_player).to.be.eql('kitchen ipad');

    });

    it('Should not report devices that are not enumerated in the allowlist', function() {

        const play = generatePlay({artists: namesToCredits(['Artist A']), albumArtists: []}, {deviceId: 'SmithsLivingRoom-Roku'});
        const submitPayload = playToListenPayload(play, {allowDeviceList: {'iphone': '', 'android-auto': ''}});

        expect(submitPayload.track_metadata.additional_info!.media_player).to.be.undefined;

    });

    it('Should not report a device when the device is not known', function() {

        const play = generatePlay({artists: namesToCredits(['Artist A']), albumArtists: []}, {deviceId: NO_DEVICE});
        const submitPayload = playToListenPayload(play, {allowDeviceList: {[NO_DEVICE.toLocaleLowerCase()]: ''}});

        expect(submitPayload.track_metadata.additional_info!.media_player).to.be.undefined;

    });

    it('Should prefer mediaPlayerName over the allowlist label for media_player', function() {

        const play = generatePlay({artists: namesToCredits(['Artist A']), albumArtists: []}, {deviceId: 'a1b2c3d4e5-iPhone', mediaPlayerName: 'Rhythmbox'});
        const submitPayload = playToListenPayload(play, {allowDeviceList: {'iphone': ''}});

        expect(submitPayload.track_metadata.additional_info!.media_player).to.be.eql('Rhythmbox');

    });

    it('Should use artist_names if provided, rather than parse artist from string', function () {

        const playFromPayload = listenPayloadToPlay(submit);

        expect(creditsToNames(playFromPayload.data.artists!)).to.be.eql(submit.track_metadata.additional_info!.artist_names);

    });

    it('does not include artist_name if artists were extracted from string', function() {
        const payload = {
            "listened_at": 1791895981,
            "track_metadata": {
                "artist_name": "Alohaii feat. Rachie",
                "track_name": "Heart Of Glass",
                "release_name": "SUMMERTIDE",
                "additional_info": {
                    "artist_mbids": [
                        "a611433b-c2bb-4ba2-be28-775a079e93c6",
                        "745a0c93-a487-4650-ab05-07c4eb9234a2"
                    ],
                    "release_mbid": "560db4c2-5af5-4ef0-a9e0-b56fca3d8bea",
                    "release_group_mbid": "e5a74679-1883-45cb-b776-8b7aee879760",
                    "recording_mbid": "3d4a73ff-3956-4d6b-b423-b1c079775dcf",
                    "duration_ms": 217433,
                    "track_mbid": "c3fda34b-31e1-4e9a-af76-85e3dd08b09f",
                    "tracknumber": 4
                }
            }
        }
        const state = playStateFromRequest({listen_type: 'single', payload: [payload]});
        expect(state[0].play.data.artists?.some(x => x.name === 'Alohaii')).is.true;
        expect(state[0].play.data.artists?.some(x => x.name === 'Rachie')).is.true;
    });

    it('Should not set duration_played to 0', function() {

        const fractionPlayed = generatePlay({listenedFor: 0.5});
        const fractionPayload = playToListenPayload(fractionPlayed);
        expect(fractionPayload.track_metadata.additional_info!.duration_played).to.be.undefined;

        const zeroPlayed = generatePlay({listenedFor: 0});
        const zeroPayload = playToListenPayload(zeroPlayed);
        expect(zeroPayload.track_metadata.additional_info!.duration_played).to.be.undefined;

    });

    it('Should only set duration_played to positive integer', function() {

        const fractionPlayed = generatePlay({listenedFor: 3.5});
        const fractionPayload = playToListenPayload(fractionPlayed);
        expect(fractionPayload.track_metadata.additional_info!.duration_played).to.eq(3);

        const intPlayed = generatePlay({listenedFor: 5});
        const intPayload = playToListenPayload(intPlayed);
        expect(intPayload.track_metadata.additional_info!.duration_played).to.eq(5)

    });

    it('Should not set both duration and duration_ms', function() {

        const withDuration = generatePlay({duration: 317, meta: {brainz: {additionalInfo: {duration_ms: 316890}}}});
        const withDurationInfo = playToListenPayload(withDuration).track_metadata.additional_info!;
        expect(withDurationInfo.duration).to.eq(317);
        expect(withDurationInfo.duration_ms).to.be.undefined;

        const onlyMs = generatePlay({duration: undefined, meta: {brainz: {additionalInfo: {duration_ms: 316890}}}});
        const onlyMsInfo = playToListenPayload(onlyMs).track_metadata.additional_info!;
        expect(onlyMsInfo.duration).to.be.undefined;
        expect(onlyMsInfo.duration_ms).to.eq(316890);

    });

});


const submit: ListenPayload = {
    track_metadata: {
        artist_name: "Télépopmusik feat. Mau",
        track_name: "15 Minutes",
        release_name: "Angel Milk",
        additional_info: {
            submission_client: "navidrome",
            submission_client_version: "0.58.5 (131c0c56)",
            tracknumber: 15,
            artist_names: [
                "Télépopmusik",
                "Mau",
            ],
            artist_mbids: [
                "265f242e-cf4e-4fbe-a3fe-43112387172f",
                "",
            ],
            recording_mbid: "69864bde-4958-484e-bbeb-f9d8f06eb932",
            release_mbid: "90e011e2-1a3b-483c-9684-355601689c0f",
            release_group_mbid: "d1456679-3901-30a6-929c-39d6d84f49a0",
            duration_ms: 939020,
        },
    },
};