import { loggerTest } from "@foxxmd/logging";
import { expect } from 'chai';
import dayjs from "dayjs";
import { after, describe, it } from 'mocha';
import MockDate from 'mockdate';
import { generatePlay } from "../../../core/tests/utils/PlayTestUtils.ts";
import { WildcardEmitter } from "../../common/WildcardEmitter.ts";
import { playToSubmitPayload } from "../../common/vendor/listenbrainz/lzUtils.ts";
import { EndpointListenbrainzSource, playStateFromRequest } from "../../sources/EndpointListenbrainzSource.ts";
import { WebScrobblerSource } from "../../sources/WebScrobblerSource.ts";
import { SINGLE_USER_PLATFORM_ID } from "../../../core/Atomic.ts";
import type { Dayjs } from "dayjs";

/** Exposes the cleanup job's tick so a test can let time pass for its players */
class TickableWebScrobbler extends WebScrobblerSource {
    tickAll = async (now: Dayjs) => (await Promise.all(Array.from(this.players.keys()).map(key => this.tickPlayer(key, now)))).flat();
}

const internalConfig = {localUrl: new URL('https://example.com'), configDir: 'fake', dataDir: 'fake', logger: loggerTest, version: 'test'};

const createSource = async (inferProgress: boolean) => {
    const source = new EndpointListenbrainzSource('test', {id: `test-${Date.now()}`, data: {inferProgress}}, internalConfig, new WildcardEmitter());
    await source.initialize();
    return source;
}

describe('Inferred progress for event Sources', function () {

    after(() => MockDate.reset());

    it('scrobbles a listen from now playing events once it passes the threshold, not each scrobble event', async function () {
        using source = await createSource(true);
        const start = dayjs();
        const first = generatePlay({duration: 100});
        const second = generatePlay({duration: 100});

        MockDate.set(start.toDate());
        await source.handle(playStateFromRequest({...playToSubmitPayload(first), listen_type: 'playing_now'}));
        // the upstream player's own scrobble for the first track is not queued as-is
        MockDate.set(start.add(50, 's').toDate());
        await source.handle(playStateFromRequest({...playToSubmitPayload({...first, data: {...first.data, playDate: start}}), listen_type: 'single'}));
        expect(await source.playRepo.findPlays({})).length(0);

        // the second track replaces the first after 60s (60% of the track)
        MockDate.set(start.add(60, 's').toDate());
        await source.handle(playStateFromRequest({...playToSubmitPayload(second), listen_type: 'playing_now'}));

        const plays = await source.playRepo.findPlays({});
        expect(plays).length(1);
        expect(plays[0].play.meta.listen?.basis).eq('inferred');
        expect(plays[0].play.data.listenedFor).closeTo(60, 1);
        // the second track's inferred position is reported
        expect(Object.values(source.playersToJson())[0].position).closeTo(0, 1);
    });

    it('only mirrors now playing when inferred progress is off', async function () {
        using source = await createSource(false);
        await source.handle(playStateFromRequest({...playToSubmitPayload(generatePlay({duration: 100})), listen_type: 'playing_now'}));
        const [player] = Object.values(source.playersToJson());
        expect(player.nowPlayingMode).eq(true);
        expect(player.position).to.be.undefined;
    });

    it('applies the WebScrobbler connector blocklist to listens that end on a cleanup tick', async function () {
        using source = new TickableWebScrobbler('test', {id: `ws-${Date.now()}`, data: {inferProgress: true, blacklist: ['youtube']}}, internalConfig, new WildcardEmitter());
        await source.initialize();
        const start = dayjs();
        const blocked = generatePlay({duration: 100}, {musicService: 'YouTube', nowPlaying: true});
        MockDate.set(start.toDate());
        await source.handle({platformId: SINGLE_USER_PLATFORM_ID, play: blocked, status: 'playing', stateUpdatedAt: start});
        // played to its inferred end without another event
        expect(await source.tickAll(start.add(110, 's'))).length(0);
    });
});
