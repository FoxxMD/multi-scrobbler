import chai, { assert, expect } from 'chai';
import {spy, stub} from 'sinon';
import asPromised from 'chai-as-promised';
import clone from 'clone';
import dayjs from "dayjs";
import { describe, it } from 'mocha';
import { http, HttpResponse } from 'msw';
import pEvent from 'p-event';
import { COMPONENT_AUTH_TYPE, INGRESS_QUEUE, QUEUE_STATUS_FAILED, SOURCE_SOT } from "../../../core/Atomic.ts";
import type { PlayObject } from "../../../core/PlaySchema.ts";
import { sleep, sortByOldestPlayDate } from "../../utils.ts";
import { COMPONENT_STATE } from "../../../core/Api.ts";
import { genGroupIdStr } from '../../../core/PlayUtils.ts';
import mixedDuration from '../plays/mixedDuration.json' with { type: 'json' };
import withDuration from '../plays/withDuration.json' with { type: 'json' };
import { MockNetworkError, withRequestInterception } from "../utils/networking.ts";
import { generatePlay, generatePlayPlatformId, generatePlays, generateSourcePlayerObj, normalizePlays } from "../../../core/tests/utils/PlayTestUtils.ts";
import MockDate from 'mockdate';

import { NowPlayingScrobbler, TestAuthScrobbler, TestScrobbler } from "./TestScrobbler.ts";
import { CachedFetchError } from '../../common/errors/MSErrors.ts';
import { type PaginatedTimeRangeOptions, REFRESH_STALE_DEFAULT } from '../../common/infrastructure/Atomic.ts';
import type {PlayPlatformId, QueueContext} from '../../../core/Atomic.ts';
import { shuffleArray } from '../../utils/DataUtils.ts';
import { DEFAULT_CONSOLIDATE_DURATION, groupPlaysToTimeRanges, HISTORICAL_BUCKET_DURATION, HISTORICAL_BUCKET_FETCH_MAX, HISTORICAL_BUCKET_PADDING, historicalBucketRange } from '../../utils/ListenFetchUtils.ts';
import { asPlay } from '../../../core/PlayMarshalUtils.ts';
import { getRoot } from '../../ioc.ts';
import { transientCache } from '../utils/TransientTestUtils.ts';
import { generateArray } from '../../../core/DataUtils.ts';
import type {RepositoryCreatePlayOpts} from '../../common/database/drizzle/repositories/PlayRepository.ts';
import { fixtureCreatePlay } from '../utils/databaseFixtures.ts';
import { jobs, playMirrors } from '../../common/database/drizzle/schema/schema.ts';
import { isAbortError } from 'abort-controller-x';
import { nameToCredit } from "../../../core/MusicMetadata.ts";
import { namesToCredits } from "../../../core/MusicMetadata.ts";
import ScrobbleClients from '../../scrobblers/ScrobbleClients.ts';
import { WildcardEmitter } from '../../common/WildcardEmitter.ts';
import type { CommonClientConfig } from '../../common/infrastructure/config/client/index.ts';
import { loggerNoop } from '../../common/MaybeLogger.ts';
import type { MSBackendEventMap } from '../../common/infrastructure/MSBackendEventMap.ts';
import type { SimpleIntervalJob } from 'toad-scheduler';

chai.use(asPromised);

const firstPlayDate = dayjs().subtract(1, 'hour');
const olderFirstPlayDate = dayjs().subtract(4, 'hour');

const withDurPlays = withDuration.map(asPlay);
// mixed duration fixtures are missing meta, not used for tests
const mixedDurPlays = mixedDuration.map(x => asPlay({meta: {}, ...x}));
const normalizedWithDur = normalizePlays(withDurPlays, {initialDate: firstPlayDate});
const normalizedWithMixedDur = normalizePlays(mixedDurPlays, {initialDate: firstPlayDate});

const normalizedWithMixedDurOlder = normalizePlays(mixedDurPlays, {initialDate: olderFirstPlayDate});

const generateTestScrobbler = async (config?: CommonClientConfig) => {
    const testScrobbler = new TestScrobbler(config);
    testScrobbler.verboseOptions = {
        match: {
            onMatch: true,
            onNoMatch: true,
            confidenceBreakdown: true
        }
    };
    await testScrobbler.initialize();
    return testScrobbler;
}

describe('Networking', function () {

    describe('Authentication', function () {
        it('Should set as authenticated if doAuthentication does not throw and returns true',
            withRequestInterception(
                [
                    http.get('http://example.com', () => {
                            // https://github.com/mswjs/msw/issues/1819#issuecomment-1789364174
                            // already using DOM though, not sure why it doesn't fix itself
                            return new HttpResponse(null, {status: 200});
                        }
                    )
                ],
                async function() {
                    const authScrobbler = new TestAuthScrobbler();
                    await authScrobbler.testAuth();
                    assert.isFalse(authScrobbler.authGated());
                }
            ));

        it('Should set as unauthenticated with possibility to retry if error is network related',
            withRequestInterception(
                [
                    http.get('http://example.com', () => {
                            throw new MockNetworkError('EAI_AGAIN');
                        }
                    )
                ],
                async function() {
                    const authScrobbler = new TestAuthScrobbler();
                    try {
                        await authScrobbler.initialize();
                    } catch (e) { /* empty */ }
                    assert.isTrue(authScrobbler.authGated());
                    assert.isFalse(authScrobbler.hasUnrecoverableAuthFailure());
                }
            ));

        it('Should set as unauthenticated with no possibility to retry if error is not network related',
            withRequestInterception(
                [
                    http.get('http://example.com', () => {
                            return HttpResponse.json({error: 'Invalid API Key'}, {status: 401});
                        }
                    )
                ],
                async function() {
                    const authScrobbler = new TestAuthScrobbler();
                    try {
                        await authScrobbler.initialize();
                    } catch (e) { /* empty */ }
                    assert.isTrue(authScrobbler.authGated());
                    assert.isTrue(authScrobbler.hasUnrecoverableAuthFailure());
                }
            ));
    });
});

