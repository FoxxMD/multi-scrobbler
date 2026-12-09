import type { JobImportCursorApi } from "../../common/infrastructure/Job.ts";
import type { ListenbrainzApiClient } from "../../common/vendor/ListenbrainzApiClient.ts";
import { MAX_ITEMS_PER_GET_LZ } from "../../common/infrastructure/config/client/listenbrainz.ts";
import type { ImportBatch, ImportFetchArgs, ImportProvider } from "../ImportProvider.ts";
import { lzListenToRecord } from "./listenbrainzRecords.ts";

/** A Listenbrainz Source or Client */
export interface ListenbrainzImportSource {
    api: Pick<ListenbrainzApiClient, 'getUserListens'>
    isReady(): boolean
    name: string
}

/**
 * Imports from a Listenbrainz Source/Client through its listens endpoint, newest -> oldest.
 *
 * `min_ts`/`max_ts` (unix seconds) are both exclusive and there is no page number or total.
 * So every request moves `max_ts` down to the oldest second seen, and a page smaller than `count` ends the gap.
 * */
export class ListenbrainzApiImportProvider implements ImportProvider {
    readonly kind = 'listenbrainz-api';
    readonly origin = 'listenbrainz';
    readonly gapDriven = true;

    protected source: ListenbrainzImportSource;

    constructor(source: ListenbrainzImportSource) {
        this.source = source;
    }

    async ready() {
        if (!this.source.isReady()) {
            throw new Error(`Listenbrainz component ${this.source.name} is not ready`);
        }
    }

    async fetch(args: ImportFetchArgs): Promise<ImportBatch> {
        const gap = args.gap!;
        const cursor = args.cursor as JobImportCursorApi;

        // gap is inclusive ms, listens are whole seconds, the endpoint bounds are exclusive
        const from = Math.max(0, Math.ceil(gap[0] / 1000));
        const to = Math.floor(cursor.to / 1000);
        // only claim what was fetched: a resumed cursor can be below the top of the gap if coverage above it was removed meanwhile
        const finished = {covered: [gap[0], cursor.to] as [number, number], cursor: {...cursor, to: gap[0]}, done: true};
        if (to < from) {
            return {records: [], ...finished};
        }

        const count = MAX_ITEMS_PER_GET_LZ;
        const resp = await this.source.api.getUserListens({min_ts: from - 1, max_ts: to + 1, count});
        const records = resp.listens.map(lzListenToRecord);

        if (resp.listens.length < count) {
            return {records, ...finished};
        }
        // the oldest second may continue past this page, so only seconds above it are complete. Lets exports start before the import ends
        const oldest = Math.floor(resp.listens[resp.listens.length - 1].listened_at);
        const coveredFrom = (oldest + 1) * 1000;
        if (coveredFrom > cursor.to) {
            // shortcut: more than `count` listens in one second can't be paged by time, the rest of that second is skipped. Upgrade if real data ever has it
            return {records, cursor: {...cursor, to: oldest * 1000 - 1}, done: false};
        }
        // the oldest second is fetched again by the next request, mirror dedupe drops the repeats
        return {records, covered: [coveredFrom, cursor.to], cursor: {gapTo: cursor.gapTo, to: oldest * 1000 + 999}, done: false};
    }
}
