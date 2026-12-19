import { describe, it } from 'mocha';
import { loggerTest } from "@foxxmd/logging";
import chai, { expect } from 'chai';
import asPromised from 'chai-as-promised';
import clone from "clone";
import YTMusicSource, { ytiHistoryResponseFromShelfToPlays, ytiHistoryResponseToListItems } from "../../sources/YTMusicSource.ts";
import ytHistoryRes from './ytres.json' with {type: 'json'};
import EventEmitter from "events";
import { generatePlay, generatePlays } from '../../../core/tests/utils/PlayTestUtils.ts';
import type {YTMusicSourceConfig} from '../../common/infrastructure/config/source/ytmusic.ts';
import { sleep } from '../../utils.ts';
import dayjs from 'dayjs';
import type {ApiResponse} from 'youtubei.js';
import type { MarkOptional } from 'ts-essentials';
import pEvent from 'p-event';
import MockDate from 'mockdate';
import { after } from 'mocha';
import type { PlayObject } from '../../../core/PlaySchema.ts';

chai.use(asPromised);

const createYtSource = async (opts?: {
    config?: MarkOptional<YTMusicSourceConfig, 'id'>,
    emitter?: EventEmitter
}) => {
    const {
        config = {
            options: {
                logDiff: true
            }
        },
        emitter = new EventEmitter
    } = opts || {};
    const source = new YTMusicSource('test', {id: `test-${Date.now()}`, ...config}, { localUrl: new URL('https://example.com'), configDir: 'fake', dataDir: 'fake', logger: loggerTest, version: 'test' }, emitter);
    // production defaults idle 1s before the discovery queue reports empty (queueEmptied) and poll stop() every 200ms
    source.queueIdleMs = 1;
    source.stopPollingWaitInterval = 10;
    await source.buildDatabase();
    await source.buildTransformRules();
    return source;
}

describe('Parses History', function () {

    it(`Parses a history response to tracks`, async function () {
        const items = ytiHistoryResponseToListItems(ytHistoryRes as ApiResponse);
        expect(items).length(10);
    });

    it(`Parses a history response plays with shelf name`, async function () {
        const items = ytiHistoryResponseFromShelfToPlays(ytHistoryRes as ApiResponse);
        expect(items[0]?.meta?.comment).to.eq('March 2023');
    });
});

