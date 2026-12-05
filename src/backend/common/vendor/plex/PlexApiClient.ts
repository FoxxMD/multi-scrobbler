import type { HTTPClient } from "@lukehagar/plexjs";
import type { GetSessionsMetadata } from "@lukehagar/plexjs/sdk/models/operations/getsessions.js";
import type { Keyv } from 'cacheable';
import type { URLData } from "../../../../core/Atomic.ts";
import { initMemoryCache } from "../../Cache.ts";
import { UpstreamError } from "../../errors/UpstreamError.ts";
import type { AbstractApiOptions } from "../../infrastructure/Atomic.ts";
import AbstractApiClient from "../AbstractApiClient.ts";

/** Stands in for the user of plays made without signing in, which Plex reports with no user */
export const LOCAL_USER = 'PLEX_LOCAL_USER';

/** Plex's local account ID for the server owner */
export const OWNER_ACCOUNT_ID = 1;

const MBID_PREFIX = "mbid://";

const HISTORY_PAGE_SIZE = 200;
/** Plex's type number for tracks in library searches */
const PLEX_TRACK_TYPE = 10;
/** Devices on the token's Plex account, with the app (product) each one runs */
const PLEX_TV_DEVICES_URL = 'https://plex.tv/api/v2/devices';

/**
 * An entry from /status/sessions/history/all.
 * The SDK's GetSessionHistoryMetadata has no parentTitle, which is needed to tell copies of a track apart.
 * */
export interface PlexHistoryEntry {
    historyKey: string
    ratingKey?: string
    librarySectionID?: string
    title?: string
    parentTitle?: string
    grandparentTitle?: string
    type?: string
    thumb?: string
    parentThumb?: string
    grandparentThumb?: string
    /** unix seconds */
    viewedAt: number
    accountID?: number
    deviceID?: number
}

type PlexResponse<K extends string, T> = {MediaContainer?: Partial<Record<K, T[]>>};

export type PlexItem = GetSessionsMetadata & {Guid?: {id?: string}[]};

export interface PlexDevice {
    name?: string
    clientIdentifier?: string
    /** the app, from plex.tv. Only looked up when device filters are set. */
    product?: string
}

/** Result of /library/metadata/{ratingKey}. `metadata` is undefined when Plex responded without the item. */
export interface PlexItemMetadata {
    /** uses the same field names as session objects */
    metadata?: GetSessionsMetadata
    mbid?: string
    status: number
}

export class PlexRequestError extends UpstreamError {
    path: string;
    status: number;
    constructor(path: string, status: number) {
        super(`Plex returned HTTP ${status} for ${path}`);
        this.path = path;
        this.status = status;
    }
}

/** Plex refused a token's history request: the token isn't the server owner's */
export class PlexHistoryForbiddenError extends Error {}

export const historyEntryId = (entry: PlexHistoryEntry): number => parseInt(entry.historyKey.split('/').pop() ?? '0');

/** The MBID in an item's Guid list, or in its guid when it has none */
export const itemMusicBrainzId = (item: PlexItem): string | undefined => {
    for (const guid of item.Guid ?? []) {
        if (typeof guid.id === "string" && guid.id.startsWith(MBID_PREFIX)) {
            return guid.id.replace(MBID_PREFIX, "");
        }
    }
    if (typeof item.guid === "string" && item.guid.startsWith(MBID_PREFIX)) {
        return item.guid.replace(MBID_PREFIX, "");
    }
    return undefined;
}

export interface PlexApiClientConfig {
    url: URLData
    token: string
    /** the source's client, which applies ignoreInvalidCert */
    httpClient: HTTPClient
}

/** Plex server and plex.tv requests that plexjs can't make, such as history by viewedAt and items with their Guids */
export class PlexApiClient extends AbstractApiClient {

    declare config: PlexApiClientConfig;

    private metadataCache: Keyv<PlexItemMetadata>;

    constructor(name: string, config: PlexApiClientConfig, options: AbstractApiOptions) {
        super('Plex', name, config, options);
        this.metadataCache = initMemoryCache<PlexItemMetadata>({lruSize: 1000, ttl: '1m'}) as Keyv<PlexItemMetadata>;
    }

    /**
     * Get an item and its MBID. Error responses from Plex are cached too,
     * but a failed request (network error, timeout) throws and isn't cached.
     * */
    getItemMetadata = async (ratingKey: string): Promise<PlexItemMetadata> => {
        const cached = await this.metadataCache.get(ratingKey);
        if (cached !== undefined) {
            return cached;
        }

        let item: PlexItemMetadata;
        try {
            // The current version of plexjs (0.39.0) does not return the GUID
            // fields, so we make the call manually.
            const result = await this.get<PlexResponse<'Metadata', PlexItem>>(`/library/metadata/${ratingKey}`);
            const metadataList = result?.MediaContainer?.Metadata ?? [];
            for (const metadata of metadataList) {
                this.logger.trace(`Guid: '${metadata.Guid?.map(g => g.id)?.join(", ")}', guid: '${metadata.guid}'`)
            }
            // There shouldn't be multiple metadata objects, but we return the first MBID to be safe.
            const mbid = metadataList.map(x => itemMusicBrainzId(x)).find(x => x !== undefined);
            this.logger.trace(`Extracted MBID: '${mbid}'`);
            item = {metadata: metadataList[0], mbid, status: 200};
        } catch (e) {
            if (!(e instanceof PlexRequestError)) {
                throw e;
            }
            item = {status: e.status};
        }
        await this.metadataCache.set(ratingKey, item);
        return item;
    }

