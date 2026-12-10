import { loggerTest } from "@foxxmd/logging";
import { assert, expect } from 'chai';
import dayjs from "dayjs";
import clone from 'clone';
import { describe, it } from 'mocha';
import { NO_DEVICE, NO_USER } from '../../../core/Atomic.ts';
import type { PlayObject } from "../../../core/PlaySchema.ts";
import type { SourceProfile } from "../../../core/PlayerTrackerSchema.ts";
import { generatePlay } from "../../../core/tests/utils/PlayTestUtils.ts";
import type { PlayerStateDataMaybePlay } from "../../common/infrastructure/Atomic.ts";
import { explainPositionalChange } from "../../sources/PlayerTracker/explain.ts";
import { createSourceProfile } from "../../sources/PlayerTracker/profiles.ts";
import { PlayerTracker } from "../../sources/PlayerTracker/PlayerTracker.ts";
import { replayPlayerReplay } from "../../sources/PlayerTracker/replay.ts";
import { listenedSeconds } from "../../sources/PlayerTracker/tracker.ts";
import { DEFAULT_SIM_POLICY, simulate, type UserAction } from "../utils/playerSimulator.ts";

const start = dayjs('2026-01-01T12:00:00Z');
const at = (seconds: number) => start.add(seconds, 's');
const track = (duration: number): PlayObject => generatePlay({duration});

const newTracker = (profile: Partial<SourceProfile> = {}) => new PlayerTracker(loggerTest, [NO_DEVICE, NO_USER], createSourceProfile({position: 'precise', ...profile}, {interval: 10}), DEFAULT_SIM_POLICY);
const update = (play: PlayObject | undefined, rest: Omit<PlayerStateDataMaybePlay, 'platformId' | 'play'> = {}): PlayerStateDataMaybePlay => ({platformId: [NO_DEVICE, NO_USER], play, ...rest});

const SAMPLE_INTERVALS = [1, 5, 10, 30];

