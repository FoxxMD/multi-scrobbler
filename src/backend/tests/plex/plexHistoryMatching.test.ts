import { expect } from 'chai';
import dayjs from "dayjs";
import { describe, it } from 'mocha';
import { SOURCE_SOT } from "../../../core/Atomic.ts";
import { nameToCredit } from "../../../core/MusicMetadata.ts";
import { generatePlay } from "../../../core/tests/utils/PlayTestUtils.ts";
import { LOCAL_USER } from "../../common/vendor/plex/PlexApiClient.ts";
import {
    findCoveringSpan,
    historyEntryUsers,
    listenKey,
    type ListenSpan,
    playToListenSpan,
    spanCoversEntry
} from "../../common/vendor/plex/PlexHistoryMatching.ts";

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

describe('Plex history matching', function () {

    describe('Listen keys', function () {

        it('identifies a listen by user and title, ignoring case and spaces, with the local user when there is none', function () {
            expect(listenKey('MyUser', 'Faster')).to.eq(listenKey('myuser', ' faster'));
            expect(listenKey(undefined, 'Faster')).to.eq(listenKey(LOCAL_USER, 'Faster'));
        });
    });

    describe('Span coverage', function () {

        it('a live play covers entries from 60 s before it started until 0.25 x duration after it ended', function () {
            const span = liveSpan();
            expect(spanCoversEntry(span, START.unix() - 60, undefined)).to.be.true;
            expect(spanCoversEntry(span, START.unix() - 61, undefined)).to.be.false;
            expect(spanCoversEntry(span, START.unix() + 250, undefined)).to.be.true;
            expect(spanCoversEntry(span, START.unix() + 251, undefined)).to.be.false;
        });

        it('a live play covers entries at most 300 s after a long track ended', function () {
            const span = liveSpan({duration: 2000, playDateCompleted: START.add(2000, 's')});
            expect(spanCoversEntry(span, START.unix() + 2300, undefined)).to.be.true;
            expect(spanCoversEntry(span, START.unix() + 2301, undefined)).to.be.false;
        });

        it('a live play ends at its completion time when that is after start + duration, as after a pause', function () {
            const span = liveSpan({playDateCompleted: START.add(1400, 's')});
            expect(spanCoversEntry(span, START.unix() + 1450, undefined)).to.be.true;
        });

        it('a live play without a duration covers entries until 60 s after it ended', function () {
            const span = liveSpan({duration: undefined});
            expect(spanCoversEntry(span, START.unix() + 260, undefined)).to.be.true;
            expect(spanCoversEntry(span, START.unix() + 261, undefined)).to.be.false;
        });

        it('a history play covers entries of the same listen, using the entry duration first', function () {
            const span = liveSpan({fromHistory: true, playDateCompleted: START});
            expect(spanCoversEntry(span, START.unix() - 149, undefined)).to.be.true;
            expect(spanCoversEntry(span, START.unix() + 150, undefined)).to.be.false;
            expect(spanCoversEntry(span, START.unix() + 100, 100)).to.be.false;
        });

        it("finds a covering span by user, ignoring case, and by any of the span's titles", function () {
            const span = liveSpan({titles: ['faster (remastered)', 'faster']});
            expect(findCoveringSpan([span], ['MyUser'], 'Faster', START.unix() + 100, undefined)).to.eq(span);
            expect(findCoveringSpan([span], ['Guest'], 'Faster', START.unix() + 100, undefined)).to.be.undefined;
            expect(findCoveringSpan([span], ['Guest', 'MyUser'], 'Faster', START.unix() + 100, undefined)).to.eq(span);
            expect(findCoveringSpan([span], ['MyUser'], 'Roses', START.unix() + 100, undefined)).to.be.undefined;
        });

        it("matches the owner's entries to the local user's plays too", function () {
            const entry = {historyKey: '/status/sessions/history/1', viewedAt: START.unix()};
            expect(historyEntryUsers({...entry, accountID: 1}, 'MyUser')).to.eql(['MyUser', LOCAL_USER]);
            expect(historyEntryUsers({...entry, accountID: 2}, 'Guest')).to.eql(['Guest']);
        });
    });

    describe('Spans of saved plays', function () {

        it('uses the titles of the play and of its input, and tells history plays from live ones', function () {
            const play = generatePlay({track: nameToCredit('Faster (Remastered)'), playDate: START, duration: 200}, {user: 'MyUser', sourceSOT: SOURCE_SOT.HISTORY});
            const input = generatePlay({track: nameToCredit('Faster')});
            const span = playToListenSpan(play, input)!;
            expect(span.titles).to.eql(['faster (remastered)', 'faster']);
            expect(span.user).to.eq('myuser');
            expect(span.fromHistory).to.be.true;

            play.meta.sourceSOT = SOURCE_SOT.PLAYER;
            play.meta.user = undefined;
            const live = playToListenSpan(play)!;
            expect(live.fromHistory).to.be.false;
            expect(live.user).to.eq(LOCAL_USER.toLocaleLowerCase());
        });

        it('has no span for a play without a play date', function () {
            const play = generatePlay({track: nameToCredit('Faster')});
            play.data.playDate = undefined;
            expect(playToListenSpan(play)).to.be.undefined;
        });
    });
});
