import { expect } from 'chai';
import { describe, it } from 'mocha';
import * as path from 'path';
import { stat } from 'fs/promises';
import { detectImportFileFormat, UnsupportedFileError } from '../../jobs/lastfm/lastfmFiles.ts';
import { ListenbrainzFileImportProvider } from '../../jobs/listenbrainz/ListenbrainzFileImportProvider.ts';
import { createTmpDir } from '../utils/tmpDir.ts';
import { writeZip } from '../utils/zipFixture.ts';

const listen = (uts: number, n: number, extra: object = {}) => JSON.stringify({
    inserted_at: uts + 5.5, listened_at: uts + 0.25,
    track_metadata: {artist_name: `Artist ${n}`, track_name: `Track ${n}`, additional_info: {}, mbid_mapping: null}, ...extra
});
const user = '{"user_id": 1234, "username": "lucifer-export"}';

const D = (s: string) => Date.parse(s) / 1000;
const files = {
    'user.json': user,
    'feedback.jsonl': '{"nope": true}\n',
    // out of order on purpose: the zip lists 10 before 4
    'listens/2021/10.jsonl': `${listen(D('2021-10-01T00:00:00Z'), 3, {recording_msid: 'abc', inserted_at: 1771414107})}\n\n`,
    'listens/2021/4.jsonl': `${listen(D('2021-04-01T00:00:00Z'), 1)}\n${listen(D('2021-04-02T00:00:00Z'), 2)}\n`,
};

const setup = async (tmpPath: string, content: Record<string, string> = files) => {
    const f = path.join(tmpPath, 'export.zip');
    await writeZip(f, content);
    const file = {path: f, originalName: 'export.zip', format: 'listenbrainz-zip' as const, size: (await stat(f)).size, managed: false};
    return file;
}
const signal = new AbortController().signal;

describe('Listenbrainz file import', function () {
    it('detects, converts and covers the export', async function () {
        await using tmp = await createTmpDir('lzFile');
        const file = await setup(tmp.path);
        expect(await detectImportFileFormat(file.path)).eq('listenbrainz-zip');

        const provider = new ListenbrainzFileImportProvider(file, [0, Date.now()]);
        const batch = await provider.fetch({signal});
        expect(batch.done).eq(true);
        expect(batch.progress).eq(1);
        expect(batch.records.map(x => x.play.data.track?.name)).eql(['Track 1', 'Track 2', 'Track 3']);
        expect(batch.records[0].key).match(/^lz:1617235200:/);
        expect(batch.records[0].play.data.playDate!.valueOf()).eq(1617235200250);
        expect(batch.covered).eql([Date.parse('2021-04-01T00:00:00Z') + 250, Date.parse('2021-10-01T00:00:00Z') + 250]);
    });

    it('clamps to the range', async function () {
        await using tmp = await createTmpDir('lzFileRange');
        const file = await setup(tmp.path);
        const range: [number, number] = [Date.parse('2021-04-02T00:00:00Z'), Date.parse('2021-12-01T00:00:00Z')];
        const batch = await new ListenbrainzFileImportProvider(file, range).fetch({signal});
        expect(batch.records.map(x => x.play.data.track?.name)).eql(['Track 2', 'Track 3']);
        expect(batch.covered).eql([range[0], Date.parse('2021-10-01T00:00:00Z') + 250]);
    });

    it('batches and resumes from the cursor', async function () {
        await using tmp = await createTmpDir('lzFileResume');
        const file = await setup(tmp.path);
        const first = new ListenbrainzFileImportProvider(file, [0, Date.now()], {batchSize: 2});
        const b1 = await first.fetch({signal});
        expect(b1.done).eq(false);
        expect(b1.records).length(2);
        first.close();

        const second = new ListenbrainzFileImportProvider(file, [0, Date.now()], {batchSize: 2});
        const b2 = await second.fetch({signal, cursor: b1.cursor});
        expect(b2.done).eq(true);
        expect(b2.records.map(x => x.play.data.track?.name)).eql(['Track 3']);
        expect(b2.covered).eql([Date.parse('2021-04-01T00:00:00Z') + 250, Date.parse('2021-10-01T00:00:00Z') + 250]);
    });

    it('reports the entry and line of a bad listen', async function () {
        await using tmp = await createTmpDir('lzFileBad');
        const file = await setup(tmp.path, {...files, 'listens/2021/4.jsonl': `${listen(1, 1)}\nnot json\n`});
        const err = await new ListenbrainzFileImportProvider(file, [0, Date.now()]).fetch({signal}).catch(e => e as Error);
        expect(err).instanceOf(Error);
        expect((err as Error).message).contains('listens/2021/4.jsonl line 2');
    });

    it('rejects zips that are not Listenbrainz exports', async function () {
        await using tmp = await createTmpDir('lzFileReject');
        const f = path.join(tmp.path, 'other.zip');
        await writeZip(f, {'readme.txt': 'hi'});
        const err = await detectImportFileFormat(f).catch(e => e);
        expect(err).instanceOf(UnsupportedFileError);

        const empty = await setup(tmp.path, {'user.json': user, 'listens/2021/4.jsonl': '\n'});
        const err2 = await new ListenbrainzFileImportProvider(empty, [0, Date.now()]).fetch({signal}).catch(e => e as Error);
        expect((err2 as Error).message).contains('No listens were found');
    });
});
