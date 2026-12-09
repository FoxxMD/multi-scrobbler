import { expect } from 'chai';
import { describe, it } from 'mocha';
import { LzExportListenSchema, lzKey, lzListenToRecord } from '../../jobs/listenbrainz/listenbrainzRecords.ts';

const mapping = {
    recording_name: 'Some Resolve',
    recording_mbid: '30d08f4c-d825-4ae1-b79c-44242cddd7c0',
    release_mbid: 'e96c2e7b-94fd-4fbe-9c44-1a27d8664825',
    artist_mbids: ['1c70a3fc-fa3c-4be1-8b55-c3192db8a884'],
    artists: [{artist_credit_name: 'Röyksopp', join_phrase: '', artist_mbid: '1c70a3fc-fa3c-4be1-8b55-c3192db8a884'}]
};
const base = {artist_name: 'Röyksopp', track_name: 'Some Resolve', release_name: 'Profound Mysteries II'};

// after Sep 2026: msid top-level, int inserted_at
const newFormat = {inserted_at: 1771414107, listened_at: 1771414109.0, recording_msid: 'fd0cad33-ea33-453b-8155-1292379277db',
    track_metadata: {...base, additional_info: {duration_ms: 402390, submission_client: 'navidrome'}, mbid_mapping: mapping}};
// before: msid in additional_info, float inserted_at
const oldFormat = {inserted_at: 1738390008.396482, listened_at: 1771414109,
    track_metadata: {...base, additional_info: {recording_msid: 'fd0cad33-ea33-453b-8155-1292379277db'}, mbid_mapping: mapping}};
const unmapped = {inserted_at: 1771414107, listened_at: 1771414109.0, track_metadata: {...base, additional_info: {}, mbid_mapping: null}};

describe('Listenbrainz import records', function () {
    it('parses both export formats', function () {
        for (const raw of [newFormat, oldFormat]) {
            const rec = lzListenToRecord(LzExportListenSchema.parse(raw));
            expect(rec.play.data.track?.name).eq('Some Resolve');
            expect(rec.play.data.playDate!.unix()).eq(1771414109);
        }
    });

    it('uses a non-null mbid_mapping', function () {
        const rec = lzListenToRecord(LzExportListenSchema.parse(newFormat));
        expect(rec.play.data.track?.metadata?.[0]).to.deep.include({id: mapping.recording_mbid});
    });

    it('handles a null mbid_mapping', function () {
        const rec = lzListenToRecord(LzExportListenSchema.parse(unmapped));
        expect(rec.play.data.artists?.[0].name).eq('Röyksopp');
    });

    it('key ignores msid, mapping and format, but not time or track', function () {
        const keys = [newFormat, oldFormat, unmapped].map(x => lzListenToRecord(LzExportListenSchema.parse(x)).key);
        expect(new Set(keys).size).eq(1);
        expect(keys[0]).eq(lzKey(' RÖYKSOPP', 'some resolve ', 1771414109));
        expect(lzKey('a', 'b', 1)).not.eq(lzKey('a', 'b', 2));
        expect(lzKey('a', 'b', 1)).not.eq(lzKey('a', 'c', 1));
    });

    it('rejects a line without required fields', function () {
        expect(LzExportListenSchema.safeParse({listened_at: 1, track_metadata: {artist_name: 'a'}}).success).eq(false);
    });
});