describe('Detects duplicate and unique scrobbles from client recent history', function () {

    describe('When scrobble is unique', function () {

        it('It is not detected as duplicate when play date is newer than most recent', async function () {

            await using testScrobbler = await generateTestScrobbler();
            testScrobbler.testRecentScrobbles = normalizedWithMixedDur;

            const newScrobble = generatePlay({
                playDate: normalizedWithMixedDur[normalizedWithMixedDur.length - 1].data.playDate!.add(70, 'seconds')
            });

            assert.isFalse((await testScrobbler.alreadyScrobbled(newScrobble))[0]);
            return;
        });

        it('It is not detected as duplicate when play date is close to an existing scrobble', async function () {

            await using testScrobbler = await generateTestScrobbler();
            testScrobbler.testRecentScrobbles = normalizedWithMixedDur;

            const newScrobble = generatePlay({
                playDate: normalizedWithMixedDur[normalizedWithMixedDur.length - 3].data.playDate!.add(3, 'seconds')
            });

            assert.isFalse((await testScrobbler.alreadyScrobbled(newScrobble))[0]);
        });

        it('It handles unique detection when no existing scrobble matches above a score of 0', async function () {

            await using testScrobbler = await generateTestScrobbler();
            testScrobbler.testRecentScrobbles = normalizedWithMixedDur;

                const uniquePlay = generatePlay({
                    artists: namesToCredits(["２８１４"]),
                    track: nameToCredit("新宿ゴールデン街"),
                    duration: 130,
                    playDate: normalizedWithMixedDur[normalizedWithMixedDur.length - 3].data.playDate!.add(6, 'minutes')
                });

                await assert.isFulfilled( testScrobbler.alreadyScrobbled(uniquePlay))
                assert.isFalse((await testScrobbler.alreadyScrobbled(uniquePlay))[0])
        });
    });

    describe('When scrobble track/artist/album matches existing but is a new scrobble', function () {

        it('Is not detected as duplicate when artist is same, time is similar, but track is different', async function () {

            await using testScrobbler = await generateTestScrobbler();
            testScrobbler.testRecentScrobbles = normalizedWithMixedDur;

            const diffPlay = clone(normalizedWithMixedDur[1]);
            diffPlay.data.playDate = diffPlay.data.playDate!.add(9, 's');
            diffPlay.data.track = nameToCredit('A Totally Different Track')

            assert.isFalse((await testScrobbler.alreadyScrobbled(diffPlay))[0]);
        });

        it('Is not detected as duplicate when track is same, time is similar, but artist is different', async function () {

            await using testScrobbler = await generateTestScrobbler();
            testScrobbler.testRecentScrobbles = normalizedWithMixedDur;

            const diffPlay = clone(normalizedWithMixedDur[1]);
            diffPlay.data.playDate = diffPlay.data.playDate!.add(9, 's');
            diffPlay.data.artists = namesToCredits(['A Different Artist']);

            assert.isFalse((await testScrobbler.alreadyScrobbled(diffPlay))[0]);
        });


        it('Is not detected as duplicate when play date is different by more than 10 seconds (high granularity source)', async function () {

            await using testScrobbler = await generateTestScrobbler();
            testScrobbler.testRecentScrobbles = normalizedWithMixedDur;

            const timeOffPos = clone(normalizedWithMixedDur[normalizedWithMixedDur.length - 1]);
            timeOffPos.data.playDate = timeOffPos.data.playDate!.add(11, 's');

            const timeOffNeg = clone(normalizedWithMixedDur[normalizedWithMixedDur.length - 1]);
            timeOffNeg.data.playDate = timeOffNeg.data.playDate!.subtract(11, 's');

            assert.isFalse((await testScrobbler.alreadyScrobbled(timeOffPos))[0]);
            assert.isFalse((await testScrobbler.alreadyScrobbled(timeOffNeg))[0]);
        });

        it('Is not detected as duplicate when play date is different by more than 60 seconds (low granularity source)', async function () {

            const recent = normalizePlays(mixedDurPlays, {
                initialDate: firstPlayDate,
                defaultMeta: {source: 'subsonic'}
            });
            await using testScrobbler = await generateTestScrobbler();
            testScrobbler.testRecentScrobbles = recent;

            const timeOffPos = clone(recent[recent.length - 1]);
            timeOffPos.data.playDate = timeOffPos.data.playDate!.add(61, 's');

            const timeOffNeg = clone(recent[recent.length - 1]);
            timeOffNeg.data.playDate = timeOffNeg.data.playDate!.subtract(61, 's');

            assert.isFalse((await testScrobbler.alreadyScrobbled(timeOffPos))[0]);
            assert.isFalse((await testScrobbler.alreadyScrobbled(timeOffNeg))[0]);
        });

        describe('When existing has duration', function () {

            it('A track with continuity to the previous track is not detected as a duplicate', async function () {

                await using testScrobbler = await generateTestScrobbler();
                testScrobbler.testRecentScrobbles = normalizedWithDur;

                const brickPt1 = normalizedWithDur.find(x => x.data.track!.name.includes('Another Brick'));
                const brickPt2 = clone(brickPt1);
                brickPt2!.data.track = nameToCredit('Another Brick in the Wall, Pt. 2');
                brickPt2!.data.playDate = brickPt1!.data.playDate!.add(brickPt1!.data.duration! + 1, 'seconds');
                assert.isFalse((await testScrobbler.alreadyScrobbled(brickPt2!))[0]);

                const story1 = normalizedWithDur.find(x => x.data.track!.name.includes('Da Art of'));
                const story2 = clone(story1);
                story2!.data.track = nameToCredit(`Da Art of Storytellin' (Pt. 2)`);
                story2!.data.playDate = story2!.data.playDate!.add(story1!.data.duration! + 1, 'seconds');

                assert.isFalse((await testScrobbler.alreadyScrobbled(story2!))[0]);

                const ballad1 = normalizedWithDur.find(x => x.data.track!.name.includes('Ballade No. 1'));
                const ballad2 = clone(ballad1);
                ballad2!.data.track = nameToCredit(`Ballade No. 2 in G Minor, Op. 27`);
                ballad2!.data.playDate = ballad2!.data.playDate!.add(ballad1!.data.duration! + 1, 'seconds');

                assert.isFalse((await testScrobbler.alreadyScrobbled(ballad2!))[0]);
            });

            it('Is not detected as duplicate when play date matches fuzzy but play is marked as repeat', async function () {

                const recent = normalizePlays(normalizedWithDur, {
                    initialDate: firstPlayDate,
                    defaultMeta: {source: 'jellyfin'}
                });
                await using testScrobbler = await generateTestScrobbler();
                testScrobbler.testRecentScrobbles = recent;

                const repeatPlay = clone(recent[recent.length - 1]);
                repeatPlay.data.playDate = repeatPlay.data.playDate!.add(repeatPlay.data.duration! + 2, 's');

                assert.isTrue((await testScrobbler.alreadyScrobbled(repeatPlay))[0]);

                repeatPlay.data.repeat = true;
                assert.isFalse((await testScrobbler.alreadyScrobbled(repeatPlay))[0]);
            });

            // https://github.com/FoxxMD/multi-scrobbler/issues/691
            it('Is not detected as duplicate of a scrobble this client sent for a separate listen of the same player', async function () {
                const recent = normalizePlays(normalizedWithDur, {
                    initialDate: firstPlayDate,
                    defaultMeta: {source: 'jellyfin'}
                });
                await using testScrobbler = await generateTestScrobbler();
                // the service's copy has no listen provenance
                testScrobbler.testRecentScrobbles = recent;
                const first = recent[recent.length - 1];
                const withListen = (play: PlayObject, seq: number): PlayObject => ({...play, meta: {...play.meta, listen: {tracker: 'player-1', seq, startReason: 'new', basis: 'observed'}}});

                // played again right after itself, with another track skipped in between so it is not flagged as a repeat
                const again = withListen(clone(first), 2);
                again.data.playDate = first.data.playDate!.add(first.data.duration! + 2, 's');
                assert.isTrue((await testScrobbler.alreadyScrobbled(again))[0]);

                await testScrobbler.addScrobbled([withListen(first, 1)]);
                assert.isFalse((await testScrobbler.alreadyScrobbled(again))[0]);
                // the same listen sent again is still a duplicate
                assert.isTrue((await testScrobbler.alreadyScrobbled(withListen(clone(first), 1)))[0]);
            });

            it('Is not detected as duplicate when play date matches fuzzy and play source SOT is history', async function () {

                const play = generatePlay({
                    artists: namesToCredits(['Nejad']), 
                    track: nameToCredit('CODE'), 
                    album: undefined, 
                    playDate: dayjs().subtract(179, 's'),
                    duration: 179
                });
                await using testScrobbler = await generateTestScrobbler();
                testScrobbler.testRecentScrobbles = [play];

                const newPlay = clone(play);
                newPlay.data.playDate = dayjs();
                newPlay.meta.sourceSOT = SOURCE_SOT.HISTORY;

                const res = await testScrobbler.existingPlay(newPlay, [play]);
                expect(res.match).is.false;
            });
        });

    });

    describe('When scrobble is a duplicate (title/artists/album)', function () {

        it('Is detected as duplicate when an exact match', async function () {
            await using testScrobbler = await generateTestScrobbler();
            testScrobbler.testRecentScrobbles = normalizedWithMixedDur;
            assert.isTrue((await testScrobbler.alreadyScrobbled(normalizedWithMixedDur[normalizedWithMixedDur.length - 1]))[0]);
        });

        it('Is detected as duplicate when artist/title differences are whitespace or case', async function () {
            await using testScrobbler = await generateTestScrobbler();
            testScrobbler.testRecentScrobbles = normalizedWithMixedDur;
            const ref = normalizedWithMixedDur[3];

            const diffPlay = clone(ref);
            diffPlay.data.playDate = diffPlay.data.playDate!.add(9, 's');


            diffPlay.data.track = nameToCredit(ref.data.track!.name.toUpperCase());
            assert.isTrue((await testScrobbler.alreadyScrobbled(diffPlay))[0]);

            diffPlay.data.track = nameToCredit(`  ${ref.data.track?.name} `);
            assert.isTrue((await testScrobbler.alreadyScrobbled(diffPlay))[0]);

            diffPlay.data.track = nameToCredit(ref.data.track!.name.replaceAll(' ', '   '));
            assert.isTrue((await testScrobbler.alreadyScrobbled(diffPlay))[0]);

            diffPlay.data.artists = ref.data.artists!.map(x => ({...x, name: x.name.toUpperCase()}));
            assert.isTrue((await testScrobbler.alreadyScrobbled(diffPlay))[0]);

            diffPlay.data.artists = ref.data.artists!.map(x => ({...x, name: x.name.replaceAll(' ', '   ')}));
            assert.isTrue((await testScrobbler.alreadyScrobbled(diffPlay))[0]);
        });

        it('Is detected as duplicate when artist/title differences are from unicode normalization', async function () {
            await using testScrobbler = await generateTestScrobbler();
            testScrobbler.testRecentScrobbles = normalizedWithMixedDur;
            const ref = normalizedWithMixedDur.find(x => x.data.track?.name === 'Jimbó');

            const diffPlay = clone(ref);
            diffPlay!.data.playDate = diffPlay!.data.playDate!.add(9, 's');
            diffPlay!.data.track = nameToCredit('Jimbo');
            assert.isTrue((await testScrobbler.alreadyScrobbled(diffPlay!))[0]);
        });

        it('Is detected as duplicate when play date is off by 10 seconds or less (high granularity source)', async function () {

            await using testScrobbler = await generateTestScrobbler();
            testScrobbler.testRecentScrobbles = normalizedWithMixedDur;

            const timeOffPos = clone(normalizedWithMixedDur[normalizedWithMixedDur.length - 1]);
            timeOffPos.data.playDate = timeOffPos.data.playDate!.add(10, 's');

            const timeOffNeg = clone(normalizedWithMixedDur[normalizedWithMixedDur.length - 1]);
            timeOffNeg.data.playDate = timeOffNeg.data.playDate!.subtract(10, 's');

            assert.isTrue((await testScrobbler.alreadyScrobbled(timeOffPos))[0]);
            assert.isTrue((await testScrobbler.alreadyScrobbled(timeOffNeg))[0]);

            // 10 seconds fuzzy diff inclusive
            const son = normalizedWithMixedDurOlder.find(x => x.data.track?.name === 'Sonora')
            son!.data.playDate = dayjs().subtract(1, 'hour').set('minute', 26).set('second', 20);
            son!.data.duration = 267;
            son!.data.listenedFor = undefined;
            testScrobbler.testRecentScrobbles = normalizedWithMixedDurOlder.concat(son!);

            const offSon = clone(son);
            offSon!.data.playDate = dayjs().subtract(1, 'hour').set('minute', 30).set('second', 37);
            assert.isTrue((await testScrobbler.alreadyScrobbled(offSon!))[0]);
        });

        it('Is detected as duplicate when play date is off by less than 60 seconds (low granularity source)', async function () {

            const recent = normalizePlays(mixedDurPlays, {
                initialDate: firstPlayDate,
                defaultMeta: {source: 'subsonic'}
            });
            await using testScrobbler = await generateTestScrobbler();
            testScrobbler.testRecentScrobbles = recent;

            const timeOffPos = clone(recent[recent.length - 1]);
            timeOffPos.data.playDate = timeOffPos.data.playDate!.add(59, 's');

            const timeOffNeg = clone(recent[recent.length - 1]);
            timeOffNeg.data.playDate = timeOffNeg.data.playDate!.subtract(59, 's');

            assert.isTrue((await testScrobbler.alreadyScrobbled(timeOffPos))[0]);
            assert.isTrue((await testScrobbler.alreadyScrobbled(timeOffNeg))[0]);
        });

        it('Is detected as duplicate when title is exact, artist is similar, and time is similar', async function () {
            await using testScrobbler = await generateTestScrobbler();
            testScrobbler.testRecentScrobbles = normalizedWithMixedDur;
            const ref = normalizedWithMixedDur[3];

            const diffPlay = clone(ref);
            diffPlay.data.playDate = diffPlay.data.playDate!.add(3, 's');
            diffPlay.data.artists = [diffPlay.data.artists![0]]
            assert.isTrue((await testScrobbler.alreadyScrobbled(diffPlay))[0]);

            diffPlay.data.artists = [ref.data.artists![1]]
            assert.isTrue((await testScrobbler.alreadyScrobbled(diffPlay))[0]);


            const son = normalizedWithMixedDur.find(x => x.data.track?.name === 'Sonora')

            const sonDiffPlay = clone(son);
            sonDiffPlay!.data.playDate = sonDiffPlay!.data.playDate!.subtract(son!.data.duration! + 1, 's');
            assert.isTrue((await testScrobbler.alreadyScrobbled(sonDiffPlay!))[0]);
        });

        it('Is detected as duplicate when artists are included in joiner', async function () {
            const ref = normalizedWithMixedDurOlder.find(x => x.data.track?.name === 'Freeze Tag');
            ref!.data.playDate = dayjs().subtract(1, 'hour').set('minute', 29).set('second', 26)

            const spotifyPlay: PlayObject = {
                data: {
                    artists: namesToCredits([
                        "Terrace Martin",
                        "Robert Glasper",
                        "9th Wonder",
                        "Kamasi Washington",
                        "Dinner Party",
                        "Cordae",
                        "Phoelix"
                    ]),
                    album: nameToCredit("Dinner Party: Dessert"),
                    track: nameToCredit("Freeze Tag (feat. Cordae & Phoelix)"),
                    "duration": 191.375,
                    "playDate": dayjs().subtract(1, 'hour').set('minute', 29).set('second', 27)
                },
                meta: {
                    source: 'Spotify'
                }
            }
            await using testScrobbler = await generateTestScrobbler();
            testScrobbler.testRecentScrobbles = normalizedWithMixedDurOlder.concat(ref!);

            assert.isTrue((await testScrobbler.alreadyScrobbled(spotifyPlay))[0]);
        });

        describe('When at least one play has duration', function () {

            it('Is detected as duplicate when play date is close to the end of an existing scrobble', async function () {

                await using testScrobbler = await generateTestScrobbler();
                testScrobbler.testRecentScrobbles = normalizedWithDur;

                const timeEnd = clone(normalizedWithDur[normalizedWithMixedDur.length - 2]);
                timeEnd.data.playDate = timeEnd.data.playDate!.add(timeEnd.data.duration!, 's');

                assert.isTrue((await testScrobbler.alreadyScrobbled(timeEnd))[0]);

                // only one has duration
                timeEnd.data.duration = undefined;

                assert.isTrue((await testScrobbler.alreadyScrobbled(timeEnd))[0]);

                // only one has duration
                timeEnd.data.duration = undefined;

                assert.isTrue((await testScrobbler.alreadyScrobbled(timeEnd))[0]);
            });

        });
    });
});

