import { access, constants } from "node:fs/promises";
import { createInterface } from "node:readline";
import type { JobImportCursorFile, JobImportFile } from "../../common/infrastructure/Job.ts";
import type { TimeRange } from "../../utils/RangeUtils.ts";
import type { ImportBatch, ImportFetchArgs, ImportProvider, ImportRecord } from "../ImportProvider.ts";
import { LzExportListenSchema, lzListenToRecord } from "./listenbrainzRecords.ts";
import { openLzZip, type LzZipListens } from "./lzZip.ts";

export const LZ_FILE_BATCH_SIZE = 500;

interface ListenLine {
    line: string
    name: string
    lineNo: number
}

async function* readLines(zip: LzZipListens): AsyncGenerator<ListenLine> {
    for (const e of zip.entries) {
        const input = await zip.open(e.entry);
        const rl = createInterface({input, crlfDelay: Infinity});
        let lineNo = 0;
        try {
            for await (const line of rl) {
                lineNo++;
                if (line.trim() !== '') {
                    yield {line, name: e.name, lineNo};
                }
            }
        } finally {
            // readline does not destroy its input, and yauzl only frees the file once every entry stream has ended
            input.destroy();
        }
    }
}

/**
 * Streams the `listens/<year>/<month>.jsonl` files of a Listenbrainz export zip, oldest month first, without extracting it.
 * Same coverage rules as the Koito file provider: assumes the export is complete between its oldest and newest listen
 * */
export class ListenbrainzFileImportProvider implements ImportProvider {
    readonly kind = 'listenbrainz-file';
    readonly origin = 'listenbrainz';
    readonly gapDriven = false;

    protected file: JobImportFile;
    protected range: TimeRange;
    protected batchSize: number;
    protected zip?: LzZipListens;
    protected iterator?: AsyncGenerator<ListenLine>;
    protected processed = 0;
    protected bytes = 0;
    protected totalBytes = 0;
    protected min?: number;
    protected max?: number;

    constructor(file: JobImportFile, range: TimeRange, opts: {batchSize?: number} = {}) {
        this.file = file;
        this.range = range;
        this.batchSize = opts.batchSize ?? LZ_FILE_BATCH_SIZE;
    }

    async ready() {
        try {
            await access(this.file.path, constants.R_OK);
        } catch (e) {
            throw new Error(`Import file ${this.file.originalName} is missing or not readable at ${this.file.path}`, {cause: e});
        }
    }

    async fetch(args: ImportFetchArgs): Promise<ImportBatch> {
        const cursor = (args.cursor ?? {records: 0}) as JobImportCursorFile;
        if (this.zip === undefined) {
            this.zip = await openLzZip(this.file.path);
            this.iterator = readLines(this.zip);
            this.processed = 0;
            this.bytes = 0;
            this.totalBytes = this.zip.entries.reduce((sum, e) => sum + e.size, 0);
            this.min = undefined;
            this.max = undefined;
        }
        const records: ImportRecord[] = [];
        let done = false;
        try {
            // records skipped on resume are still parsed so file min/max (coverage) stays correct
            while (records.length < this.batchSize) {
                args.signal.throwIfAborted();
                const next = await this.iterator!.next();
                if (next.done) {
                    done = true;
                    break;
                }
                const {line, name, lineNo} = next.value;
                this.processed++;
                this.bytes += Buffer.byteLength(line) + 1;
                let parsed;
                try {
                    parsed = LzExportListenSchema.safeParse(JSON.parse(line));
                } catch (e) {
                    throw new Error(`${name} line ${lineNo} in ${this.file.originalName} is not valid JSON`, {cause: e});
                }
                if (!parsed.success) {
                    throw new Error(`${name} line ${lineNo} in ${this.file.originalName} is not a valid Listenbrainz export listen: ${parsed.error.message}`);
                }
                const record = lzListenToRecord(parsed.data);
                const ts = record.play.data.playDate!.valueOf();
                this.min = this.min === undefined ? ts : Math.min(this.min, ts);
                this.max = this.max === undefined ? ts : Math.max(this.max, ts);
                if (this.processed <= cursor.records || ts < this.range[0] || ts > this.range[1]) {
                    continue;
                }
                records.push(record);
            }
        } catch (e) {
            // a dead iterator would report done on retry and claim coverage for unread records. Retry reopens the file and skips to the cursor
            this.close();
            throw e;
        }
        if (done && this.min === undefined) {
            this.close();
            throw new Error(`No listens were found in ${this.file.originalName}`);
        }
        const progress = done ? 1 : this.totalBytes > 0 ? Math.min(1, this.bytes / this.totalBytes) : undefined;
        const batch: ImportBatch = {records, cursor: {records: Math.max(this.processed, cursor.records)}, done, progress};
        if (done) {
            this.close();
            const from = Math.max(this.min!, this.range[0]);
            const to = Math.min(this.max!, this.range[1]);
            if (from <= to) {
                batch.covered = [from, to];
            }
        }
        return batch;
    }

    close() {
        void this.iterator?.return(undefined);
        this.zip?.close();
        this.iterator = undefined;
        this.zip = undefined;
    }
}
