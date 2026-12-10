import { expect } from 'chai';
import { describe, it } from 'mocha';
import { buildReplayModel, entryAt, parseReplay, playerAt } from "../../../client/components/playerReplay/replayModel.ts";
import { generatePlay } from "../../../core/tests/utils/PlayTestUtils.ts";
import { simulate } from "../utils/playerSimulator.ts";

/** 100s track, polled every 10s: plays 0-50s (50s listened), pauses until 80s, plays on to 95s (65s listened) */
const replayJson = (thresholds = {}) => {
    const {tracker} = simulate({
        interval: 10,
        until: 95,
        policy: {scrobbleThresholds: thresholds},
        actions: [
            {at: 0, action: 'play', track: generatePlay({duration: 100})},
            {at: 50, action: 'pause'},
            {at: 80, action: 'resume'},
        ],
    });
    return tracker.replayFor(tracker.state.listen!)!;
}

describe('Replay model', function () {

    it('accepts the replay, its JSON text, or the whole playerReplay event', function () {
        // a persisted replay has gone through JSON, which drops undefined keys
        const json = JSON.parse(JSON.stringify(replayJson()));
        expect(parseReplay(json)).to.eql(json);
        expect(parseReplay(JSON.stringify(json))).to.eql(json);
        expect(parseReplay({eventName: 'playerReplay', data: json})).to.eql(json);
    });

    it('rejects something that is not a replay', function () {
        expect(() => parseReplay({version: 1})).to.throw();
        expect(() => parseReplay('not json')).to.throw();
    });

    it('places entries by real time, with the gap since the previous entry', function () {
        const model = buildReplayModel(replayJson());
        expect(model.entries[0].offsetSeconds).eq(0);
        expect(model.entries[0].gapSeconds).is.undefined;
        for (const entry of model.entries.slice(1)) {
            expect(entry.gapSeconds).eq(10);
        }
        expect(model.totalSeconds).eq(90);
    });

    it('keeps listening past the last entry only while the player is playing', function () {
        const model = buildReplayModel(replayJson());
        const playing = entryAt(model, 20);
        expect(playing.player.status.calculated).eq('playing');
        expect(playerAt(model, 24).position).closeTo(playerAt(model, 20).position! + 4, 0.01);

        const paused = entryAt(model, 60);
        expect(paused.player.status.calculated).eq('paused');
        expect(playerAt(model, 66).position).eq(playerAt(model, 60).position);
        expect(playerAt(model, 66).listenedDuration).eq(playerAt(model, 60).listenedDuration);
    });

    it('does not project the position past the end of the track', function () {
        const model = buildReplayModel(replayJson());
        // 90s is the last entry (position 60): 40s later would be past the 100s track
        expect(playerAt(model, 140).position).eq(100);
    });

    it('marks where listened time reaches a threshold, between entries', function () {
        // 50s are listened at the pause (t=50) and 60s at t=90: a 55s threshold is reached 5s after the resume at 80s, where no entry exists
        const model = buildReplayModel(replayJson({duration: 55, percent: null}));
        expect(model.markers).to.have.length(1);
        expect(model.markers[0]).to.include({kind: 'duration'});
        expect(model.markers[0].offsetSeconds).closeTo(85, 0.01);
    });

    it('has no marker for a threshold that is never reached', function () {
        const model = buildReplayModel(replayJson({duration: 10000, percent: null}));
        expect(model.markers).to.have.length(0);
    });
});