describe('Detects duplicate and unique scrobbles using actively tracked scrobbles', function() {

    it('Detects a unique play', async function() {
        const newScrobble = generatePlay({
            playDate: normalizedWithMixedDur[normalizedWithMixedDur.length - 3].data.playDate!.add(3, 'seconds')
        });

        await using testScrobbler = await generateTestScrobbler();
        testScrobbler.testRecentScrobbles = normalizedWithMixedDur;
        const [matchedPlay, matchedData] = await testScrobbler.findExistingSubmittedPlayObj(newScrobble);

        assert.isUndefined(matchedPlay);
        assert.isEmpty(matchedData);
    });

    it('Detects an exact duplicate', async function() {
        const newScrobble = generatePlay({
            playDate: normalizedWithMixedDur[normalizedWithMixedDur.length - 3].data.playDate!.add(3, 'seconds')
        });
        await using testScrobbler = await generateTestScrobbler();
        await testScrobbler.playRepoTest.createPlays([{play: newScrobble, state: 'scrobbled', input: {}}])
        testScrobbler.testRecentScrobbles = normalizedWithMixedDur;
        //testScrobbler.addScrobbledTrack(newScrobble, newScrobble);

        const [matchedPlay, matchedData] = await testScrobbler.findExistingSubmittedPlayObj(newScrobble);

        assert.isDefined(matchedPlay);
        assert.isNotEmpty(matchedData);
    });

    it('Detects a duplicate with close time', async function() {
        const newScrobble = generatePlay({
            playDate: normalizedWithMixedDur[normalizedWithMixedDur.length - 3].data.playDate!.add(3, 'seconds')
        });
        await using testScrobbler = await generateTestScrobbler();
        //testScrobbler.testRecentScrobbles = normalizedWithMixedDur;
        await testScrobbler.playRepoTest.createPlays([{play: newScrobble, state: 'scrobbled', input: {}}])
        //testScrobbler.addScrobbledTrack(newScrobble, newScrobble);

        const dupScrobble = clone(newScrobble);
        dupScrobble.data.playDate = newScrobble.data.playDate!.add(2, 'seconds');

        const [matchedPlay, matchedData] = await testScrobbler.findExistingSubmittedPlayObj(dupScrobble);

        assert.isDefined(matchedPlay);
        assert.isNotEmpty(matchedData);
    });

    describe('When the same listen arrives from two Sources with distant timestamps', function() {
        // Apple Music history is polled, so its timestamp can trail the one a desktop scrobbler sent to Listenbrainz
        const scrobbledFromAppleMusic = () => generatePlay({
            playDate: normalizedWithMixedDur[normalizedWithMixedDur.length - 3].data.playDate!.add(3, 'seconds')
        }, {source: 'applemusic'});
        const offBy = (play: PlayObject, seconds: number) => {
            const off = clone(play);
            off.meta.source = 'listenbrainz';
            off.data.playDate = play.data.playDate!.add(seconds, 'seconds');
            return off;
        }

        it('Is not a duplicate by default', async function() {
            const scrobbled = scrobbledFromAppleMusic();
            await using testScrobbler = await generateTestScrobbler();
            await testScrobbler.playRepoTest.createPlays([{play: scrobbled, state: 'scrobbled', input: {}}]);

            assert.isUndefined((await testScrobbler.findExistingSubmittedPlayObj(offBy(scrobbled, 42)))[0]);
        });

        it('Is a duplicate within duplicateTimeThreshold', async function() {
            const scrobbled = scrobbledFromAppleMusic();
            await using testScrobbler = await generateTestScrobbler({name: 'test', id: 'test-dupe-threshold', options: {duplicateTimeThreshold: 60}});
            await testScrobbler.playRepoTest.createPlays([{play: scrobbled, state: 'scrobbled', input: {}}]);

            assert.isDefined((await testScrobbler.findExistingSubmittedPlayObj(offBy(scrobbled, 42)))[0]);
            assert.isDefined((await testScrobbler.findExistingSubmittedPlayObj(offBy(scrobbled, -42)))[0]);
            assert.isUndefined((await testScrobbler.findExistingSubmittedPlayObj(offBy(scrobbled, 61)))[0]);
        });

        it('Is a duplicate of a scrobble in client history within duplicateTimeThreshold', async function() {
            const recent = normalizePlays(mixedDurPlays, {
                initialDate: firstPlayDate,
                defaultMeta: {source: 'listenbrainz'}
            });
            const candidate = offBy(recent[recent.length - 1], 42);

            await using defaultScrobbler = await generateTestScrobbler();
            defaultScrobbler.testRecentScrobbles = recent;
            assert.isFalse((await defaultScrobbler.alreadyScrobbled(candidate))[0]);

            await using testScrobbler = await generateTestScrobbler({name: 'test', id: 'test-dupe-threshold', options: {duplicateTimeThreshold: 60}});
            testScrobbler.testRecentScrobbles = recent;
            assert.isTrue((await testScrobbler.alreadyScrobbled(candidate))[0]);
        });
    });
});

describe('Upstream Scrobbles', function() {

    afterEach(function () {
        MockDate.reset();
        const root = getRoot();
        root.upsert({ cache: () => transientCache });
    });

    it('Calls timerange func to get SOT scrobbles when none exists', async function() {
        const existingPlays = normalizePlays(generatePlays(3), {initialDate: dayjs().subtract(1, 'hour')});
        await using scrobbler = await generateTestScrobbler();
        scrobbler.testRecentScrobbles = [];
        await scrobbler.initialize();
        scrobbler.testRecentScrobbles = existingPlays;

        const sp = spy(scrobbler, 'getScrobblesForTimeRange');

        const play = generatePlay({playDate: dayjs().subtract(60, 's')});
        await scrobbler.queuePlay(play);
        const emptied = pEvent(scrobbler.emitter, 'queueEmptied');
        // own signal, tryStopScrobbling() only stops processing started by initScrobbleMonitoring()
        const processing = new AbortController();
        scrobbler.startScrobbling(processing.signal).catch((e) => {
            if(!isAbortError(e)) {
                console.error(e);
            }
        });
        await emptied;
        processing.abort();
        expect(sp.called).is.true;
        return;
    });

    it('Uses cached timerange for closely grouped scrobbles', async function() {
        const existingPlays = normalizePlays(generatePlays(3), {initialDate: dayjs().subtract(1, 'hour')});
        await using scrobbler = await generateTestScrobbler();
        scrobbler.testRecentScrobbles = [];
        await scrobbler.initialize();
        scrobbler.testRecentScrobbles = existingPlays;

        const sp = spy(scrobbler, 'getScrobblesForTimeRange');

        const play1 = generatePlay({playDate: dayjs().subtract(3, 'm')});
        const play2 = generatePlay({playDate: dayjs().subtract(1, 'm')});
        await scrobbler.queuePlay([play1, play2]);
        const emptied = pEvent(scrobbler.emitter, 'queueEmptied');
        // own signal, tryStopScrobbling() only stops processing started by initScrobbleMonitoring()
        const processing = new AbortController();
        scrobbler.startScrobbling(processing.signal).catch((e) => {
            if(!isAbortError(e)) {
                console.error(e);
            }
        });
        await emptied;
        processing.abort();
        expect(sp.callCount).to.eq(1);
        return;
    });

    it('Uses separate timerange calls when scrobbles are not closely grouped', async function() {
        const existingPlays = normalizePlays(generatePlays(3), {initialDate: dayjs().subtract(1, 'hour')});
        await using scrobbler = await generateTestScrobbler();
        scrobbler.testRecentScrobbles = [];
        await scrobbler.initialize();
        scrobbler.testRecentScrobbles = existingPlays;

        const sp = spy(scrobbler, 'getScrobblesForTimeRange');

        const play1 = generatePlay({playDate: dayjs().subtract(3, 'm')});
        const play2 = generatePlay({playDate: dayjs().subtract(1, 'm')});
        const play3 = generatePlay({playDate: dayjs().subtract(DEFAULT_CONSOLIDATE_DURATION.add(4, 'm'))});
        await scrobbler.queuePlay([play1, play2, play3]);
        const emptied = pEvent(scrobbler.emitter, 'queueEmptied');
        // own signal, tryStopScrobbling() only stops processing started by initScrobbleMonitoring()
        const processing = new AbortController();
        scrobbler.startScrobbling(processing.signal).catch((e) => {
            if(!isAbortError(e)) {
                console.error(e);
            }
        });
        await emptied;
        processing.abort();
        expect(sp.callCount).to.eq(2);
        return;
    });

    it('Gets fresh timerange if TTL of staleAfter has passed', async function() {
        const existingPlays = normalizePlays(generatePlays(3), {initialDate: dayjs().subtract(1, 'hour')});
        await using scrobbler = await generateTestScrobbler();
        scrobbler.testRecentScrobbles = [];
        await scrobbler.initialize();
        scrobbler.testRecentScrobbles = existingPlays;

        const sp = spy(scrobbler, 'getScrobblesForTimeRange');

        const play1 = generatePlay({playDate: dayjs().subtract(3, 'm')});
        const play2 = generatePlay({playDate: dayjs().subtract(1, 'm')});
        await scrobbler.queuePlay([play1]);
        const emptied = pEvent(scrobbler.emitter, 'queueEmptied');
        // own signal, tryStopScrobbling() only stops processing started by initScrobbleMonitoring()
        const processing = new AbortController();
        scrobbler.startScrobbling(processing.signal).catch((e) => {
            if(!isAbortError(e)) {
                console.error(e);
            }
        });
        await emptied;
        expect(sp.calledOnce).is.true;

        MockDate.set(dayjs().add(REFRESH_STALE_DEFAULT + 1, 's').toDate());
        const emptied2 = pEvent(scrobbler.emitter, 'queueEmptied');
        await scrobbler.queuePlay([play2]);
        await emptied2;
        processing.abort();
        expect(sp.calledTwice).is.true;
        return;
    });

    describe('Old plays', function () {
        const width = HISTORICAL_BUCKET_DURATION.asSeconds();
        const padding = HISTORICAL_BUCKET_PADDING.asSeconds();
        // start of a bucket a few days ago
        const bucketStart = () => dayjs.unix(Math.floor(dayjs().subtract(3, 'day').unix() / width) * width);

        it('has no bucket for recent plays', function () {
            expect(historicalBucketRange(dayjs().subtract(2, 'hour'))).is.undefined;
        });

        it('gives the same padded bucket for every play in it', function () {
            const start = bucketStart();
            const expected = {from: start.unix() - padding, to: start.unix() + width + padding};
            expect(historicalBucketRange(start)).to.deep.eq(expected);
            expect(historicalBucketRange(start.add(width - 1, 's'))).to.deep.eq(expected);
            expect(historicalBucketRange(start.add(width, 's'))?.from).eq(start.unix() + width - padding);
        });

        it('fetches each bucket once, even for plays too far apart to share a queue range', async function () {
            await using scrobbler = await generateTestScrobbler();
            await scrobbler.initialize();
            const sp = spy(scrobbler, 'getScrobblesForTimeRange');
            const start = bucketStart();

            // 4 hours apart, more than the 3 hour consolidation of queue ranges
            for (const at of [start.add(1, 'hour'), start.add(5, 'hour'), start.add(2, 'hour')]) {
                await scrobbler.getSOTScrobblesForPlay(generatePlay({playDate: at}));
            }
            expect(sp.callCount).eq(1);
            expect(sp.firstCall.args[0]).to.deep.include({from: start.unix() - padding, to: start.unix() + width + padding, fetchMax: HISTORICAL_BUCKET_FETCH_MAX});

            await scrobbler.getSOTScrobblesForPlay(generatePlay({playDate: start.add(7, 'hour')}));
            expect(sp.callCount).eq(2);
        });

        it('fails when a bucket has too many scrobbles to compare against', async function () {
            await using scrobbler = await generateTestScrobbler();
            await scrobbler.initialize();
            scrobbler.testRecentScrobbles = generatePlays(HISTORICAL_BUCKET_FETCH_MAX);
            await expect(scrobbler.getSOTScrobblesForPlay(generatePlay({playDate: bucketStart().add(1, 'hour')}))).to.be.rejectedWith('Cannot get historical plays');
        });

        it('skips fetching a bucket that just failed, naming the failure', async function () {
            await using scrobbler = await generateTestScrobbler();
            await scrobbler.initialize();
            scrobbler.testRecentScrobbles = generatePlays(HISTORICAL_BUCKET_FETCH_MAX);
            const sp = spy(scrobbler, 'getScrobblesForTimeRange');
            await expect(scrobbler.getSOTScrobblesForPlay(generatePlay({playDate: bucketStart().add(1, 'hour')}))).to.be.rejected;

            const err = await scrobbler.getSOTScrobblesForPlay(generatePlay({playDate: bucketStart().add(2, 'hour')})).catch((e) => e);
            expect(err).to.be.instanceOf(CachedFetchError);
            expect(err.message).to.include('failed for a previous Play').and.include('too many to compare against');
            expect(err.cause.message).to.include('too many to compare against');
            expect(sp.callCount).eq(1);
        });
    });

});