describe('Handles temporal inconsistency in history', function () {

    it(`Adds new, prepended track`, async function () {

        const source = await createYtSource();

        const plays = [...generatePlays(10, {playDate: dayjs().subtract(10, 'minutes')}, { comment: 'Today' }), ...generatePlays(10, {playDate: dayjs().subtract(10, 'minutes')}, { comment: 'Yesterday' })];

        // emulating init, get history to use as base truth without discovering tracks
        expect(source.parseRecentAgainstResponse(plays).plays).length(20);

        source.polling = true;

        // first true poll emulating no new tracks played (should not add new tracks from base truth)
        expect(source.parseRecentAgainstResponse(plays).plays).length(0);

        // add new track played
        const prependedPlays = [generatePlay({}, { comment: 'Today' }), ...plays];
        const prependResult = source.parseRecentAgainstResponse(prependedPlays);
        expect(prependResult.plays).length(1);
        expect(prependResult).to.deep.include({consistent: true, diffType: 'added'});
        expect(prependResult.diffResults![2]).eq('prepend');

        expect(source.parseRecentAgainstResponse(prependedPlays).plays).length(0);
    });

    it(`Adds bumped, prepended track`, async function () {

        const source = await createYtSource();

        const plays = [...generatePlays(10, {playDate: dayjs().subtract(10, 'minutes')}, { comment: 'Today' }), ...generatePlays(10, {playDate: dayjs().subtract(10, 'minutes')}, { comment: 'Yesterday' })];

        // emulating init, get history to use as base truth without discovering tracks
        expect(source.parseRecentAgainstResponse(plays).plays).length(20);

        source.polling = true;

        // first true poll emulating no new tracks played (should not add new tracks from base truth)
        expect(source.parseRecentAgainstResponse(plays).plays).length(0);

        // add new track played that was seen in base truth (YT *bumps* track from earlier position to top of list)
        const bumpedList = [...plays.map(x => clone(x))];
        const bumped = bumpedList[6];
        bumpedList.splice(6, 1);
        bumpedList.unshift(bumped);

        const bumpedResults = source.parseRecentAgainstResponse(bumpedList);
        expect(bumpedResults.plays).length(1);
        expect(bumpedResults).to.deep.include({consistent: true, diffType: 'bump'});
        expect(bumpedResults.diffResults![2]).eq('prepend');
    });

    it(`Does not add appended track`, async function () {

        const source = await createYtSource();

        const plays = [...generatePlays(10, {playDate: dayjs().subtract(10, 'minutes')}, { comment: 'Today' }), ...generatePlays(10, {playDate: dayjs().subtract(10, 'minutes')}, { comment: 'Yesterday' })];

        // emulating init, get history to use as base truth without discovering tracks
        expect(source.parseRecentAgainstResponse(plays).plays).length(20);

        source.polling = true;

        // first true poll emulating no new tracks played (should not add new tracks from base truth)
        expect(source.parseRecentAgainstResponse(plays).plays).length(0);

        // track is erroneously added to end of history ("new" track played in the past, not temporally consistent)
        const appendPlays = [...plays.slice(1), generatePlay({}, { comment: 'Yesterday' })];
        const appenedResult =source.parseRecentAgainstResponse(appendPlays);
        expect(appenedResult.plays).length(0);
        expect(appenedResult).to.deep.include({consistent: false, diffType: 'added'});
        expect(appenedResult.diffResults![2]).eq('append');
    });

    it(`Detects outdated recent history when order was previously seen`, async function () {

        this.timeout(3700);

        const source = await createYtSource();

        const plays = [...generatePlays(10, {playDate: dayjs().subtract(10, 'minutes')}, { comment: 'Today' }), ...generatePlays(10, {playDate: dayjs().subtract(10, 'minutes')}, { comment: 'Yesterday' })];

        // emulating init, get history to use as base truth without discovering tracks
        expect(source.parseRecentAgainstResponse(plays).plays).length(20);

        source.polling = true;

        // first true poll emulating no new tracks played (should not add new tracks from base truth)
        expect(source.parseRecentAgainstResponse(plays).plays).length(0);

        // add new track played
        const newPlay = generatePlay({}, { comment: 'Today' });
        const prependedPlays = [newPlay, ...plays];
        expect(source.parseRecentAgainstResponse(prependedPlays).plays).length(1);

        await sleep(50);

        // YT returns outdated history
        // should be detected as append since "removed" track in last position from previous history is seen again
        const badAppend = source.parseRecentAgainstResponse(plays);
        expect(badAppend).to.deep.include({consistent: false, diffType: 'added', plays: []});
        expect(badAppend.diffResults![2]).eq('append');

        await sleep(10);

        // contiuned outdated history
        expect(source.parseRecentAgainstResponse(plays)).to.deep.include({consistent: true, plays: []});

        await sleep(10);

        // correct, current history is finally returned correctly
        const recentHistoryResult = source.parseRecentAgainstResponse(prependedPlays);
        expect(recentHistoryResult).to.deep.include({consistent: false, plays: []});
        // should detect that we have seen this history before and not duplicate add already discovered tracks
        expect(recentHistoryResult.reason).includes('(Add Plays Detected) YTM History has exact order as another recent response *where history was changed*')
    });
});

