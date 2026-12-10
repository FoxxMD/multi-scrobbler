import { expect } from 'chai';
import { describe, it } from 'mocha';
import * as path from 'path';
import { writeFile } from 'fs/promises';
import { detectImportFileFormat } from '../../jobs/lastfm/lastfmFiles.ts';
import { KoitoFileImportProvider } from '../../jobs/koito/KoitoFileImportProvider.ts';
import { createTmpDir } from '../utils/tmpDir.ts';

const alias = (id: number, name: string) => ({id, alias: name, source: 'Canonical', is_primary: true});
const file = {version: '1', exported_at: '2026-12-08T21:49:32Z', user: 'admin', listens: [
    {listened_at: '2007-01-23T22:21:00Z', client: 'maloja', track: {mbid: null, duration: 0, aliases: [alias(1, 'Trial Of Tears')]},
        album: {image_url: 'x', mbid: null, aliases: [alias(2, 'Falling Into Infinity')], various_artists: false},
        artists: [{image_url: '', mbid: null, is_primary: false, aliases: [alias(3, 'Dream Theater')]}]},
    {listened_at: '2026-12-07T00:23:39Z', client: 'multi-scrobbler', track: {mbid: 'c3a0e117-ac2c-40f2-812a-af4b6f8f6cde', duration: 172, aliases: [alias(4, 'Devil House')]},
        album: {image_url: 'x', mbid: 'e3ede30e-4474-4e7b-8495-6b12455ba80d', aliases: [alias(5, "Let's Knife Re-Cut")], various_artists: false},
        artists: [{image_url: '', mbid: '5089b746-7612-4a13-9153-33ff2560e161', is_primary: false, aliases: [alias(6, 'Shonen Knife'), {id: 6, alias: '少年ナイフ', source: 'MusicBrainz', is_primary: false}]}]}
]};

describe('Koito file import', function () {
    it('detects, converts and covers the file', async function () {
        await using tmp = await createTmpDir('koitoFile');
        const f = path.join(tmp.path, 'koito.json');
        const raw = JSON.stringify(file);
        await writeFile(f, raw);
        expect(await detectImportFileFormat(f)).eq('koito-json');

        const provider = new KoitoFileImportProvider({path: f, originalName: 'koito.json', format: 'koito-json', size: raw.length, managed: false}, [0, Date.now()]);
        const batch = await provider.fetch({signal: new AbortController().signal});
        expect(batch.done).eq(true);
        expect(batch.records).length(2);
        const [first, second] = batch.records.map(x => x.play);
        expect(first.data.track?.name).eq('Trial Of Tears');
        expect(first.data.duration).undefined;
        expect(second.data.artists?.[0].name).eq('Shonen Knife');
        expect(second.data.album?.name).eq("Let's Knife Re-Cut");
        expect(second.data.duration).eq(172);
        expect(batch.covered).eql([Date.parse('2007-01-23T22:21:00Z'), Date.parse('2026-12-07T00:23:39Z')]);
        expect(batch.records[0].key).match(/^koito:/);
    });

    it('accepts timestamps with a timezone offset', async function () {
        await using tmp = await createTmpDir('koitoFileOffset');
        const f = path.join(tmp.path, 'koito.json');
        const raw = JSON.stringify({...file, listens: [{...file.listens[1], listened_at: '2026-12-06T19:23:39-05:00'}]});
        await writeFile(f, raw);
        const provider = new KoitoFileImportProvider({path: f, originalName: 'koito.json', format: 'koito-json', size: raw.length, managed: false}, [0, Date.now()]);
        const batch = await provider.fetch({signal: new AbortController().signal});
        expect(batch.records).length(1);
        expect(batch.covered![0]).eq(Date.parse('2026-12-07T00:23:39Z'));
    });

    it('does not detect a non-export JSON containing listens', async function () {
        await using tmp = await createTmpDir('koitoFileDetect');
        const f = path.join(tmp.path, 'other.json');
        await writeFile(f, JSON.stringify({payload: {listens: []}}));
        let err: Error | undefined;
        try { await detectImportFileFormat(f); } catch (e) { err = e as Error; }
        expect(err).exist;
    });
});
