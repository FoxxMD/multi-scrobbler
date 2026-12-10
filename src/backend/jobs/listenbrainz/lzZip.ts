import type { Readable } from "node:stream";
import yauzl from "yauzl";

const LISTENS_ENTRY = /^listens\/(\d{4})\/(\d{1,2})\.jsonl$/;

export interface LzZipListens {
    /** `listens/<year>/<month>.jsonl` files, oldest month first */
    entries: {name: string, size: number, entry: yauzl.Entry}[]
    /** the export has `user.json`, which is what makes a zip a Listenbrainz export */
    hasUser: boolean
    /** stream of one file's content. Nothing is written to disk */
    open(entry: yauzl.Entry): Promise<Readable>
    close(): void
}

/** Reads the directory of a Listenbrainz export zip. The caller must close() it */
export const openLzZip = (path: string): Promise<LzZipListens> => new Promise((resolve, reject) => {
    yauzl.open(path, {lazyEntries: true, autoClose: false}, (err, zip) => {
        if (err !== null) {
            return reject(err);
        }
        const found: (LzZipListens['entries'][number] & {key: number})[] = [];
        let hasUser = false;
        zip.on('error', (e) => {
            zip.close();
            reject(e);
        });
        zip.on('entry', (entry: yauzl.Entry) => {
            // other files (feedback, pins) are ignored on purpose
            if (entry.fileName === 'user.json') {
                hasUser = true;
            }
            const m = LISTENS_ENTRY.exec(entry.fileName);
            if (m !== null) {
                found.push({name: entry.fileName, size: entry.uncompressedSize, entry, key: Number(m[1]) * 100 + Number(m[2])});
            }
            zip.readEntry();
        });
        zip.on('end', () => resolve({
            entries: found.sort((a, b) => a.key - b.key),
            hasUser,
            open: (entry) => new Promise((res, rej) => zip.openReadStream(entry, (e, stream) => e !== null ? rej(e) : res(stream))),
            close: () => zip.close()
        }));
        zip.readEntry();
    });
});

/** true if the file is a zip with user.json and at least one listens file */
export const isLzExportZip = async (path: string): Promise<boolean> => {
    let zip: LzZipListens | undefined;
    try {
        zip = await openLzZip(path);
        return zip.hasUser && zip.entries.length > 0;
    } catch {
        return false;
    } finally {
        zip?.close();
    }
}
