import { createHash } from "node:crypto";
import type { JobImportCursorApi } from "../../common/infrastructure/Job.ts";
import type { KoitoApiClient } from "../../common/vendor/koito/KoitoApiClient.ts";
import { listenObjectResponseToPlay } from "../../common/vendor/koito/KoitoApiClient.ts";
import type { ListenObjectResponse } from "../../common/infrastructure/config/client/koito.ts";
import type { ImportBatch, ImportFetchArgs, ImportProvider, ImportRecord } from "../ImportProvider.ts";

export const KOITO_PAGE_LIMIT = 500;

/** A Koito Source or Client */
export interface KoitoImportSource {
    api: Pick<KoitoApiClient, 'getUserListens'>
    isReady(): boolean
    name: string
}

const norm = (val: string | undefined) => (val ?? '').trim().toLocaleLowerCase();

/** Koito listens have no id of their own, so the key is the second played + a hash of the raw artists (order-independent) and title */
export const koitoKey = (artistNames: string[], title: string, uts: number): string => {
    const artists = artistNames.map(norm).sort().join('\u0001');
    const hash = createHash('sha1').update(`${artists}\u0000${norm(title)}`).digest('hex').slice(0, 16);
    return `koito:${uts}:${hash}`;
}

export const koitoRawKey = (listen: ListenObjectResponse, uts: number): string => koitoKey((listen.track.artists ?? []).map(x => x.name), listen.track.title, uts);

export const koitoListenToRecord = (listen: ListenObjectResponse): ImportRecord => {
    const play = listenObjectResponseToPlay(listen);
    return {play, key: koitoRawKey(listen, Math.floor(play.data.playDate!.valueOf() / 1000))};
}

/**
 * Imports from a Koito Source/Client through its listens endpoint, newest -> oldest.
 *
 * Koito's `from`/`to` (unix seconds) are both inclusive, `to` is only applied together with `from`,
 * and results are newest first. So every request is page 1 with `to` moved to the oldest second seen,
 * and it only pages when a single second holds more than a page of listens.
 * */
export class KoitoApiImportProvider implements ImportProvider {
    readonly kind = 'koito-api';
    readonly origin = 'koito';
    readonly gapDriven = true;

    protected source: KoitoImportSource;

    constructor(source: KoitoImportSource) {
        this.source = source;
    }

    async ready() {
        if (!this.source.isReady()) {
            throw new Error(`Koito component ${this.source.name} is not ready`);
        }
    }

    async fetch(args: ImportFetchArgs): Promise<ImportBatch> {
        const gap = args.gap!;
        const cursor = args.cursor as JobImportCursorApi;
        const page = cursor.page ?? 1;

        // gap is inclusive ms, listens are whole seconds
        const from = Math.max(1, Math.ceil(gap[0] / 1000));
        const to = Math.floor(cursor.to / 1000);
        // only claim what was fetched: a resumed cursor can be below the top of the gap if coverage above it was removed meanwhile
        const finished = (gapTotal: number | undefined): ImportBatch => ({records: [], covered: [gap[0], cursor.to], cursor: {...cursor, gapTotal, page: undefined, to: gap[0]}, done: true});
        if (to < from) {
            return finished(cursor.gapTotal);
        }

        const resp = await this.source.api.getUserListens({from, to, page, limit: KOITO_PAGE_LIMIT});
        const gapTotal = cursor.gapTotal ?? resp.total_record_count;
        const records = resp.items.map(koitoListenToRecord);

        if (!resp.has_next_page || resp.items.length === 0) {
            return {...finished(gapTotal), records};
        }
        // the oldest second may continue on the next page, so only seconds above it are complete. Lets exports start before the import ends
        const oldest = Math.floor(records[records.length - 1].play.data.playDate!.valueOf() / 1000);
        const coveredFrom = (oldest + 1) * 1000;
        if (coveredFrom > cursor.to) {
            // the whole page is inside the top second, keep paging it
            return {records, cursor: {...cursor, gapTotal, page: page + 1}, done: false};
        }
        // restart at page 1 below the covered part, so the cursor stays inside the (now smaller) gap on resume. The oldest second is fetched again, mirror dedupe drops the repeats
        return {records, covered: [coveredFrom, cursor.to], cursor: {gapTo: cursor.gapTo, gapTotal, to: oldest * 1000 + 999}, done: false};
    }
}
