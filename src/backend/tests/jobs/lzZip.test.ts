import { expect } from 'chai';
import { describe, it } from 'mocha';
import * as path from 'path';
import { writeFile } from 'fs/promises';
import { isLzExportZip, openLzZip } from '../../jobs/listenbrainz/lzZip.ts';
import { createTmpDir } from '../utils/tmpDir.ts';
import { writeZip } from '../utils/zipFixture.ts';

const user = '{"user_id": 1234, "username": "lucifer-export"}';

describe('Listenbrainz export zip', function () {
    it('lists listens files oldest first and ignores everything else', async function () {
        await using tmp = await createTmpDir('lzZip');
        const f = path.join(tmp.path, 'export.zip');
        await writeZip(f, {'user.json': user, 'listens/2021/10.jsonl': 'c\n', 'listens/2021/4.jsonl': 'a\n', 'listens/2020/12.jsonl': 'b\n', 'feedback.jsonl': 'x\n', 'listens/2021/notes.txt': 'x'});
        const zip = await openLzZip(f);
        try {
            expect(zip.hasUser).is.true;
            expect(zip.entries.map(x => x.name)).to.deep.eq(['listens/2020/12.jsonl', 'listens/2021/4.jsonl', 'listens/2021/10.jsonl']);
            const chunks: Buffer[] = [];
            for await (const c of await zip.open(zip.entries[1].entry)) {
                chunks.push(c as Buffer);
            }
            expect(Buffer.concat(chunks).toString()).eq('a\n');
        } finally {
            zip.close();
        }
    });

    it('only detects zips with user.json and listens', async function () {
        await using tmp = await createTmpDir('lzZipDetect');
        const ok = path.join(tmp.path, 'ok.zip');
        const noUser = path.join(tmp.path, 'noUser.zip');
        const noListens = path.join(tmp.path, 'noListens.zip');
        const notZip = path.join(tmp.path, 'x.zip');
        await writeZip(ok, {'user.json': user, 'listens/2021/4.jsonl': 'a\n'});
        await writeZip(noUser, {'listens/2021/4.jsonl': 'a\n'});
        await writeZip(noListens, {'user.json': user});
        await writeFile(notZip, 'not a zip');
        expect(await isLzExportZip(ok)).is.true;
        expect(await isLzExportZip(noUser)).is.false;
        expect(await isLzExportZip(noListens)).is.false;
        expect(await isLzExportZip(notZip)).is.false;
    });
});