describe('Handles interim tracks', function () {

    it(`Does not add skipped plays`, async function () {

        await using source = await createYtSource();
        await source.startDiscoveryQueue();

        const plays = [...generatePlays(10, {playDate: dayjs().subtract(20, 'seconds')}, { comment: 'Today' }), ...generatePlays(10, {playDate: dayjs().subtract(20, 'seconds')}, { comment: 'Yesterday' })];

        // emulating init from 20 seconds, get history to use as base truth without discovering tracks
        expect(source.parseRecentAgainstResponse(plays).plays).length(20);

        source.polling = true;
        await source.queuePlay(plays);
        await Promise.race([pEvent(source.emitter, 'queueEmptied'), pEvent(source.emitter, 'discoveryQueueError')]);
        //await source.discover(plays);

        // first true poll emulating no new tracks played (should not add new tracks from base truth)
        expect(source.parseRecentAgainstResponse(plays).plays).length(0);

        // add new track played
        const firstPlay = generatePlay({duration: 120}, { comment: 'Today' });
        // add skipped tracks
        // both should be ignored since last discovered track was 20 seconds and both of these tracks length is longer than 50% of discovered time
        // but it should not ignore most recent track as that is the one that is playing
        const interimPlays = [generatePlay({duration: 120}, { comment: 'Today' }), generatePlay({duration: 200}, { comment: 'Today' })]
        const prependedPlays = [firstPlay, ...interimPlays, ...plays];
        const prependResult = source.parseRecentAgainstResponse(prependedPlays);
        expect(prependResult.plays).length(1);
        expect(prependResult.plays[prependResult.plays.length - 1].data.track?.name).eq(firstPlay.data.track?.name)
    });

    it(`Adds interim plays when discover time is plausible`, async function () {

        await using source = await createYtSource();
        await source.startDiscoveryQueue();

        const plays = [...generatePlays(10, {playDate: dayjs().subtract(2, 'minutes')}, { comment: 'Today' }), ...generatePlays(10, {playDate: dayjs().subtract(2, 'minutes')}, { comment: 'Yesterday' })];

        // emulating init from 20 seconds, get history to use as base truth without discovering tracks
        expect(source.parseRecentAgainstResponse(plays).plays).length(20);

        source.polling = true;
        await source.queuePlay(plays);
        await Promise.race([pEvent(source.emitter, 'queueEmptied'), pEvent(source.emitter, 'discoveryQueueError')]);
        //await source.discover(plays);

        // first true poll emulating no new tracks played (should not add new tracks from base truth)
        expect(source.parseRecentAgainstResponse(plays).plays).length(0);

        // add new track played
        const firstPlay = generatePlay({duration: 120}, { comment: 'Today' });
        // last discovered track was 2 minutes ago and 50% of both interim tracks (20s + 50s) fits in that, so both should be added
        const interimPlays = [generatePlay({duration: 40}, { comment: 'Today' }), generatePlay({duration: 100}, { comment: 'Today' })]
        const prependedPlays = [firstPlay, ...interimPlays, ...plays];
        const prependResult = source.parseRecentAgainstResponse(prependedPlays);
        expect(prependResult.plays).length(3);
        expect(prependResult.plays[prependResult.plays.length - 1].data.track?.name).eq(firstPlay.data.track?.name)
    });
});

class ObservableYtSource extends YTMusicSource {
    observe = (plays: PlayObject[]) => this.observeHistoryPlays(plays);
    hydrate = (plays: PlayObject[]) => this.observeHistoryPlays(plays, false);
}

describe('Inferred Progress', function () {

    after(() => MockDate.reset());

    const startPolling = async () => {
        const source = new ObservableYtSource('test', {id: `test-${Date.now()}`, data: {inferProgress: true}}, { localUrl: new URL('https://example.com'), configDir: 'fake', dataDir: 'fake', logger: loggerTest, version: 'test' }, new EventEmitter());
        await source.buildDatabase();
        await source.buildTransformRules();
        const history = generatePlays(20, {duration: 200});
        await source.hydrate(source.parseRecentAgainstResponse(history).plays);
        source.polling = true;
        return {source, history};
    }

    const poll = async (source: ObservableYtSource, history: PlayObject[], at: dayjs.Dayjs) => {
        MockDate.set(at.toDate());
        return await source.observe(source.parseRecentAgainstResponse(history).plays);
    }

    it('scrobbles a play once it passes the threshold, when the next play appears in history', async function () {
        const {source, history} = await startPolling();
        const start = dayjs();
        const first = generatePlay({duration: 200});
        const second = generatePlay({duration: 200});

        expect(await poll(source, [first, ...history.slice(0, 19)], start)).length(0);
        const discovered = await poll(source, [second, first, ...history.slice(0, 18)], start.add(120, 's'));
        expect(discovered).length(1);
        expect(discovered[0].data.track?.name).eq(first.data.track?.name);
        expect(discovered[0].data.listenedFor).closeTo(120, 1);
    });

    it('does not scrobble a play that was skipped', async function () {
        const {source, history} = await startPolling();
        const start = dayjs();
        const first = generatePlay({duration: 200});
        const second = generatePlay({duration: 200});

        await poll(source, [first, ...history.slice(0, 19)], start);
        expect(await poll(source, [second, first, ...history.slice(0, 18)], start.add(10, 's'))).length(0);
    });
});