describe('Dead Scrobbles', function() {

    it('Processes all dead scrobbles', async function () {
        await using testScrobbler = await generateTestScrobbler();
        await testScrobbler.initialize();
        testScrobbler.testRecentScrobbles = [];

        const queuedPlays = await testScrobbler.playRepoTest.createPlays(generateArray<RepositoryCreatePlayOpts>(3, () => ({ ...fixtureCreatePlay(), state: 'failed', input: {} }) as RepositoryCreatePlayOpts));

        await testScrobbler.queueRepoTest.createMany(queuedPlays.map(x => ({queueName: INGRESS_QUEUE, queueStatus: QUEUE_STATUS_FAILED, retries: 1, playId: x.id, componentId: testScrobbler.componentId})));

        await testScrobbler.processDeadLetterQueue(undefined, undefined, true);

        const updatedPlays = await testScrobbler.playRepoTest.findPlays({uid: queuedPlays.map(x => x.uid)});
        for(const p of updatedPlays) {
            expect(p.state === 'scrobbled');
        }
    });

    it('Adds the delayed Dead task to the scheduler', async function () {
        await using testScrobbler = await generateTestScrobbler();
        await testScrobbler.initialize();
        testScrobbler.initTasks({deadDelay: 0.01});
        await sleep(50);
        expect(testScrobbler.scheduler.existsById('dead')).to.be.true;
    });

    it('Does not add the delayed Dead task after being stopped', async function () {
        await using testScrobbler = await generateTestScrobbler();
        await testScrobbler.initialize();
        // long delay so the timer is still pending when stop() returns (stop can take longer than a short delay)
        testScrobbler.initTasks({deadDelay: 30});
        expect(testScrobbler['initDeadTimeout']).to.not.be.undefined;
        await testScrobbler.stop();
        expect(testScrobbler['initDeadTimeout']).to.be.undefined;
    });

});

describe('Client start', function () {

    const settledHeartbeat = async (client: TestAuthScrobbler) => {
        const heartbeat = client.scheduler.getById('heartbeat') as SimpleIntervalJob;
        for(let i = 0; i < 2000 && heartbeat['task'].isExecuting; i++) {
            await sleep(1);
        }
        expect(heartbeat['task'].isExecuting).to.be.false;
        return heartbeat;
    }

    it('Adds tasks to the scheduler when forced initialization fails',
        withRequestInterception(
            [
                http.get('http://example.com', () => {
                        throw new MockNetworkError('EAI_AGAIN');
                    }
                )
            ],
            async function() {
                await using authScrobbler = new TestAuthScrobbler();

                expect(await authScrobbler.start({forceInit: true})).to.be.false;

                expect(authScrobbler.isReady()).to.be.false;
                expect(authScrobbler.scheduler.existsById('heartbeat')).to.be.true;
                await settledHeartbeat(authScrobbler);
            }
        ));

    it('Adds tasks to the scheduler when auth cannot be corrected unattended',
        withRequestInterception(
            [
                http.get('http://example.com', () => HttpResponse.json({error: 'Invalid API Key'}, {status: 401}))
            ],
            async function() {
                await using authScrobbler = new TestAuthScrobbler();
                authScrobbler.authType = COMPONENT_AUTH_TYPE.interactive;
                await expect(authScrobbler.initialize()).to.be.rejected;
                expect(authScrobbler.canAuthUnattended()).to.be.false;

                expect(await authScrobbler.start({forceInit: true})).to.be.false;

                expect(authScrobbler.scheduler.existsById('heartbeat')).to.be.true;
            }
        ));

    it('Starts scrobbling on heartbeat after a restart that failed initialization',
        withRequestInterception(
            [
                http.get('http://example.com', () => {
                        throw new MockNetworkError('EAI_AGAIN');
                    }
                )
            ],
            async function(server) {
                await using authScrobbler = new TestAuthScrobbler();
                await authScrobbler.restart({forceInit: true});
                const heartbeat = await settledHeartbeat(authScrobbler);
                expect(authScrobbler.isReady()).to.be.false;

                server.use(http.get('http://example.com', () => new HttpResponse(null, {status: 200})));
                await heartbeat.executeAsync();

                expect(authScrobbler.isReady()).to.be.true;
                for(let i = 0; i < 2000 && !authScrobbler.scrobbling; i++) {
                    await sleep(1);
                }
                expect(authScrobbler.scrobbling).to.be.true;
            }
        ));

    it('Does not retry initialization immediately after a failed start',
        withRequestInterception(
            [
                http.get('http://example.com', () => {
                        throw new MockNetworkError('EAI_AGAIN');
                    }
                )
            ],
            async function() {
                await using authScrobbler = new TestAuthScrobbler();
                let inits = 0;
                const orig = authScrobbler.initialize.bind(authScrobbler);
                authScrobbler.initialize = (...args: Parameters<typeof orig>) => {
                    inits++;
                    return orig(...args);
                };

                expect(await authScrobbler.start({forceInit: true})).to.be.false;
                await sleep(50);
                await settledHeartbeat(authScrobbler);

                expect(inits).eq(1);
            }
        ));

    it('Keeps running processing stoppable when monitoring is initialized again', async function() {
        await using testScrobbler = await generateTestScrobbler();
        await testScrobbler.initScrobbleMonitoring();
        for(let i = 0; i < 2000 && !testScrobbler.scrobbling; i++) {
            await sleep(1);
        }

        await testScrobbler.initScrobbleMonitoring();
        await sleep(10);

        expect(testScrobbler.scrobbling).to.be.true;
        await testScrobbler.tryStopScrobbling();
        expect(testScrobbler.scrobbling).to.be.false;
    });
});

const normalizedScrobbler = async () => {
    await using testScrobbler = await generateTestScrobbler();
    await testScrobbler.initialize();
    testScrobbler.testRecentScrobbles = normalizedWithMixedDur;
    testScrobbler.scrobbleSleep = 500;
    testScrobbler.scrobbleDelay = 0;
    //testScrobbler.lastScrobbleCheck = dayjs().subtract(60, 'seconds');
    testScrobbler.config.options = {};
    return testScrobbler;
}

describe('Scrobble client uses transform plays correctly', function() {

    // TODO need to find a better way to detect this
    // since we are now doing it in the processing loop instead of before queue
    
    // it('Transforms play before queue when preCompare is present', async function() {
    //     testScrobbler.config.options = {
    //         playTransform: {
    //             preCompare: {
    //                 title: [
    //                     'cool'
    //                 ]
    //             }
    //         }
    //     }
    //     testScrobbler.buildTransformRules();
    //     const newScrobble = generatePlay({
    //         track: 'my cool track'
    //     });
    //     testScrobbler.queuePlay(newScrobble, 'test');
    //     expect(testScrobbler.queuedScrobbles[0].play.data.track?.name).is.eq('my  track');
    // });

    it('Transforms play on scrobble when postCompare is present', async function() {
        await using testScrobbler = await normalizedScrobbler();
        testScrobbler.config.options = {
            playTransform: {
                postCompare: {
                    type: 'user',
                    title: [
                        'cool'
                    ]
                }
            }
        }
        await testScrobbler.buildTransformRules();
        const newScrobble = generatePlay({
            track: nameToCredit('my cool track')
        });
        await testScrobbler.queuePlay(newScrobble);
        const queuedPlayedData = await testScrobbler.playRepoTest.getQueued(INGRESS_QUEUE);
        expect(queuedPlayedData.data[0].play.data.track?.name).is.eq('my cool track');
        testScrobbler.scrobbleSleep = 100;
        testScrobbler.initScrobbleMonitoring().catch(console.error);

        const e = (await pEvent(testScrobbler.emitter, 'scrobble')) as {data: {play: PlayObject }};
        expect(e.data.play.data.track?.name).is.eq('my  track');
    });

    it('Transforms candidate play on comparison', async function() {
        await using testScrobbler = await normalizedScrobbler();
        testScrobbler.config.options = {
            playTransform: {
                compare: {
                    candidate: {
                        type: 'user',
                        title: [
                            'hugely cool and very different track'
                        ]
                    }
                }
            }
        }
        const newScrobble = generatePlay({
            track: nameToCredit('my hugely cool and very different track title')
        });

        testScrobbler.testRecentScrobbles = normalizePlays([newScrobble, ...withDurPlays], {initialDate: firstPlayDate});
        await testScrobbler.buildTransformRules();

        expect((await testScrobbler.alreadyScrobbled(newScrobble))[0]).is.false;
    });

    it('Transforms existing play on comparison', async function() {
        await using testScrobbler = await normalizedScrobbler();
        testScrobbler.config.options = {
            playTransform: {
                compare: {
                    existing: {
                        type: 'user',
                        title: [
                            'hugely cool and very different track'
                        ]
                    }
                }
            }
        }
        const newScrobble = generatePlay({
            track: nameToCredit('my hugely cool and very different track title')
        });

        testScrobbler.testRecentScrobbles = normalizePlays([newScrobble, ...withDurPlays], {initialDate: firstPlayDate});
        await testScrobbler.buildTransformRules();

        expect((await testScrobbler.alreadyScrobbled(newScrobble))[0]).is.false;
    });

    afterEach(async function () {
        this.timeout(3500);
        //await testScrobbler.tryStopScrobbling()
    });

});

