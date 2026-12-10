import { createWriteStream } from 'node:fs';
import yazl from 'yazl';

/** Writes a zip of {name: content} to path */
export const writeZip = (path: string, files: Record<string, string>): Promise<void> => new Promise((resolve, reject) => {
    const zip = new yazl.ZipFile();
    for (const [name, content] of Object.entries(files)) {
        zip.addBuffer(Buffer.from(content), name);
    }
    zip.outputStream.pipe(createWriteStream(path)).on('close', resolve).on('error', reject);
    zip.end();
});
