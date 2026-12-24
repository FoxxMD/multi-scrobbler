import { expect } from 'chai';
import { describe, it } from 'mocha';
import { creditIsrc, creditMbid, creditsToNames } from "../../../core/MusicMetadata.ts";
import { JRiverSource, JRIVER_FIELDS_PRESETS, resolveJRiverFields } from "../../sources/JRiverSource.ts";
import type { Info } from "../../common/vendor/JRiverApiClient.ts";

const info = (extra: Record<string, string> = {}): Info => ({
    ZoneID: '1',
    ZoneName: 'Test Zone',
    State: '2',
    PositionMS: 10000,
    DurationMS: 200000,
    Artist: 'Cool Artist',
    Album: 'Cool Album',
    Name: 'Cool Track',
    Status: 'Playing',
    FileKey: '1234',
    ...extra
});

describe('JRiver Source', function () {

    describe('Parses Playback/Info payloads', function () {

        it('Parses a standard payload without custom fields', function () {
            const play = JRiverSource.formatPlayObj(info());
            expect(play.data.track?.name).eq('Cool Track');
            expect(play.data.album?.name).eq('Cool Album');
            expect(creditsToNames(play.data.artists!)).eql(['Cool Artist']);
            expect(play.data.track?.metadata).to.be.undefined;
            expect(play.data.album?.metadata).to.be.undefined;
            expect(play.data.artists![0].metadata).to.be.undefined;
        });

        it('Attaches MusicBrainz and ISRC metadata from configured fields', function () {
            const play = JRiverSource.formatPlayObj(info({
                MUSICBRAINZ_TRACKID: 'recording-id',
                MUSICBRAINZ_ALBUMID: 'release-id',
                MUSICBRAINZ_ARTISTID: 'artist-id',
                ISRC: 'isrc-id'
            }), {
                fields: {
                    recordingMbid: 'MUSICBRAINZ_TRACKID',
                    releaseMbid: 'MUSICBRAINZ_ALBUMID',
                    artistMbids: 'MUSICBRAINZ_ARTISTID',
                    isrc: 'ISRC'
                }
            });
            expect(creditMbid(play.data.track, 'recording')).eq('recording-id');
            expect(creditIsrc(play.data.track)).eq('isrc-id');
            expect(creditMbid(play.data.album, 'release')).eq('release-id');
            expect(creditMbid(play.data.artists![0], 'artist')).eq('artist-id');
        });

        it('Does not attach metadata for empty or missing custom fields', function () {
            const play = JRiverSource.formatPlayObj(info({MUSICBRAINZ_TRACKID: ''}), {
                fields: {recordingMbid: 'MUSICBRAINZ_TRACKID', isrc: 'ISRC'}
            });
            expect(play.data.track?.metadata).to.be.undefined;
        });

        it('Uses the configured artist list field instead of Artist', function () {
            const play = JRiverSource.formatPlayObj(info({ARTISTS: 'Artist A;Artist B'}), {
                fields: {artists: 'ARTISTS'}
            });
            expect(creditsToNames(play.data.artists!)).eql(['Artist A', 'Artist B']);
        });

        it('Falls back to Artist when the configured artist list field is empty', function () {
            const play = JRiverSource.formatPlayObj(info({ARTISTS: ''}), {
                fields: {artists: 'ARTISTS'}
            });
            expect(creditsToNames(play.data.artists!)).eql(['Cool Artist']);
        });

        it('Splits the artist field on semi-colons by default', function () {
            const play = JRiverSource.formatPlayObj(info({Artist: 'Artist A;Artist B'}));
            expect(creditsToNames(play.data.artists!)).eql(['Artist A', 'Artist B']);
        });

        it('Does not split the artist field on semi-colons when ignoreSemicolonDelimiter is true', function () {
            const play = JRiverSource.formatPlayObj(info({Artist: 'Artist A;Artist B'}), {ignoreSemicolonDelimiter: true});
            expect(creditsToNames(play.data.artists!)).eql(['Artist A;Artist B']);
        });

        it('Attaches artist mbids by position when counts match', function () {
            const play = JRiverSource.formatPlayObj(info({
                Artist: 'Artist A;Artist B',
                MUSICBRAINZ_ARTISTID: 'id-a;id-b'
            }), {fields: {artistMbids: 'MUSICBRAINZ_ARTISTID'}});
            expect(creditsToNames(play.data.artists!)).eql(['Artist A', 'Artist B']);
            expect(play.data.artists!.map(x => creditMbid(x, 'artist'))).eql(['id-a', 'id-b']);
        });

        it('Ignores artist mbids when counts do not match', function () {
            const play = JRiverSource.formatPlayObj(info({
                Artist: 'Artist A;Artist B',
                MUSICBRAINZ_ARTISTID: 'id-a'
            }), {fields: {artistMbids: 'MUSICBRAINZ_ARTISTID'}});
            expect(creditsToNames(play.data.artists!)).eql(['Artist A', 'Artist B']);
            expect(play.data.artists!.every(x => creditMbid(x, 'artist') === undefined)).to.be.true;
        });
    });

    describe('Resolves field config', function () {

        it('Returns no fields when nothing is configured', function () {
            expect(resolveJRiverFields()).eql({});
        });

        it('Applies the picard preset', function () {
            expect(resolveJRiverFields({fieldsPreset: 'picard'})).eql(JRIVER_FIELDS_PRESETS.picard);
        });

        it('Lets user fields override preset fields', function () {
            const resolved = resolveJRiverFields({fieldsPreset: 'picard', fields: {isrc: 'MY_ISRC'}});
            expect(resolved.isrc).eq('MY_ISRC');
            expect(resolved.recordingMbid).eq(JRIVER_FIELDS_PRESETS.picard.recordingMbid);
        });

        it('Does not erase preset fields with undefined user values', function () {
            const resolved = resolveJRiverFields({fieldsPreset: 'picard', fields: {isrc: undefined}});
            expect(resolved.isrc).eq(JRIVER_FIELDS_PRESETS.picard.isrc);
        });
    });
});