const normalizedMonitoringScrobbler = async () => {
    const testScrobbler = await generateTestScrobbler();
    await testScrobbler.initialize();
    testScrobbler.testRecentScrobbles = normalizedWithMixedDur;
    testScrobbler.scrobbleSleep = 100;
    testScrobbler.scrobbleDelay = 0;
    testScrobbler.initScrobbleMonitoring().catch((e) => {
        if(!isAbortError(e)) {
            console.error(e);
        }
    });
    return testScrobbler;
}

describe('Manages scrobble queue', function() {

    // after queueing, resolves once the processing loop has drained at least one Play (client queueEmptied is only emitted after processing)
    const drained = (scrobbler: TestScrobbler) => pEvent(scrobbler.emitter, 'queueEmptied', {timeout: 3000, filter: (e: {data: {processed: number}}) => e.data.processed > 0});

    it('Scrobbles a uniquely queued play', async function() {
        await using testScrobbler = await normalizedMonitoringScrobbler();
        const newScrobble = generatePlay({
            playDate: normalizedWithMixedDur[normalizedWithMixedDur.length - 3].data.playDate!.add(3, 'seconds')
        });
        await testScrobbler.queuePlay(newScrobble);
        const res = await pEvent(testScrobbler.emitter, 'scrobble', {timeout: 3000});

        assert.isDefined(res);
        assert.isDefined(res.data);
    });

    it('Does not Scrobble a duplicate play queued after original is scrobbled', async function() {
        await using testScrobbler = await normalizedMonitoringScrobbler();

        const newScrobble = generatePlay({
            playDate: normalizedWithMixedDur[normalizedWithMixedDur.length - 3].data.playDate!.add(3, 'seconds')
        });
        const dupScrobble = clone(newScrobble);
        dupScrobble.data.playDate = newScrobble.data.playDate!.add(2, 'seconds');

        await testScrobbler.queuePlay(newScrobble);
        const res = await pEvent(testScrobbler.emitter, 'scrobble', {timeout: 3000});
        assert.isDefined(res.data);

        // duplicate of an existing (scrobbled) Play is rejected before it is queued, so it can never be scrobbled
        expect(await testScrobbler.queuePlay(dupScrobble)).length(0);
        expect((await testScrobbler.playRepoTest.getQueued(INGRESS_QUEUE)).data).length(0);
    });

    it('Does not Scrobble a duplicate play queued before original is scrobbled', async function() {
        await using testScrobbler = await normalizedMonitoringScrobbler();

        const newScrobble = generatePlay({
            playDate: normalizedWithMixedDur[normalizedWithMixedDur.length - 3].data.playDate!.add(3, 'seconds')
        });
        const dupScrobble = clone(newScrobble);
        dupScrobble.data.playDate = newScrobble.data.playDate!.add(2, 'seconds');

        const scrobbles: unknown[] = [];
        testScrobbler.emitter.on('scrobble', (e) => scrobbles.push(e));
        const processed = drained(testScrobbler);

        expect(await testScrobbler.queuePlay(newScrobble)).length(1);
        // duplicate of a still-queued Play is rejected before it is queued
        expect(await testScrobbler.queuePlay(dupScrobble)).length(0);

        await processed;
        expect(scrobbles).length(1);
    });

    it('Does not Scrobble a duplicate of an upstream scrobble found while processing', async function() {
        await using testScrobbler = await normalizedMonitoringScrobbler();

        // only exists upstream (testRecentScrobbles), not as a local Play, so it passes the pre-queue check and is only found to be a duplicate during processing
        const upstreamDup = clone(normalizedWithMixedDur[normalizedWithMixedDur.length - 3]);
        upstreamDup.data.playDate = upstreamDup.data.playDate!.add(2, 'seconds');

        const scrobbles: unknown[] = [];
        testScrobbler.emitter.on('scrobble', (e) => scrobbles.push(e));
        const processed = drained(testScrobbler);

        const queued = await testScrobbler.queuePlay(upstreamDup);
        expect(queued).length(1);

        await processed;
        expect(scrobbles).length(0);
        const [play] = await testScrobbler.playRepoTest.findPlays({uid: queued.map(x => x.uid)});
        expect(play.state).eq('duped');
    });

    it('Skips fetching upstream scrobbles when the queue context opts out of the upstream check', async function() {
        await using testScrobbler = await normalizedMonitoringScrobbler();
        const upstream = spy(testScrobbler, 'getScrobblesForTimeRange');

        // only exists upstream, so without the upstream check it is scrobbled
        const upstreamDup = clone(normalizedWithMixedDur[normalizedWithMixedDur.length - 3]);
        upstreamDup.data.playDate = upstreamDup.data.playDate!.add(2, 'seconds');

        const processed = drained(testScrobbler);
        const queued = await testScrobbler.queuePlay(upstreamDup, {upstreamCheck: false});
        await processed;
        expect(upstream.called).is.false;
        const [play] = await testScrobbler.playRepoTest.findPlays({uid: queued.map(x => x.uid)});
        expect(play.state).eq('scrobbled');
    });

    it('Pauses as IDLE while the rate limit is at the reserve, keeps the Play queued, and resumes at the reset', async function() {
        await using testScrobbler = await generateTestScrobbler({name: 'test', id: 'test-ratelimit'});
        await testScrobbler.initialize();
        testScrobbler.testRecentScrobbles = normalizedWithMixedDur;
        testScrobbler.scrobbleSleep = 100;
        testScrobbler.scrobbleDelay = 0;
        const reset = Date.now() + 1200;
        const budget = stub(testScrobbler, 'writeBudget');
        budget.resolves({limit: 5000, remaining: 1000, reserve: 1000, exportReserve: 1000, reset, at: Date.now()});

        const queued = await testScrobbler.queuePlay(generatePlay({playDate: dayjs().subtract(10, 'minutes')}));
        testScrobbler.initScrobbleMonitoring().catch(() => undefined);
        const pause = () => (testScrobbler as unknown as {rateLimitPause?: {message: string}}).rateLimitPause;
        const start = Date.now();
        // IDLE before it starts too, so wait for the pause first
        while (pause() === undefined || testScrobbler.getRunningState() !== COMPONENT_STATE.IDLE) {
            if (Date.now() - start > 1000) {
                throw new Error('did not pause');
            }
            await sleep(20);
        }
        expect(pause()?.message).to.include('Paused, rate limit reserve reached with 1000 of 5000 points left');
        const [paused] = await testScrobbler.playRepoTest.findPlays({uid: queued.map(x => x.uid)});
        expect(paused.state).not.eq('scrobbled');

        budget.resolves(undefined);
        await pEvent(testScrobbler.emitter, 'scrobble', {timeout: 3000});
        expect(Date.now()).to.be.gte(reset);
        expect(testScrobbler.getRunningState()).eq(COMPONENT_STATE.RUNNING);
    });

    it('Does not Scrobble a duplicate of a Play scrobbled by MS when upstream refresh is disabled', async function() {
        await using testScrobbler = await generateTestScrobbler({name: 'test', id: 'test-norefresh', options: {refreshEnabled: false}});
        const upstream = spy(testScrobbler, 'getScrobblesForTimeRange');

        const scrobbled = generatePlay({playDate: dayjs().subtract(10, 'minutes')});
        await testScrobbler.playRepoTest.createPlays([{play: scrobbled, state: 'scrobbled', input: {}}]);
        const dupScrobble = clone(scrobbled);
        dupScrobble.data.playDate = scrobbled.data.playDate!.add(2, 'seconds');

        // processing path: no upstream plays, only MS-recorded scrobbles
        const result = await testScrobbler.existingPlay(dupScrobble, []);
        expect(result.match).is.true;

        // queue path
        expect(await testScrobbler.queuePlay(dupScrobble)).length(0);
        expect(upstream.called).is.false;
    });

    it('Delays scrobbles when many are queued', async function () {
        await using testScrobbler = await normalizedMonitoringScrobbler();

        const newScrobble1 = generatePlay({
            playDate: normalizedWithMixedDur[normalizedWithMixedDur.length - 3].data.playDate!.add(3, 'seconds')
        });
        const newScrobble2 = generatePlay({
            playDate: normalizedWithMixedDur[normalizedWithMixedDur.length - 3].data.playDate!.add(80, 'seconds')
        });
        const newScrobble3 = generatePlay({
            playDate: normalizedWithMixedDur[normalizedWithMixedDur.length - 3].data.playDate!.add(160, 'seconds')
        });

        const scrobbleDelay = 50;
        testScrobbler.scrobbleDelay = scrobbleDelay;

        const scrobbledAt: number[] = [];
        testScrobbler.emitter.on('scrobble', () => scrobbledAt.push(Date.now()));
        const processed = drained(testScrobbler);

        await testScrobbler.queuePlay([newScrobble1, newScrobble2, newScrobble3]);
        await processed;

        expect(scrobbledAt).length(3);
        // lower bound only, a slow machine can only make the gap longer. Small allowance for timer granularity
        expect(scrobbledAt[1] - scrobbledAt[0]).to.be.gte(scrobbleDelay - 5);
        expect(scrobbledAt[2] - scrobbledAt[1]).to.be.gte(scrobbleDelay - 5);
    });

    it('Only waits the remaining scrobble delay since the last scrobble', async function () {
        await using testScrobbler = await generateTestScrobbler();
        await testScrobbler.initialize();
        testScrobbler.testRecentScrobbles = [];
        testScrobbler.scrobbleDelay = 1000;
        // last scrobble was 950ms ago so only ~50ms of the delay remains
        testScrobbler.lastScrobbleAttempt = dayjs().subtract(950, 'ms');

        const start = Date.now();
        await testScrobbler.scrobble(generatePlay());

        // generous upper bound, waiting the full delay again would be >= 1000ms
        expect(Date.now() - start).to.be.lt(500);
    });

    it('Uses scrobbleInterval from config as scrobble delay', async function () {
        await using testScrobbler = await generateTestScrobbler({name: 'test', id: 'test-interval', options: {scrobbleInterval: 300}});
        expect(testScrobbler.scrobbleDelay).eq(300);
    });

    it('Uses scrobbleDelayFloor when scrobbleInterval is lower', async function () {
        await using testScrobbler = new TestScrobbler({name: 'test', options: {scrobbleInterval: 300}});
        testScrobbler.scrobbleDelayFloor = 500;
        await testScrobbler.initialize();
        expect(testScrobbler.scrobbleDelay).eq(500);
    });

    it('Uses scrobbleInterval when it is at or above scrobbleDelayFloor', async function () {
        await using testScrobbler = new TestScrobbler({name: 'test', options: {scrobbleInterval: 800}});
        testScrobbler.scrobbleDelayFloor = 500;
        await testScrobbler.initialize();
        expect(testScrobbler.scrobbleDelay).eq(800);
    });
});

