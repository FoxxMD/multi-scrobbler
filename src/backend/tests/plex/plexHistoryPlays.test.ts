import { expect } from 'chai';
import dayjs from "dayjs";
import { describe, it } from 'mocha';
import { NO_DEVICE, SOURCE_SOT } from "../../../core/Atomic.ts";
import { LOCAL_USER } from "../../common/vendor/plex/plexPlays.ts";
import { historyEntryToPlay, historyEntryUser } from "../../sources/plexHistory/plexHistoryPlays.ts";

const START = dayjs('2026-12-04T18:00:00Z');

const entry = (accountID?: number) => ({historyKey: '/status/sessions/history/1', title: 'Faster', viewedAt: START.unix(), accountID});

describe('Plex history plays', function () {

    it('names the user of an entry from its account', function () {
        const accounts = new Map([[0, ''], [1, 'OwnerAccount'], [2, 'Guest']]);
        const user = (accountID?: number) => historyEntryUser(entry(accountID), accounts, 'MyUser');
        expect(user(1)).to.eq('MyUser');
        expect(user(2)).to.eq('Guest');
        expect(user(0)).to.eq(LOCAL_USER);
        expect(user(3)).to.eq('Unknown account 3');
        expect(user()).to.eq('Unknown account');
    });

    it("has the entry as the play's raw data, and its user, device, library, and dates on the play before transforms", function () {
        const historyEntry = {...entry(2), type: 'track', parentTitle: 'Tweaker Poem', grandparentTitle: 'Frost Children', deviceID: 350};
        const context = {componentId: 1, user: 'Guest', device: {name: 'iPhone', clientIdentifier: 'bbbbbbbb-1111'}, app: 'Plexamp', library: 'Music'};
        const play = historyEntryToPlay(historyEntry, {title: 'Faster', duration: 216378}, context);

        expect(play.original!.data).to.eql(historyEntry);
        const {data, meta} = play.original!.play!;
        expect(data.playDate?.unix()).to.eq(START.unix());
        expect(data.playDateCompleted?.unix()).to.eq(START.unix());
        expect(data.duration).to.eq(216.378);
        expect(meta).to.include({user: 'Guest', deviceId: 'bbbbbbbb-1-Plexamp-iPhone', library: 'Music', sourceSOT: SOURCE_SOT.HISTORY});
        expect(play.meta).to.include({user: 'Guest', deviceId: 'bbbbbbbb-1-Plexamp-iPhone', library: 'Music', sourceSOT: SOURCE_SOT.HISTORY});

        expect(historyEntryToPlay(historyEntry, undefined, {...context, device: undefined, app: undefined}).meta.deviceId).to.eq(NO_DEVICE);
    });
});