    /**
     * Search a library for tracks by title, which Plex matches as a case-insensitive substring.
     * Found items are cached for getItemMetadata.
     * */
    searchLibraryTracks = async (librarySectionID: string, title: string): Promise<PlexItem[]> => {
        const result = await this.get<PlexResponse<'Metadata', PlexItem>>(`/library/sections/${librarySectionID}/all`, {
            type: PLEX_TRACK_TYPE,
            title,
            includeGuids: 1,
        });
        const items = result?.MediaContainer?.Metadata ?? [];
        for(const item of items) {
            if(item.ratingKey !== undefined) {
                await this.metadataCache.set(item.ratingKey, {metadata: item, mbid: itemMusicBrainzId(item), status: 200});
            }
        }
        return items;
    }

    /** History entries played since `since` (unix seconds), newest first */
    getHistoryEntries = async (since: number): Promise<PlexHistoryEntry[]> => {
        const entries: PlexHistoryEntry[] = [];
        while(true) {
            const result = await this.get<PlexResponse<'Metadata', PlexHistoryEntry> & {MediaContainer?: {totalSize?: number}}>('/status/sessions/history/all', {
                sort: 'viewedAt:desc',
                // the server reads this as viewedAt>=since
                'viewedAt>': since,
                'X-Plex-Container-Start': entries.length,
                'X-Plex-Container-Size': HISTORY_PAGE_SIZE,
            });
            const page: PlexHistoryEntry[] = result?.MediaContainer?.Metadata ?? [];
            entries.push(...page);
            const total: number | undefined = result?.MediaContainer?.totalSize;
            if(page.length < HISTORY_PAGE_SIZE || (total !== undefined && entries.length >= total)) {
                return entries;
            }
        }
    }

    getAccounts = async (): Promise<Map<number, string | undefined>> => {
        const result = await this.get<PlexResponse<'Account', {id: number, name?: string}>>('/accounts');
        return new Map((result?.MediaContainer?.Account ?? []).map(x => [x.id, x.name]));
    }

    getDevices = async (): Promise<Map<number, PlexDevice>> => {
        const result = await this.get<PlexResponse<'Device', PlexDevice & {id: number}>>('/devices');
        return new Map((result?.MediaContainer?.Device ?? []).map(x => [x.id, {name: x.name, clientIdentifier: x.clientIdentifier}]));
    }

    /** The app (product) of each device on the token's Plex account, by client identifier */
    getDeviceApps = async (): Promise<Map<string, string>> => {
        try {
            // global fetch instead of httpClient, so ignoreInvalidCert never applies when the token is sent to plex.tv
            const response = await fetch(PLEX_TV_DEVICES_URL, {
                headers: {
                    "X-Plex-Token": this.config.token,
                    "X-Plex-Product": "multi-scrobbler",
                    "Accept": "application/json",
                },
                signal: AbortSignal.timeout(5000)
            });
            if(!response.ok) {
                throw new PlexRequestError(PLEX_TV_DEVICES_URL, response.status);
            }
            // the response also has each device's access token, so only these fields are kept
            const devices = await response.json() as {clientIdentifier?: string, product?: string}[];
            const apps = new Map<string, string>();
            for(const {clientIdentifier, product} of devices) {
                if(clientIdentifier !== undefined && product !== undefined) {
                    apps.set(clientIdentifier, product);
                }
            }
            return apps;
        } catch (e) {
            throw new UpstreamError("Couldn't get device apps from plex.tv, which device filters require", {cause: e});
        }
    }

    protected get = async <T>(path: string, params: Record<string, string | number> = {}): Promise<T> => {
        const url = new URL(path, this.config.url.url);
        for (const [k, v] of Object.entries(params)) {
            url.searchParams.set(k, v.toString());
        }
        const response = await this.config.httpClient.request(
            new Request(url, {
                method: "GET",
                headers: {
                    "X-Plex-Token": this.config.token,
                    "Accept": "application/json",
                },
                signal: AbortSignal.timeout(5000)
            })
        );
        // check before parsing because Plex responds to some errors with HTML, even when JSON is requested
        if (!response.ok) {
            throw new PlexRequestError(path, response.status);
        }
        return await response.json() as T;
    }
}