describe('Now Playing', function() {

    describe('Filtering Aggregated Updates', function() {

           it('When no Now Playing exists, chooses play based on sorted platform id', async function () {

                await using npScrobbler = new NowPlayingScrobbler();
                await npScrobbler.initialize();

                const firstPlatform: PlayPlatformId = ['aaa', 'NO_USER'];
                const secondPlatform: PlayPlatformId = ['bbbb', 'NO_USER'];

                const pt = dayjs().subtract(15, 's');

                await npScrobbler.queuePlayingNow(generateSourcePlayerObj({play: generatePlay({playDate: pt}, {deviceId: genGroupIdStr(secondPlatform)})}) , {type: 'spotify', name: 'test'});
                await npScrobbler.queuePlayingNow(generateSourcePlayerObj({play: generatePlay({playDate: pt}, {deviceId: genGroupIdStr(firstPlatform)})}), {type: 'spotify', name: 'test'});

                const toReport = npScrobbler.nowPlayingFilter(npScrobbler.nowPlayingQueue);

                expect(toReport!.player.play!.meta.deviceId).eq(genGroupIdStr(firstPlatform));

            });

            it('When Now Playing platform does not exist in queued plays, chooses play based on sorted platform id', async function () {

                await using npScrobbler = new NowPlayingScrobbler();
                await npScrobbler.initialize();

                const firstPlatform: PlayPlatformId = ['aaa', 'NO_USER'];
                const secondPlatform: PlayPlatformId = ['bbbb', 'NO_USER'];

                npScrobbler.nowPlayingLastPlay = generateSourcePlayerObj({play: generatePlay({}, {deviceId: genGroupIdStr(generatePlayPlatformId())})});

                const pt = dayjs().subtract(15, 's');

                await npScrobbler.queuePlayingNow(generateSourcePlayerObj({play:generatePlay({playDate: pt}, {deviceId: genGroupIdStr(secondPlatform)})}), {type: 'spotify', name: 'test'});
                await npScrobbler.queuePlayingNow(generateSourcePlayerObj({play:generatePlay({playDate: pt}, {deviceId: genGroupIdStr(firstPlatform)})}), {type: 'spotify', name: 'test'});

                const toReport = npScrobbler.nowPlayingFilter(npScrobbler.nowPlayingQueue);

                expect(toReport!.player.play!.meta.deviceId).eq(genGroupIdStr(firstPlatform));

            });

            it('Chooses play based on existing Now Playing', async function () {

                await using npScrobbler = new NowPlayingScrobbler();
                await npScrobbler.initialize();

                const firstPlatform: PlayPlatformId = ['aaa', 'NO_USER'];
                const secondPlatform: PlayPlatformId = ['bbbb', 'NO_USER'];

                const pt = dayjs().subtract(15, 's');

                const stickyNp = generateSourcePlayerObj({play: generatePlay({playDate: pt}, {deviceId: genGroupIdStr(secondPlatform)})});

                npScrobbler.nowPlayingLastPlay = stickyNp
            

                await npScrobbler.queuePlayingNow(generateSourcePlayerObj({play:generatePlay({playDate: pt}, {deviceId: genGroupIdStr(firstPlatform)})}), {type: 'spotify', name: 'test'});
                await npScrobbler.queuePlayingNow(stickyNp, {type: 'spotify', name: 'test'});

                const toReport = npScrobbler.nowPlayingFilter(npScrobbler.nowPlayingQueue);

                expect(toReport!.player.play!.meta.deviceId).eq(genGroupIdStr(secondPlatform));

            });

             it('Sorts Sources alphabetically when using default Source sorting', async function () {

                await using npScrobbler = new NowPlayingScrobbler();
                await npScrobbler.initialize();

                const a = generateSourcePlayerObj({play:generatePlay({}, {deviceId: genGroupIdStr(generatePlayPlatformId())})});
                const b = generateSourcePlayerObj({play:generatePlay({}, {deviceId: genGroupIdStr(generatePlayPlatformId())})});

                await npScrobbler.queuePlayingNow(b, {type: 'jellyfin', name: 'btest'})
                await npScrobbler.queuePlayingNow(a, {type: 'subsonic', name: 'atest'})

                const toReport = npScrobbler.nowPlayingFilter(npScrobbler.nowPlayingQueue);

                expect(toReport!.player.play!.meta.deviceId).eq(a.play!.meta.deviceId);

            });

            it('Sorts Sources based on user config', async function () {

                await using npScrobbler = new NowPlayingScrobbler({name: 'test', options: {nowPlaying: ['btest', 'atest']}});
                await npScrobbler.initialize();

                const a = generateSourcePlayerObj({play:generatePlay({}, {deviceId: genGroupIdStr(generatePlayPlatformId())})});
                const b = generateSourcePlayerObj({play:generatePlay({}, {deviceId: genGroupIdStr(generatePlayPlatformId())})});

                await npScrobbler.queuePlayingNow(a, {type: 'subsonic', name: 'atest'})
                await npScrobbler.queuePlayingNow(b, {type: 'jellyfin', name: 'btest'})

                const toReport = npScrobbler.nowPlayingFilter(npScrobbler.nowPlayingQueue);

                expect(toReport!.player.play!.meta.deviceId).eq(b.play!.meta.deviceId);

            });

            it('Does not report if source is not in user config', async function () {

                await using npScrobbler = new NowPlayingScrobbler({name: 'test', options: {nowPlaying: ['btest', 'atest']}});
                await npScrobbler.initialize();

                const c = generateSourcePlayerObj({play:generatePlay({}, {deviceId: genGroupIdStr(generatePlayPlatformId())})});

                await npScrobbler.queuePlayingNow(c, {type: 'jellyfin', name: 'ctest'})

                const toReport = npScrobbler.nowPlayingFilter(npScrobbler.nowPlayingQueue);

                expect(toReport).to.be.undefined;

            });
    });

    describe('Updating', function () {

        it('Should update if no existing Now Playing', async function () {

            await using npScrobbler = new NowPlayingScrobbler();
            await npScrobbler.initialize();

            const res = npScrobbler.shouldUpdatePlayingNow(generateSourcePlayerObj({play:generatePlay({}, {deviceId: genGroupIdStr(generatePlayPlatformId())})}))[0];
            expect(res).to.be.true;
        });

        it('Should update if previous Now Playing matches updated and last updated diff is greater than upper limit', async function () {

            await using npScrobbler = new NowPlayingScrobbler();
            await npScrobbler.initialize();

            const lastUpdate = generateSourcePlayerObj({play:generatePlay({}, {deviceId: genGroupIdStr(generatePlayPlatformId())})});
            npScrobbler.nowPlayingLastUpdated = dayjs().subtract(npScrobbler.nowPlayingMaxThreshold(lastUpdate.play) + 1, 's');
            npScrobbler.nowPlayingLastPlay = lastUpdate;

            const res = npScrobbler.shouldUpdatePlayingNow(lastUpdate)[0];
            expect(res).to.be.true;
        });

         it('Should NOT update if previous Now Playing matches updated and last updated diff is less than upper limit', async function () {

            await using npScrobbler = new NowPlayingScrobbler();
            await npScrobbler.initialize();

            const lastUpdate = generateSourcePlayerObj({play:generatePlay({}, {deviceId: genGroupIdStr(generatePlayPlatformId())})});
            npScrobbler.nowPlayingLastUpdated = dayjs().subtract(npScrobbler.nowPlayingMaxThreshold(lastUpdate.play) - 1, 's');
            npScrobbler.nowPlayingLastPlay = lastUpdate;

            const res = npScrobbler.shouldUpdatePlayingNow(lastUpdate)[0];
            expect(res).to.be.false;
        });

        it('Should update if previous Now Playing does NOT match updated and last updated diff is greater than lower limit', async function () {

            await using npScrobbler = new NowPlayingScrobbler();
            await npScrobbler.initialize();

            const lastUpdate = generateSourcePlayerObj({play:generatePlay({}, {deviceId: genGroupIdStr(generatePlayPlatformId())})});
            npScrobbler.nowPlayingLastUpdated = dayjs().subtract(npScrobbler.nowPlayingMinThreshold(lastUpdate.play) + 1, 's');
            npScrobbler.nowPlayingLastPlay = lastUpdate;

            const res = npScrobbler.shouldUpdatePlayingNow(generateSourcePlayerObj({play:generatePlay({}, {deviceId: genGroupIdStr(generatePlayPlatformId())})}))[0];
            expect(res).to.be.true;
        });

        it('Should NOT update if previous Now Playing does NOT match updated and last updated diff is less than than lower limit', async function () {

            await using npScrobbler = new NowPlayingScrobbler();
            await npScrobbler.initialize();

            const lastUpdate = generateSourcePlayerObj({play:generatePlay({}, {deviceId: genGroupIdStr(generatePlayPlatformId())})});
            npScrobbler.nowPlayingLastUpdated = dayjs().subtract(npScrobbler.nowPlayingMinThreshold(lastUpdate.play) - 1, 's');
            npScrobbler.nowPlayingLastPlay = lastUpdate;

            const res = npScrobbler.shouldUpdatePlayingNow(generateSourcePlayerObj({play:generatePlay({}, {deviceId: genGroupIdStr(generatePlayPlatformId())})}))[0];
            expect(res).to.be.false;
        });

    });

    describe('Scheduling', function () {

        this.afterEach(() => {
            MockDate.reset();
        });

        it('Should update when no existing Now Playing', async function () {

            await using npScrobbler = new NowPlayingScrobbler();
            npScrobbler.nowPlayingTaskInterval = 10;
            await npScrobbler.initialize();
            npScrobbler.initTasks();

            await npScrobbler.queuePlayingNow(generateSourcePlayerObj({play:generatePlay({}, {deviceId: genGroupIdStr(generatePlayPlatformId())})}), {type: 'jellyfin', name: 'test'});

            const res = await pEvent(npScrobbler.emitter, 'nowPlayingUpdated', {timeout: 1000});

            expect(res).is.not.undefined;
        });

        it('Should update when updated does not match Now Playing', async function () {

            await using npScrobbler = new NowPlayingScrobbler();
            npScrobbler.nowPlayingTaskInterval = 10;
            await npScrobbler.initialize();
            npScrobbler.initTasks();

            const now = dayjs();

            await npScrobbler.queuePlayingNow(generateSourcePlayerObj({play:generatePlay({}, {deviceId: genGroupIdStr(generatePlayPlatformId())})}), {type: 'jellyfin', name: 'test'});

            const res = await pEvent(npScrobbler.emitter, 'nowPlayingUpdated', {timeout: 1000});

            expect(res).is.not.undefined;

            MockDate.set(now.add(npScrobbler.nowPlayingMinThreshold() + 3, 's').toDate());

            await npScrobbler.queuePlayingNow(generateSourcePlayerObj({play:generatePlay({}, {deviceId: genGroupIdStr(generatePlayPlatformId())})}), {type: 'jellyfin', name: 'test'});

            const resUpdate = await pEvent(npScrobbler.emitter, 'nowPlayingUpdated', {timeout: 1000});

            expect(resUpdate).is.not.undefined;
        });

    });

});