describe('Listen tracker', function () {

    describe('Explaining a position change', function () {
        const base = {previousPosition: 100, previousWasPlaying: true, elapsedSeconds: 10, trackDuration: 194, baseToleranceSeconds: 3};
        const cases: [string, Partial<Parameters<typeof explainPositionalChange>[0]>, string][] = [
            ['moved as far as time passed', {observedPosition: 110}, 'continue'],
            ['moved less than time passed', {observedPosition: 103}, 'partial'],
            ['paused anchor moved forward', {previousWasPlaying: false, observedPosition: 105}, 'partial'],
            ['went back a fraction of a second', {observedPosition: 99.85, elapsedSeconds: 0.5}, 'jitter'],
            ['moved further than time allows', {observedPosition: 150}, 'seekForward'],
            ['went back to a point a fresh start could not reach', {observedPosition: 50}, 'seekBack'],
            ['played past the end and started over', {previousPosition: 190, observedPosition: 6}, 'loop'],
            ['was paused at the end and went back', {previousPosition: 194, previousWasPlaying: false, observedPosition: 29, elapsedSeconds: 31}, 'replay'],
            ['went back to the start mid-track', {observedPosition: 4}, 'restart'],
        ];
        for (const [name, change, kind] of cases) {
            it(`${name} = ${kind}`, function () {
                expect(explainPositionalChange({...base, observedPosition: 0, ...change}).kind).to.eq(kind);
            });
        }
    });

    describe('Decisions do not depend on sampling interval', function () {

        for (const interval of SAMPLE_INTERVALS) {
            describe(`Sampled every ${interval}s`, function () {

                it('counts each loop of a repeated track as a listen', function () {
                    const short = track(140);
                    const {ended} = simulate({
                        interval, atEnd: 'loop', until: 450,
                        actions: [{at: 0, action: 'play', track: short}, {at: 435, action: 'stop'}],
                    });
                    expect(ended.map(x => x.listen.startReason)).to.eql(['new', 'loop', 'loop', 'loop']);
                    for (const {listen} of ended.slice(0, 3)) {
                        expect(listenedSeconds(listen)).to.be.closeTo(140, 1);
                    }
                    expect(ended[1].listen.repeat).to.be.true;
                });

                // https://github.com/FoxxMD/multi-scrobbler/issues/691
                it('counts a track played again after it ended and sat paused at the end', function () {
                    const song = track(194);
                    const {ended} = simulate({
                        interval, until: 400,
                        actions: [
                            {at: 0, action: 'play', track: song, position: 28},
                            // ends at 166, sits paused at the end, user presses play 5s later
                            {at: 171, action: 'play', track: song, position: 0},
                            {at: 380, action: 'stop'},
                        ],
                    });
                    expect(ended).to.have.length(2);
                    // when an update lands on the 5s pause at the end it is a replay, otherwise it is indistinguishable from a loop
                    expect(ended[1].listen.startReason).to.be.oneOf(['replay', 'loop']);
                    expect(listenedSeconds(ended[0].listen)).to.be.closeTo(194 - 28, interval + 1);
                });

                for (const paused of [false, true]) {
                    it(`starts a new listen when going back to the start after passing the threshold (${paused ? 'after a pause' : 'while playing'})`, function () {
                        const song = track(194);
                        const actions: UserAction[] = paused
                            ? [{at: 0, action: 'play', track: song}, {at: 100, action: 'pause'}, {at: 700, action: 'play', track: song, position: 0}, {at: 1000, action: 'stop'}]
                            : [{at: 0, action: 'play', track: song}, {at: 100, action: 'seek', position: 0}, {at: 400, action: 'stop'}];
                        const {ended} = simulate({interval, until: paused ? 1030 : 430, actions});
                        expect(ended.map(x => x.listen.startReason)).to.eql(['new', 'restart']);
                        expect(listenedSeconds(ended[0].listen)).to.be.closeTo(100, interval + 1);
                    });
                }

                it('keeps one listen when going back to the start before passing the threshold', function () {
                    const song = track(194);
                    const {ended} = simulate({
                        interval, until: 300,
                        actions: [{at: 0, action: 'play', track: song}, {at: 60, action: 'seek', position: 0}, {at: 290, action: 'stop'}],
                    });
                    expect(ended).to.have.length(1);
                });

                it('keeps one listen when seeking back a short way', function () {
                    const song = track(194);
                    const {ended} = simulate({
                        interval, until: 220,
                        actions: [{at: 0, action: 'play', track: song}, {at: 155, action: 'seek', position: 125}, {at: 210, action: 'stop'}],
                    });
                    expect(ended).to.have.length(1);
                });
            });
        }
    });

    describe('Observed listens', function () {

        it('back-dates the start of a listen by its first reported position', function () {
            const tracker = newTracker();
            tracker.observe(update(track(300), {status: 'playing', position: 60}), at(0));
            expect(tracker.state.listen!.startedAt.isSame(at(-60))).to.be.true;
            expect(tracker.getApiState(at(0)).play!.data.playDate!.isSame(at(-60))).to.be.true;
        });

        it('does not split a segment on backward reporting jitter', function () {
            const tracker = newTracker();
            const song = track(300);
            tracker.observe(update(song, {status: 'playing', position: 10}), at(0));
            tracker.observe(update(song, {status: 'playing', position: 20}), at(10));
            tracker.observe(update(song, {status: 'playing', position: 19.85}), at(11));
            tracker.observe(update(song, {status: 'playing', position: 30}), at(21));
            expect(tracker.state.listen!.segments).to.have.length(1);
            expect(listenedSeconds(tracker.state.listen!)).to.eq(20);
        });

        it('calculates paused when the position stops moving', function () {
            const tracker = newTracker();
            const song = track(300);
            tracker.observe(update(song, {status: 'playing', position: 3}), at(0));
            tracker.observe(update(song, {status: 'playing', position: 13}), at(10));
            expect(tracker.state.activity).to.eq('playing');
            tracker.observe(update(song, {status: 'playing', position: 13}), at(20));
            expect(tracker.state.activity).to.eq('paused');
        });

        it('counts the end of the previous track using the new track position', function () {
            const tracker = newTracker();
            const first = track(100);
            tracker.observe(update(first, {status: 'playing', position: 80}), at(0));
            tracker.observe(update(first, {status: 'playing', position: 90}), at(10));
            // 10s later the next track is at 3s: the first track played 7 more seconds
            const [ended] = tracker.observe(update(track(200), {status: 'playing', position: 3}), at(20));
            expect(listenedSeconds(ended.listen)).to.eq(17);
            expect(listenedSeconds(tracker.state.listen!)).to.eq(3);
        });

        it('flags a listen as a repeat when the previous listen was the same track', function () {
            const tracker = newTracker();
            const a = track(100);
            const b = track(100);
            tracker.observe(update(a, {status: 'playing', position: 0}), at(0));
            tracker.observe(update(b, {status: 'playing', position: 0}), at(100));
            expect(tracker.state.listen!.repeat).to.be.false;
            tracker.observe(update(undefined, {status: 'stopped'}), at(150));
            tracker.observe(update(b, {status: 'playing', position: 0}), at(160));
            expect(tracker.state.listen!.repeat).to.be.true;
        });

        it('ends the listen when the player stops, even if it still shows the track', function () {
            const tracker = newTracker();
            const song = track(100);
            tracker.observe(update(song, {status: 'playing', position: 0}), at(0));
            tracker.observe(update(song, {status: 'playing', position: 90}), at(90));
            const ended = tracker.observe(update(song, {status: 'stopped', position: 0}), at(100));
            expect(ended.map(x => x.listen.endReason)).to.eql(['stopped']);
            tracker.observe(update(song, {status: 'playing', position: 5}), at(110));
            expect(tracker.state.listen!.repeat).to.be.true;
        });

        it('adds listen provenance to the Play', function () {
            const tracker = newTracker();
            tracker.observe(update(track(100), {status: 'playing', position: 0}), at(0));
            const play = tracker.getApiState(at(0)).play!;
            expect(play.meta.listen).to.include({tracker: tracker.state.tracker, seq: 1, startReason: 'new', basis: 'observed'});
        });
    });

    describe('Status-only Sources', function () {

        it('counts time between updates that both say playing', function () {
            const tracker = newTracker({position: 'none'});
            const song = track(300);
            for (const [time, status] of [[0, 'playing'], [10, 'playing'], [20, 'playing'], [30, 'paused'], [40, 'paused'], [50, 'playing'], [60, 'playing']] as const) {
                tracker.observe(update(song, {status}), at(time));
            }
            expect(listenedSeconds(tracker.state.listen!)).to.eq(30);
        });

        it('treats a missing status as playing after the first update', function () {
            const tracker = newTracker({position: 'none'});
            const song = track(300);
            tracker.observe(update(song), at(0));
            expect(tracker.state.activity).to.eq('unknown');
            tracker.observe(update(song), at(10));
            expect(tracker.state.activity).to.eq('playing');
            expect(listenedSeconds(tracker.state.listen!)).to.eq(10);
        });

        it('counts the time played while the Source stops and starts reporting positions', function () {
            // Subsonic and Jellyfin sometimes omit the position
            const tracker = newTracker({position: 'precise'});
            const song = track(300);
            for (const [time, position] of [[0, 0], [10, 10], [20, undefined], [30, undefined], [40, 40], [50, 50]] as const) {
                tracker.observe(update(song, {status: 'playing', position}), at(time));
            }
            expect(listenedSeconds(tracker.state.listen!)).to.eq(50);
        });

        it('splits a looping track at the end of the track', function () {
            const tracker = newTracker({position: 'none'});
            const song = track(60);
            const ended = [];
            for (let time = 0; time <= 70; time += 10) {
                ended.push(...tracker.observe(update(song, {status: 'playing'}), at(time)));
            }
            expect(ended).to.have.length(1);
            expect(listenedSeconds(ended[0].listen)).to.eq(60);
            expect(tracker.state.listen!.startReason).to.eq('loop');
            expect(listenedSeconds(tracker.state.listen!)).to.eq(10);
        });
    });

    describe('Coarse positions', function () {
        it('counts wall-clock time while positions lag within tolerance', function () {
            const tracker = newTracker({position: 'coarse', positionTolerance: 35});
            const song = track(300);
            tracker.observe(update(song, {status: 'playing', position: 0}), at(0));
            tracker.observe(update(song, {status: 'playing', position: 0}), at(10));
            tracker.observe(update(song, {status: 'playing', position: 30}), at(20));
            expect(listenedSeconds(tracker.state.listen!)).to.eq(20);
            expect(tracker.state.activity).to.eq('playing');
        });

        it('predicts from the paused position when it resumes with a lagging position', function () {
            const tracker = newTracker({position: 'coarse', positionTolerance: 35});
            const song = track(300);
            tracker.observe(update(song, {status: 'playing', position: 0}), at(0));
            tracker.observe(update(song, {status: 'playing', position: 60}), at(60));
            tracker.observe(update(song, {status: 'paused', position: 60}), at(70));
            tracker.observe(update(song, {status: 'paused', position: 60}), at(200));
            // Plex still reports a position from before the pause
            tracker.observe(update(song, {status: 'playing', position: 58}), at(210));
            // paused at 70 (coarse positions count wall-clock time up to the pause), then played 10s
            expect(tracker.getApiState(at(220)).position).to.eq(80);
        });
    });

    describe('Liveness', function () {

        it('discovers a listen that passes the threshold once when stale and continues it if the player returns', function () {
            const tracker = newTracker({staleAfter: 20, orphanedAfter: 100});
            const song = track(100);
            for (let time = 0; time <= 60; time += 10) {
                tracker.observe(update(song, {status: 'playing', position: time}), at(time));
            }
            const staleEnded = tracker.tick(at(90));
            expect(staleEnded).to.have.length(1);
            expect(staleEnded[0].provisional).to.be.true;
            expect(tracker.state.link).to.eq('stale');
            // Now Playing clients clear the player based on this
            expect(tracker.getApiState(at(90)).status.calculated).to.eq('stale');

            // network blip: it kept playing
            tracker.observe(update(song, {status: 'playing', position: 95}), at(95));
            expect(tracker.state.link).to.eq('fresh');
            expect(tracker.state.listen!.seq).to.eq(1);
            const ended = tracker.observe(update(track(100), {status: 'playing', position: 0}), at(100));
            // already discovered while stale
            expect(ended).to.have.length(0);
        });

        it('counts the rest of the track when the player vanishes near its end', function () {
            const tracker = newTracker({staleAfter: 20, orphanedAfter: 100});
            const song = track(100);
            tracker.observe(update(song, {status: 'playing', position: 87}), at(0));
            tracker.observe(update(song, {status: 'playing', position: 97}), at(10));
            tracker.tick(at(40));
            expect(listenedSeconds(tracker.state.listen!)).to.eq(13);
        });

        it('uses the last known position when the player vanishes mid-track', function () {
            const tracker = newTracker({staleAfter: 20, orphanedAfter: 100});
            const song = track(300);
            for (const position of [3, 13, 23]) {
                tracker.observe(update(song, {status: 'playing', position}), at(position - 3));
            }
            tracker.tick(at(41));
            expect(listenedSeconds(tracker.state.listen!)).to.eq(20);
        });

        it('closes the listen when orphaned and is deleted later', function () {
            const tracker = newTracker({staleAfter: 20, orphanedAfter: 40});
            tracker.observe(update(track(300), {status: 'playing', position: 0}), at(0));
            const ended = tracker.tick(at(41));
            expect(ended.map(x => x.listen.endReason)).to.eql(['orphaned']);
            expect(tracker.getApiState(at(41)).status.calculated).to.eq('orphaned');
            expect(tracker.isDead(at(60))).to.be.false;
            expect(tracker.isDead(at(80))).to.be.true;
        });
    });

    describe('Inferred progress', function () {
        const inferred: Partial<SourceProfile> = {position: 'inferred', inference: {scrobbleOffset: 0.5}, staleAfter: 30, orphanedAfter: 60};
        const nowPlaying = (play: PlayObject) => update({...play, meta: {...play.meta, nowPlaying: true}}, {status: 'playing'});
        const scrobble = (play: PlayObject, playDate?: dayjs.Dayjs) => update({...play, data: {...play.data, playDate}, meta: {...play.meta, nowPlaying: false}}, {status: 'playing'});

        it('plays an inferred listen to the end of the track', function () {
            const tracker = newTracker(inferred);
            const song = track(200);
            tracker.observe(nowPlaying(song), at(0));
            expect(tracker.getApiState(at(50)).position).to.eq(50);
            expect(tracker.tick(at(100))).to.have.length(0);
            const ended = tracker.tick(at(210));
            expect(ended.map(x => x.listen.endReason)).to.eql(['expectedEnd']);
            expect(listenedSeconds(ended[0].listen)).to.eq(200);
        });

        it('treats the scrobble event after now playing as the same listen', function () {
            const tracker = newTracker(inferred);
            const song = track(200);
            tracker.observe(nowPlaying(song), at(0));
            tracker.observe(scrobble(song), at(100));
            expect(tracker.state.listen!.seq).to.eq(1);
        });

        it('estimates the start from the scrobble offset when the event has no start time', function () {
            const tracker = newTracker(inferred);
            tracker.observe(scrobble(track(200)), at(100));
            expect(tracker.state.listen!.startedAt.isSame(at(0))).to.be.true;
        });

        it('cuts a listen short when another track replaces it', function () {
            const tracker = newTracker(inferred);
            tracker.observe(nowPlaying(track(200)), at(0));
            const ended = tracker.observe(nowPlaying(track(200)), at(60));
            expect(ended.map(x => x.listen.endReason)).to.eql(['superseded']);
            expect(listenedSeconds(ended[0].listen)).to.eq(60);
        });

        it('counts the same track reported again after it ended as a new listen', function () {
            const tracker = newTracker(inferred);
            const song = track(100);
            tracker.observe(nowPlaying(song), at(0));
            const ended = tracker.observe(nowPlaying(song), at(105));
            expect(ended).to.have.length(1);
            expect(tracker.state.listen!.repeat).to.be.true;
        });

        it('stops inferring progress while paused', function () {
            const tracker = newTracker(inferred);
            const song = track(200);
            tracker.observe(nowPlaying(song), at(0));
            tracker.observe(update(song, {status: 'paused'}), at(50));
            tracker.observe(update(song, {status: 'playing'}), at(150));
            expect(tracker.state.listen!.expectedEndAt!.isSame(at(300))).to.be.true;
            const ended = tracker.tick(at(300));
            expect(listenedSeconds(ended[0].listen)).to.eq(200);
        });

        it('reports a projected position as of now, so consumers do not add the time since the update again', function () {
            const tracker = newTracker(inferred);
            tracker.observe(nowPlaying(track(200)), at(0));
            const state = tracker.getApiState(at(50));
            expect(state.position).to.eq(50);
            expect(dayjs(state.playerLastUpdatedAt).isSame(at(50))).to.be.true;
        });

        it('assumes a typical track length for a track without a duration', function () {
            const tracker = newTracker({...inferred, inference: {scrobbleOffset: 0.5, defaultDuration: 240}});
            tracker.observe(nowPlaying(generatePlay({duration: undefined})), at(0));
            expect(tracker.tick(at(200))).to.have.length(0);
            expect(tracker.state.link).to.eq('fresh');
            const ended = tracker.tick(at(250));
            expect(ended.map(x => x.listen.endReason)).to.eql(['expectedEnd']);
            expect(listenedSeconds(ended[0].listen)).to.eq(240);
        });

        it('completes a listen discovered while stale when its playback was last seen', function () {
        const tracker = newTracker();
        const song = track(150);
        for (let time = 0; time <= 100; time += 10) {
            tracker.observe(update(song, {status: 'playing', position: time}), at(time));
        }
        const [stale] = tracker.tick(at(140));
        expect(stale.provisional).to.eq(true);
        expect(tracker.toPlayObject(stale.listen, true, at(140)).data.playDateCompleted!.isSame(at(100))).to.eq(true);
    });

    describe('A scrobble sent when the track finishes is not a second playthrough', function () {
            const song = track(200);

            it('when the listen already ended at its expected end', function () {
                const tracker = newTracker(inferred);
                tracker.observe(nowPlaying(song), at(0));
                expect(tracker.tick(at(200))).to.have.length(1);
                expect(tracker.observe(scrobble(song, at(0)), at(201))).to.have.length(0);
                expect(tracker.observe(scrobble(song), at(202))).to.have.length(0);
                expect(tracker.state.listen).to.be.undefined;
                expect(tracker.tick(at(400))).to.have.length(0);
            });

            it('when no tick ended the listen first', function () {
                const tracker = newTracker(inferred);
                tracker.observe(nowPlaying(song), at(0));
                tracker.observe(scrobble(song, at(0)), at(201));
                const ended = tracker.tick(at(210));
                expect(ended.map(x => x.listen.seq)).to.eql([1]);
                expect(tracker.tick(at(400))).to.have.length(0);
            });

            it('when the next track already started', function () {
                const tracker = newTracker(inferred);
                tracker.observe(nowPlaying(song), at(0));
                tracker.observe(nowPlaying(track(150)), at(200));
                expect(tracker.observe(scrobble(song, at(0)), at(202))).to.have.length(0);
                expect(tracker.state.listen!.seq).to.eq(2);
            });

            it('but a scrobble for a later playthrough is', function () {
                const tracker = newTracker(inferred);
                tracker.observe(scrobble(song), at(100));
                tracker.observe(scrobble(song), at(300));
                expect(tracker.state.listen!.seq).to.eq(2);
            });
        });

        it('continues a paused listen when it resumes after the player was orphaned', function () {
            const tracker = newTracker(inferred);
            const song = track(200);
            tracker.observe(nowPlaying(song), at(0));
            tracker.observe(update(song, {status: 'paused'}), at(120));
            for (let time = 130; time < 300; time += 10) {
                tracker.tick(at(time));
            }
            expect(tracker.state.link).to.eq('orphaned');
            // a paused inferred player is kept well past the usual 2x orphanedAfter so it can still be resumed
            expect(tracker.isDead(at(300))).to.eq(false);
            expect(tracker.isDead(at(120 + 30 * 60))).to.eq(true);
            const orphanedState = tracker.state;
            tracker.observe(update(song, {status: 'playing'}), at(300));
            expect(tracker.state.listen!.seq).to.eq(1);
            // earlier states (replay snapshots) are not changed by the reopen
            expect(orphanedState.previousListen!.endReason).to.eq('orphaned');
            // it passed the threshold (120s of 200) when it was orphaned, so it was discovered then
            expect(tracker.tick(at(400))).to.have.length(0);
            expect(tracker.state.listen).to.be.undefined;
            expect(listenedSeconds(tracker.state.previousListen!)).to.eq(200);
        });

        it('keeps the player after the listen reaches its expected end so a late scrobble confirms it', function () {
            const tracker = newTracker(inferred);
            const song = track(200);
            tracker.observe(nowPlaying(song), at(0));
            const ended = [];
            for (let time = 10; time <= 200; time += 10) {
                ended.push(...tracker.tick(at(time)));
            }
            expect(ended).to.have.length(1);
            // silence counts from the expected end, not the now playing event at 0
            expect(tracker.state.link).to.eq('fresh');
            expect(tracker.isDead(at(200))).to.eq(false);
        });

        it('hands over a resumed listen that did not pass the threshold before the pause', function () {
            const tracker = newTracker(inferred);
            const song = track(200);
            tracker.observe(nowPlaying(song), at(0));
            tracker.observe(update(song, {status: 'paused'}), at(20));
            for (let time = 30; time < 200; time += 10) {
                tracker.tick(at(time));
            }
            tracker.observe(update(song, {status: 'playing'}), at(200));
            const ended = tracker.tick(at(400));
            expect(ended.map(x => x.listen.seq)).to.eql([1]);
            expect(listenedSeconds(ended[0].listen)).to.eq(200);
        });
    });

    describe('Replay', function () {
        it('reproduces the decisions that produced a listen', function () {
            const song = track(140);
            const {tracker, ended} = simulate({
                interval: 10, atEnd: 'loop', until: 300,
                actions: [{at: 0, action: 'play', track: song}],
            });
            const listen = ended[ended.length - 1].listen;
            const replay = tracker.replayFor(listen);
            assert.isDefined(replay);
            // survives being stored as JSON
            const steps = replayPlayerReplay(JSON.parse(JSON.stringify(replay)));
            expect(steps.map(x => x.notes)).to.eql(steps.map(x => x.recordedNotes));
            expect(steps.flatMap(x => x.ended).map(x => x.listen.seq)).to.include(listen.seq);
            expect(replay!.entries[0].player.status.calculated).to.be.a('string');
        });

        it('keeps only a few steps from before the listen, not the whole previous listen', function () {
            const tracker = newTracker();
            const song = track(300);
            for (let time = 0; time <= 100; time += 10) {
                tracker.observe(update(clone(song), {status: 'playing', position: time}), at(time));
            }
            // a different track: opens listen #2 at step index 11
            const other = track(300);
            tracker.observe(update(clone(other), {status: 'playing', position: 0}), at(110));
            tracker.observe(update(clone(other), {status: 'playing', position: 10}), at(120));
            const replay = tracker.replayFor(tracker.state.listen!)!;
            expect(replay.listenSeq).eq(2);
            expect(replay.listenStartIndex).eq(3);
            expect(replay.entries).to.have.length(5);
            expect(replay.entries[replay.listenStartIndex!].notes.join(' ')).to.include('Started listen #2');
        });

        it('stores each distinct play once, though Sources build a new PlayObject every poll', function () {
            const tracker = newTracker();
            const song = track(100);
            for (let time = 0; time <= 60; time += 10) {
                tracker.observe(update(clone(song), {status: 'playing', position: time}), at(time));
            }
            const [ended] = tracker.observe(update(track(100), {status: 'playing', position: 0}), at(70));
            const replay = tracker.replayFor(ended.listen);
            expect(replay!.plays).to.have.length(2);
            expect(new Set(replay!.entries.map(x => x.input.kind === 'observation' ? x.input.observation.playIndex : undefined))).to.eql(new Set([0, 1]));
        });
    });
});
