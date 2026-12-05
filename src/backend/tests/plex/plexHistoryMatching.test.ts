import { expect } from 'chai';
import dayjs from "dayjs";
import { describe, it } from 'mocha';
import { SOURCE_SOT } from "../../../core/Atomic.ts";
import { nameToCredit } from "../../../core/MusicMetadata.ts";
import { generatePlay } from "../../../core/tests/utils/PlayTestUtils.ts";
import { LOCAL_USER } from "../../common/vendor/plex/plexPlays.ts";
import { findCoveringSpan, type HistoryListen, historyPlayToListen, listenKey, type ListenSpan, playToSpan } from "../../sources/plexHistory/plexHistoryMatching.ts";

const START = dayjs('2026-12-04T18:00:00Z');

const liveSpan = (overrides: Partial<ListenSpan> = {}): ListenSpan => ({
    user: 'myuser',
    titles: ['faster'],
    playDate: START,
    playDateCompleted: START.add(200, 's'),
    duration: 200,
    fromHistory: false,
    ...overrides
});

const listen = (secondsAfterStart: number, overrides: Partial<HistoryListen> = {}): HistoryListen =>
    ({users: ['MyUser'], title: 'Faster', playedAt: START.unix() + secondsAfterStart, ...overrides});

const covers = (span: ListenSpan, secondsAfterStart: number, duration?: number): boolean =>
    findCoveringSpan([span], listen(secondsAfterStart, {duration})) !== undefined;

describe('Plex history matching', function () {

    it('identifies a listen by user and title, ignoring case and spaces', function () {
        expect(listenKey('MyUser', 'Faster')).to.eq(listenKey('myuser', ' faster'));
        expect(listenKey('MyUser', 'Faster')).to.not.eq(listenKey('Guest', 'Faster'));
    });

    it("matches the owner's entries to the local user's plays too", function () {
        const users = (accountID: number, user: string) => {
            const entry = {historyKey: '/status/sessions/history/1', title: 'Faster', viewedAt: START.unix(), accountID};
            return historyPlayToListen({entry, id: 1, play: generatePlay({}, {user})}).users;
        };
        expect(users(1, 'MyUser')).to.eql(['MyUser', LOCAL_USER]);
        expect(users(2, 'Guest')).to.eql(['Guest']);
    });

    describe('Coverage', function () {

        it('a live play covers listens from 60 s before it started until 0.25 x duration after it ended', function () {
            const span = liveSpan();
            expect(covers(span, -60)).to.be.true;
            expect(covers(span, -61)).to.be.false;
            expect(covers(span, 250)).to.be.true;
            expect(covers(span, 251)).to.be.false;
        });

        it('a live play covers listens at most 300 s after a long track ended', function () {
            const span = liveSpan({duration: 2000, playDateCompleted: START.add(2000, 's')});
            expect(covers(span, 2300)).to.be.true;
            expect(covers(span, 2301)).to.be.false;
        });

        it('a live play ends at its completion time when that is after start + duration, as after a pause', function () {
            expect(covers(liveSpan({playDateCompleted: START.add(1400, 's')}), 1450)).to.be.true;
        });

        it('a live play without a duration covers listens until 60 s after it ended', function () {
            const span = liveSpan({duration: undefined});
            expect(covers(span, 260)).to.be.true;
            expect(covers(span, 261)).to.be.false;
        });

        it('a play from history covers timestamps of the same listen, using the duration of the listen first', function () {
            const span = liveSpan({fromHistory: true, playDateCompleted: START});
            expect(covers(span, -149)).to.be.true;
            expect(covers(span, 150)).to.be.false;
            expect(covers(span, 100, 100)).to.be.false;
        });

        it('a play from history covers timestamps at most 2 s away when no duration is known', function () {
            const span = liveSpan({fromHistory: true, playDateCompleted: START, duration: undefined});
            expect(covers(span, 2)).to.be.true;
            expect(covers(span, 3)).to.be.false;
        });

        it("finds a covering span by user, ignoring case, and by any of the span's titles", function () {
            const span = liveSpan({titles: ['faster (remastered)', 'faster']});
            expect(findCoveringSpan([span], listen(100))).to.eq(span);
            expect(findCoveringSpan([span], listen(100, {users: ['Guest']}))).to.be.undefined;
            expect(findCoveringSpan([span], listen(100, {users: ['Guest', 'MyUser']}))).to.eq(span);
            expect(findCoveringSpan([span], listen(100, {title: 'Roses'}))).to.be.undefined;
        });
    });

    describe('Spans of plays', function () {

        it('uses the titles of the play and of its input', function () {
            const play = generatePlay({track: nameToCredit('Faster (Remastered)'), playDate: START, duration: 200}, {user: 'MyUser'});
            const input = generatePlay({track: nameToCredit('Faster')});
            const span = playToSpan(play, input)!;
            expect(span.titles).to.eql(['faster (remastered)', 'faster']);
            expect(span.user).to.eq('myuser');
        });

        it('has no span for a play without a play date', function () {
            const play = generatePlay({track: nameToCredit('Faster')});
            play.data.playDate = undefined;
            expect(playToSpan(play)).to.be.undefined;
        });

        it('tells plays from history from live ones', function () {
            const play = generatePlay({track: nameToCredit('Faster'), playDate: START}, {user: 'MyUser', sourceSOT: SOURCE_SOT.HISTORY});
            expect(playToSpan(play)!.fromHistory).to.be.true;
            play.meta.sourceSOT = SOURCE_SOT.PLAYER;
            expect(playToSpan(play)!.fromHistory).to.be.false;
        });
    });
});