describe('Scrobble Temporal Grouping', function () {

    it('Groups into separate groups when not within duration', function() {
        const plays1 = normalizePlays(generatePlays(3), {initialDate: dayjs().subtract(1, 'hour')});
        plays1.sort(sortByOldestPlayDate);
        const oldest1 = plays1[0].data.playDate!.unix();
        const newest1 = plays1[plays1.length - 1].data.playDate!.unix();

        const plays2 = normalizePlays(generatePlays(3), {initialDate: dayjs().subtract(2, 'hour')});
        plays2.sort(sortByOldestPlayDate);
        const oldest2 = plays2[0].data.playDate!.unix();
        const newest2 = plays2[plays2.length - 1].data.playDate!.unix();

        const plays = [...plays1, ...plays2];
        shuffleArray(plays);

        const ranges = groupPlaysToTimeRanges(plays, [], {consolidateDuration: dayjs.duration(1, 's')});
        expect(ranges.length).eq(2);
        expect(ranges.some(x => x.from < oldest1 && x.to > newest1)).is.true;
        expect(ranges.some(x => x.from < oldest2 && x.to > newest2)).is.true;
    });

    it('Groups into existing time range', function() {
        const plays1 = normalizePlays(generatePlays(3), {initialDate: dayjs().subtract(1, 'hour')});
        plays1.sort(sortByOldestPlayDate);
        const oldest1 = plays1[0].data.playDate;
        const newest1 = plays1[plays1.length - 1].data.playDate;

        const plays2 = normalizePlays(generatePlays(3), {initialDate: dayjs().subtract(2, 'hour')});
        plays2.sort(sortByOldestPlayDate);
        const oldest2 = plays2[0].data.playDate;
        const newest2 = plays2[plays2.length - 1].data.playDate;

        const plays = [...plays1, ...plays2];
        shuffleArray(plays);

        const existing: PaginatedTimeRangeOptions = {from: oldest1!.subtract(10, 's').unix(), to: newest1!.add(10, 's').unix()};

        const ranges = groupPlaysToTimeRanges(plays, [existing], {consolidateDuration: dayjs.duration(1, 's')});
        expect(ranges.length).eq(2);
        expect(ranges.some(x => x.from < oldest1!.unix() && x.to > newest1!.unix())).is.true;
        expect(ranges.some(x => x.from < oldest2!.unix() && x.to > newest2!.unix())).is.true;
        expect(ranges.some(x => x.to === existing.to && x.from && existing.from));
    });

        it('Consolidates time ranges', function() {
        const plays1 = normalizePlays(generatePlays(3), {initialDate: dayjs().subtract(1, 'hour')});
        plays1.sort(sortByOldestPlayDate);

        const plays2 = normalizePlays(generatePlays(3), {initialDate: dayjs().subtract(5, 'hour')});
        plays2.sort(sortByOldestPlayDate);

        const singlePlay1 = generatePlay({playDate: dayjs().subtract(9, 'h')})
        const singlePlay2 = generatePlay({playDate: dayjs().subtract(9, 'h').subtract(20, 'm')});
        const singlePlay3 = generatePlay({playDate: dayjs().subtract(9, 'h').subtract(40, 'm')});

        const plays = [...plays1, ...plays2, singlePlay1, singlePlay2, singlePlay3];
        shuffleArray(plays);

        const ranges = groupPlaysToTimeRanges(plays, [], {consolidateDuration: dayjs.duration(1, 's')});
        expect(ranges.length).eq(5);

        const consolidatedRanges = groupPlaysToTimeRanges(plays, [], {consolidateDuration: DEFAULT_CONSOLIDATE_DURATION});
        expect(consolidatedRanges.length).eq(3);
    });
});

describe('Scrobble Clients Behavior', function() {

    describe('Source filtering', function() {

        let cEmitter: WildcardEmitter<MSBackendEventMap>,
        sEmitter: WildcardEmitter<MSBackendEventMap>,
        clients: ScrobbleClients;

        beforeEach(function() {
            cEmitter = new WildcardEmitter<MSBackendEventMap>();
            sEmitter = new WildcardEmitter<MSBackendEventMap>();
            clients = new ScrobbleClients(cEmitter, sEmitter, {
                localUrl: new URL('http://example.com'),
                configDir: process.cwd(),
                dataDir: process.cwd(),
                version: 'test'
            },
            loggerNoop);
        });

        it('does not scrobble when both name and id do not match', async function() {

            const testClient = await generateTestScrobbler({id: 'test', name: 'test'});
            clients.clients.push(testClient);

            sEmitter.emit('discoveredToScrobble', {
                type: 'jellyfin',
                from: 'source',
                name: 'test',
                data: {
                    data: [generatePlay()],
                    options: {
                        scrobbleFrom: 'testSource',
                        scrobbleTo: ['foo'],
                        checkTime: dayjs()
                    }
                }
            });
            expect(clients.scrobbleToNamesWarnings).is.empty;
            await Promise.race([
                pEvent(testClient.emitter, 'scrobbleQueued'),
                sleep(10)
            ]);
            const queued = await testClient.getQueued(INGRESS_QUEUE);
            expect(queued.data).is.empty;
        });

        it('warns when scrobbleTo matches name but not id', async function() {

            const testClient = await generateTestScrobbler({id: 'testid', name: 'test'});
            clients.clients.push(testClient);

            sEmitter.emit('discoveredToScrobble', {
                type: 'jellyfin',
                from: 'source',
                name: 'test',
                data: {
                    data: [generatePlay()],
                    options: {
                        scrobbleFrom: 'testSource',
                        scrobbleTo: ['test'],
                        checkTime: dayjs()
                    }
                }
            });
            expect(clients.scrobbleToNamesWarnings).length.greaterThan(0);
            await Promise.race([
                pEvent(testClient.emitter, 'scrobbleQueued'),
                sleep(100)
            ])
            const queued = await testClient.getQueued(INGRESS_QUEUE);
            expect(queued.data).is.not.empty;
        });

        it('scrobbles when both name and id match', async function() {

            const testClient = await generateTestScrobbler({id: 'test', name: 'test'});
            clients.clients.push(testClient);

            sEmitter.emit('discoveredToScrobble', {
                type: 'jellyfin',
                from: 'source',
                name: 'test',
                data: {
                    data: [generatePlay()],
                    options: {
                        scrobbleFrom: 'testSource',
                        scrobbleTo: ['test'],
                        checkTime: dayjs()
                    }
                }
            });
            expect(clients.scrobbleToNamesWarnings).is.empty;
            await Promise.race([
                pEvent(testClient.emitter, 'scrobbleQueued'),
                sleep(50)
            ])
            const queued = await testClient.getQueued(INGRESS_QUEUE);
            expect(queued.data).is.not.empty;
        });

        it('scrobbles without warning when only id matches', async function() {

            const testClient = await generateTestScrobbler({id: 'test foo', name: 'test'});
            clients.clients.push(testClient);

            sEmitter.emit('discoveredToScrobble', {
                type: 'jellyfin',
                from: 'source',
                name: 'test',
                data: {
                    data: [generatePlay()],
                    options: {
                        scrobbleFrom: 'testSource',
                        scrobbleTo: ['test foo'],
                        checkTime: dayjs()
                    }
                }
            });
            expect(clients.scrobbleToNamesWarnings).is.empty;
            await Promise.race([
                pEvent(testClient.emitter, 'scrobbleQueued'),
                sleep(50)
            ])
            const queued = await testClient.getQueued(INGRESS_QUEUE);
            expect(queued.data).is.not.empty;
        });

        it('scrobbles when scrobbleTo is empty', async function() {

            const testClient = await generateTestScrobbler({id: 'test foo', name: 'test'});
            clients.clients.push(testClient);

            sEmitter.emit('discoveredToScrobble', {
                type: 'jellyfin',
                from: 'source',
                name: 'test',
                data: {
                    data: [generatePlay()],
                    options: {
                        scrobbleFrom: 'testSource',
                        scrobbleTo: [],
                        checkTime: dayjs()
                    }
                }
            });
            expect(clients.scrobbleToNamesWarnings).is.empty;
            await Promise.race([
                pEvent(testClient.emitter, 'scrobbleQueued'),
                sleep(50)
            ])
            const queued = await testClient.getQueued(INGRESS_QUEUE);
            expect(queued.data).is.not.empty;
        });

        it('scrobbleTo is case-insensitive and ignores whitespace', async function() {

            const testClient = await generateTestScrobbler({id: 'test  foo ', name: 'test'});
            clients.clients.push(testClient);

            sEmitter.emit('discoveredToScrobble', {
                type: 'jellyfin',
                from: 'source',
                name: 'test',
                data: {
                    data: [generatePlay()],
                    options: {
                        scrobbleFrom: 'testSource',
                        scrobbleTo: ['TesT foO'],
                        checkTime: dayjs()
                    }
                }
            });
            expect(clients.scrobbleToNamesWarnings).is.empty;
            await Promise.race([
                pEvent(testClient.emitter, 'scrobbleQueued'),
                sleep(50)
            ])
            const queued = await testClient.getQueued(INGRESS_QUEUE);
            expect(queued.data).is.not.empty;
        });

    });

});
describe('Scrobbles before a time', function() {
    it('fetches up to max scrobbles before the time from the service', async function() {
        await using testScrobbler = await generateTestScrobbler();
        let asked: PaginatedTimeRangeOptions | undefined;
        testScrobbler.getScrobblesForTimeRange = async (opts) => {
            asked = opts as PaginatedTimeRangeOptions;
            return [generatePlay(), generatePlay(), generatePlay()];
        };
        expect(await testScrobbler.countScrobblesBefore(86_400_000, 2)).eq(2);
        expect(asked).to.deep.eq({from: 0, to: 86_399, fetchMax: 2});
        testScrobbler.getScrobblesForTimeRange = async () => [];
        expect(await testScrobbler.countScrobblesBefore(86_400_000, 2)).eq(0);
    });

    it('is undefined when the Client does not fetch its service scrobbles', async function() {
        await using testScrobbler = await generateTestScrobbler();
        testScrobbler.upstreamRefresh.refreshEnabled = false;
        expect(await testScrobbler.countScrobblesBefore(86_400_000, 2)).undefined;
    });
});

