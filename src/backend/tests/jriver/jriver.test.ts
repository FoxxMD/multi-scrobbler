import { loggerTest } from "@foxxmd/logging";
import { expect } from 'chai';
import { describe, it } from 'mocha';
import { http, HttpResponse } from 'msw';
import { FIELDS_PRESETS } from "../../common/infrastructure/config/source/jriver.ts";
import { type Info, JRiverApiClient } from "../../common/vendor/JRiverApiClient.ts";
import { JRiverSource } from "../../sources/JRiverSource.ts";
import { withRequestInterception } from "../utils/networking.ts";

const info = {
    ZoneID: '0',
    ZoneName: 'Player',
    State: '2',
    PositionMS: 1000,
    DurationMS: 200000,
    Artist: 'Artist A & Artist B',
    Album: 'Album',
    Name: 'Track',
    Status: 'Playing',
    FileKey: '123',
    MUSICBRAINZ_TRACKID: 'recording-id',
    MUSICBRAINZ_ALBUMID: 'release-id',
    MUSICBRAINZ_ARTISTID: 'artist-a-id;artist-b-id',
    ARTISTS: 'Artist A;Artist B',
    ISRC: 'GBAYE9700125',
} satisfies Info & Record<string, unknown>;

const fields = FIELDS_PRESETS.picard;

describe('JRiver Source', function () {

    it('ignores library fields that are not configured', function () {
        const {data} = JRiverSource.formatPlayObj(info);
        expect(data.track).to.deep.equal({name: 'Track'});
        expect(data.album).to.deep.equal({name: 'Album'});
        expect(data.artists).to.deep.equal([{name: 'Artist A & Artist B'}]);
    });

    it('attaches IDs and artists from configured library fields', function () {
        const {data} = JRiverSource.formatPlayObj(info, {fields});
        expect(data.track?.metadata).to.deep.equal([
            {name: 'musicbrainz', id: 'recording-id', idType: 'recording'},
            {name: 'isrc', id: 'GBAYE9700125'},
        ]);
        expect(data.album?.metadata).to.deep.equal([{name: 'musicbrainz', id: 'release-id', idType: 'release'}]);
        expect(data.artists).to.deep.equal([
            {name: 'Artist A', metadata: [{name: 'musicbrainz', id: 'artist-a-id', idType: 'artist'}]},
            {name: 'Artist B', metadata: [{name: 'musicbrainz', id: 'artist-b-id', idType: 'artist'}]},
        ]);
    });

    it('uses the first non-empty field when several are configured', function () {
        const {data} = JRiverSource.formatPlayObj({...info, MUSICBRAINZ_ALBUMID: '', 'MusicBrainz Album Id': 'mp3-release-id'} as Info, {fields});
        expect(data.album?.metadata).to.deep.equal([{name: 'musicbrainz', id: 'mp3-release-id', idType: 'release'}]);
    });

    it('falls back to Artist and drops artist IDs when the counts differ', function () {
        const {data} = JRiverSource.formatPlayObj({...info, ARTISTS: ''} as Info, {fields});
        expect(data.artists).to.deep.equal([{name: 'Artist A & Artist B'}]);
    });

    it('ignores an invalid ISRC', function () {
        const {data} = JRiverSource.formatPlayObj({...info, ISRC: 'DCOM002'} as Info, {fields: {isrc: 'ISRC'}});
        expect(data.track).to.deep.equal({name: 'Track'});
    });

    it('requests configured library fields as a semicolon-separated list', async function () {
        const url = 'http://jriver.test/MCWS/v1/';
        let requested: string | null = null;
        await withRequestInterception([
            http.get(`${url}Playback/Info`, ({request}) => {
                requested = new URL(request.url).searchParams.get('Fields');
                return HttpResponse.xml('<Response Status="OK"/>');
            })
        ], async () => {
            await new JRiverApiClient('test', {url, fields}, {logger: loggerTest}).getInfo();
        })();
        expect(requested).to.equal('MUSICBRAINZ_TRACKID;MusicBrainz Track Id;MUSICBRAINZ_ALBUMID;MusicBrainz Album Id;MUSICBRAINZ_ARTISTID;MusicBrainz Artist Id;ARTISTS;ISRC');
    });
});
