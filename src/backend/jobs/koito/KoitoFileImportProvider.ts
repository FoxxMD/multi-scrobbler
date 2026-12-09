import { createReadStream } from "node:fs";
import { access, constants } from "node:fs/promises";
import { pipeline } from "node:stream";
import dayjs from "dayjs";
import parser from "stream-json/parser.js";
import pick from "stream-json/filters/pick.js";
import streamArray from "stream-json/streamers/stream-array.js";
import type { JobImportCursorFile, JobImportFile } from "../../common/infrastructure/Job.ts";
import { baseFormatPlayObj } from "../../utils/PlayTransformUtils.ts";
import { mbMeta, nameToCredit, namesToCredits } from "../../../core/MusicMetadata.ts";
import type { PlayObject } from "../../../core/PlaySchema.ts";
import type { TimeRange } from "../../utils/RangeUtils.ts";
import type { ImportBatch, ImportFetchArgs, ImportProvider, ImportRecord } from "../ImportProvider.ts";
import { koitoKey } from "./KoitoApiImportProvider.ts";
import { KoitoExportListenSchema, type KoitoExportAlias, type KoitoExportListen } from "./KoitoExportSchema.ts";

export const KOITO_FILE_BATCH_SIZE = 500;

const primaryName = (aliases: KoitoExportAlias[]) => (aliases.find(x => x.is_primary) ?? aliases[0]).alias;

export const koitoExportListenToRecord = (listen: KoitoExportListen): ImportRecord => {
    const title = primaryName(listen.track.aliases);
    const artistNames = listen.artists.map(x => primaryName(x.aliases));
    const date = dayjs(listen.listened_at);
    const play = baseFormatPlayObj(listen, {
        data: {
            track: nameToCredit(title, mbMeta(listen.track.mbid, 'recording')),
            artists: namesToCredits(listen.artists.map((x, i) => ({name: artistNames[i], metadata: x.mbid ? [mbMeta(x.mbid, 'artist')!] : undefined}))),
            album: listen.album ? nameToCredit(primaryName(listen.album.aliases), mbMeta(listen.album.mbid, 'release')) : undefined,
            // Koito stores 0 when unknown
            duration: listen.track.duration || undefined,
            playDate: date
        },
        meta: {source: 'Koito', newFromSource: false}
    }) as PlayObject;
    return {play, key: koitoKey(artistNames, title, date.unix())};
}

/** Streams the `listens` of a Koito JSON export. Same coverage rules as the Last.fm file provider: assumes the export is complete between its oldest and newest listen */
export class KoitoFileImportProvider implements ImportProvider {
    readonly kind = 'koito-file';
    readonly origin = 'koito';
    readonly gapDriven = false;

    protected file: JobImportFile;
    protected range: TimeRange;
    protected batchSize: number;
    protected source?: ReturnType<typeof createReadStream>;
    protected iterator?: AsyncIterator<{value: unknown}>;
    protected processed = 0;
    protected min?: number;
    protected max?: number;

    constructor(file: JobImportFile, range: TimeRange, opts: {batchSize?: number} = {}) {
        this.file = file;
        this.range = range;
        this.batchSize = opts.batchSize ?? KOITO_FILE_BATCH_SIZE;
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
        if (this.source === undefined) {
            this.source = createReadStream(this.file.path);
            const piped = pipeline(this.source, parser.asStream(), pick.asStream({filter: 'listens'}), streamArray.asStream(), () => undefined);
            this.iterator = (piped as AsyncIterable<{value: unknown}>)[Symbol.asyncIterator]();
            this.processed = 0;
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
                this.processed++;
                const parsed = KoitoExportListenSchema.safeParse(next.value.value);
                if (!parsed.success) {
                    throw new Error(`Listen #${this.processed} in ${this.file.originalName} is not a valid Koito export listen: ${parsed.error.message}`);
                }
                const record = koitoExportListenToRecord(parsed.data);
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
        const progress = this.file.size > 0 ? Math.min(1, (this.source?.bytesRead ?? this.file.size) / this.file.size) : undefined;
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
        this.source?.destroy();
        this.source = undefined;
        this.iterator = undefined;
    }
}