describe('Import job plays', function() {

    /** a job (and its mirror) in the scrobbler's db so plays can reference it */
    const createJob = async (scrobbler: TestScrobbler): Promise<number> => {
        const db = scrobbler.playRepoTest.db;
        const [mirror] = await db.insert(playMirrors).values({service: 'lastfm', account: null, name: 'test'}).returning();
        const [job] = await db.insert(jobs).values({name: 'job', mirrorId: mirror.id, rangeTo: dayjs()}).returning();
        return job.id;
    }

    /** a job play as the export loop builds it: transformed data, untransformed mirror play as original */
    const jobPlay = (mirrorPlay: PlayObject, title: string): PlayObject => {
        const play = clone(mirrorPlay);
        play.data.track = nameToCredit(title);
        play.original = {play: mirrorPlay};
        return play;
    }

    it('links the play to the job and persists job meta', async function() {
        await using testScrobbler = await generateTestScrobbler();
        const jobId = await createJob(testScrobbler);

        const created = await testScrobbler.queuePlay(jobPlay(generatePlay({}, {parsedFrom: 'history', newFromSource: true}), 'A'), undefined, {jobId});
        expect(created).length(1);
        const [row] = await testScrobbler.playRepoTest.findPlays({uid: [created[0].uid]});
        expect(row.jobId).eq(jobId);
        expect(row.parentId).is.null;
        expect(row.play.meta.jobId).eq(jobId);
        expect(row.play.meta.parsedFrom).eq('job');
        expect(row.play.meta.newFromSource).is.false;
        // existing plays keep their job
        await expect(testScrobbler.queuePlay([{...row, queueStates: []}], undefined, {jobId})).to.be.rejectedWith(/jobId/);
    });

    it('skips re-queueing the same mirror play even when job transforms changed its data', async function() {
        await using testScrobbler = await generateTestScrobbler();
        const jobId = await createJob(testScrobbler);
        const mirrorPlay = generatePlay();

        expect(await testScrobbler.queuePlay(jobPlay(mirrorPlay, 'First transform'), undefined, {jobId})).length(1);
        expect(await testScrobbler.queuePlay(jobPlay(mirrorPlay, 'Second transform'), undefined, {jobId})).length(0);
        // a different mirror play is still queued
        expect(await testScrobbler.queuePlay(jobPlay(generatePlay(), 'Second transform'), undefined, {jobId})).length(1);
    });

    it('queues a job play again when the existing client play failed', async function() {
        await using testScrobbler = await generateTestScrobbler();
        const jobId = await createJob(testScrobbler);
        const mirrorPlay = generatePlay();

        const [first] = await testScrobbler.queuePlay(jobPlay(mirrorPlay, 'A'), undefined, {jobId});
        await testScrobbler.playRepoTest.setStateById('failed', [first.id]);
        expect(await testScrobbler.queuePlay(jobPlay(mirrorPlay, 'A'), undefined, {jobId})).length(1);
        // the new play is not failed so it blocks another copy
        expect(await testScrobbler.queuePlay(jobPlay(mirrorPlay, 'A'), undefined, {jobId})).length(0);
    });

    it('finds a job play made from the same mirror play at the same time only', async function() {
        await using testScrobbler = await generateTestScrobbler();
        const jobId = await createJob(testScrobbler);
        const t = dayjs('2020-01-01T00:00:00Z');
        const mirrorPlay = generatePlay({playDate: t});
        // a burst sibling: same data, a second later
        const sibling = clone(mirrorPlay);
        sibling.data.playDate = t.add(1, 's');

        const [first] = await testScrobbler.queuePlay(jobPlay(mirrorPlay, 'A'), undefined, {jobId});
        const repo = testScrobbler.playRepoTest;
        expect((await repo.findJobPlayExact(jobPlay(mirrorPlay, 'B'), {jobId, input: mirrorPlay}))?.id).eq(first.id);
        expect(await repo.findJobPlayExact(jobPlay(sibling, 'A'), {jobId, input: sibling})).is.undefined;
        expect(await repo.findJobPlayExact(jobPlay(mirrorPlay, 'A'), {jobId: jobId + 1, input: mirrorPlay})).is.undefined;
        await repo.setStateById('failed', [first.id]);
        expect(await repo.findJobPlayExact(jobPlay(mirrorPlay, 'A'), {jobId, input: mirrorPlay, notStates: ['failed']})).is.undefined;
    });

    describe('without a dupe check', function() {
        const burst = (count: number) => {
            const first = generatePlay({playDate: dayjs('1970-01-01T00:00:01Z')});
            return Array.from({length: count}, (_, i) => {
                const p = clone(first);
                p.data.playDate = first.data.playDate!.add(i, 's');
                return p;
            });
        }

        it('queues every play of a burst, and each mirror play only once', async function() {
            await using testScrobbler = await generateTestScrobbler();
            const jobId = await createJob(testScrobbler);
            const plays = burst(5);
            // the fuzzy pre-queue check finds each play's earlier sibling
            const checked = await createJob(testScrobbler);
            expect(await testScrobbler.queuePlay(plays.map(p => jobPlay(p, 'A')), undefined, {jobId: checked})).length.lessThan(5);

            expect(await testScrobbler.queuePlay(plays.map(p => jobPlay(p, 'A')), {dupeCheck: false}, {jobId})).length(5);
            // queued again (IE a restart before the export saved its cursor)
            expect(await testScrobbler.queuePlay(plays.map(p => jobPlay(p, 'A')), {dupeCheck: false}, {jobId})).length(0);
        });

        it('keeps dupeCheck and upstreamCheck when queued again, unless the request sets them', async function() {
            await using testScrobbler = await generateTestScrobbler();
            const jobId = await createJob(testScrobbler);
            const [created] = await testScrobbler.queuePlay([jobPlay(burst(1)[0], 'A')], {dupeCheck: false, upstreamCheck: false}, {jobId});
            const context = async () => (await testScrobbler.playRepoTest.findByUid(created.uid))!.queueStates.find(x => x.queueName === INGRESS_QUEUE)!.context;
            const requeue = async (ctx?: QueueContext) => testScrobbler.queuePlay([(await testScrobbler.playRepoTest.findByUid(created.uid))!], ctx);

            // like a dead letter retry
            await requeue({reason: 'dead'});
            expect(await context()).to.deep.eq({dupeCheck: false, upstreamCheck: false, reason: 'dead'});
            await requeue({isRetry: true, dupeCheck: true});
            expect(await context()).to.deep.eq({dupeCheck: true, upstreamCheck: false, isRetry: true});
        });

        it('leaves them out of the ranges fetched for dupe checks', async function() {
            await using testScrobbler = await generateTestScrobbler();
            const jobId = await createJob(testScrobbler);
            const [unchecked, checked] = burst(2);
            checked.data.track = nameToCredit('Other');
            await testScrobbler.queuePlay([jobPlay(unchecked, 'A')], {dupeCheck: false}, {jobId});
            await testScrobbler.queuePlay([jobPlay(checked, 'B')], undefined, {jobId});
            const ranged = await testScrobbler.playRepoTest.getQueuedScrobbleRange(INGRESS_QUEUE);
            expect(ranged.map(x => x.data.track?.name)).to.deep.eq(['B']);
        });
    });

    it('counts scrobbled job plays as non-live', async function() {
        await using testScrobbler = await normalizedMonitoringScrobbler();
        const jobId = await createJob(testScrobbler);
        const play = generatePlay({playDate: normalizedWithMixedDur[normalizedWithMixedDur.length - 3].data.playDate!.add(3, 'seconds')});

        // 'scrobble' is emitted before the count is updated, wait for processing to finish
        const processed = pEvent(testScrobbler.emitter, 'queueEmptied', {timeout: 3000, filter: (e: {data: {processed: number}}) => e.data.processed > 0});
        await testScrobbler.queuePlay(jobPlay(play, play.data.track!.name), undefined, {jobId});
        await processed;
        expect((await testScrobbler.playRepoTest.findPlays({jobId}))[0].state).eq('scrobbled');

        const component = testScrobbler['dbComponent'];
        expect(component.countNonLive).eq(1);
        expect(component.countLive).eq(0);
        expect(testScrobbler.tracksScrobbledTotal).eq(0);
        expect(testScrobbler.tracksScrobbled).eq(0);
    });

    it('does not notify per play for job plays', async function() {
        await using testScrobbler = await generateTestScrobbler();
        const notify = spy(testScrobbler, 'notify');
        const payload = {title: 'Scrobble Error', message: 'failed', priority: 'error' as const};

        await testScrobbler['notifyScrobbleFailure'](generatePlay({}, {jobId: 1}), payload);
        expect(notify.called).is.false;
        await testScrobbler['notifyScrobbleFailure'](generatePlay(), payload);
        expect(notify.calledOnce).is.true;
    });

    it('scheduled dead letter processing skips job plays, user retries include them', async function() {
        await using testScrobbler = await generateTestScrobbler();
        testScrobbler.testRecentScrobbles = [];
        const jobId = await createJob(testScrobbler);

        const created = await testScrobbler.playRepoTest.createPlays([
            {...fixtureCreatePlay(), state: 'failed', input: {}},
            {...fixtureCreatePlay(), jobId, state: 'failed', input: {}},
        ] as RepositoryCreatePlayOpts[]);
        await testScrobbler.queueRepoTest.createMany(created.map(x => ({queueName: INGRESS_QUEUE, queueStatus: QUEUE_STATUS_FAILED, retries: 1, playId: x.id, componentId: testScrobbler.componentId})));

        const queuedIds = async () => (await testScrobbler.playRepoTest.findPlays({queues: [{queueName: INGRESS_QUEUE, queueStatus: 'queued'}]})).map(x => x.id);

        testScrobbler.deadLetterQueued = 2;
        await testScrobbler.processDeadLetterQueue(undefined, 'system', false, {excludeJobPlays: true});
        await testScrobbler['deadQueuePromise'];
        expect(await queuedIds()).eql([created[0].id]);
        // still counts the job play, like every other path that tracks it (one play was re-queued)
        expect(testScrobbler.deadLetterQueued).eq(1);

        await testScrobbler.processDeadLetterQueue(undefined, 'user');
        await testScrobbler['deadQueuePromise'];
        expect((await queuedIds()).sort()).eql(created.map(x => x.id).sort());
    });
});
