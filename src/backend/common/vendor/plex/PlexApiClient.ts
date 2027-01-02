import type { Keyv } from 'cacheable';
import { Readable } from 'node:stream';
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { Agent } from 'undici';
import type { URLData } from "../../../../core/Atomic.ts";
import { joinedUrl } from "../../../utils/NetworkUtils.ts";
import { initMemoryCache } from "../../Cache.ts";
import { UpstreamError } from "../../errors/UpstreamError.ts";
import type { AbstractApiOptions } from "../../infrastructure/Atomic.ts";
import AbstractApiClient from "../AbstractApiClient.ts";

const PLEX_TV_URL = 'https://plex.tv/api/v2';

const MBID_PREFIX = "mbid://";

const DEFAULT_TIMEOUT_MS = 5000;
/** For images, and for requests that authentication and polling can't continue without */
const LONG_TIMEOUT_MS = 30000;

const HISTORY_PAGE_SIZE = 200;
/** Plex's type number for tracks in library searches */
const PLEX_TRACK_TYPE = 10;

/** The fields used from a track, album, or other library item */
export interface PlexItem {
    ratingKey?: string
    parentRatingKey?: string
    grandparentRatingKey?: string
    /**
     * Plex's own ID for a matched item (plex://), or a local ID for an unmatched one (local://).
     * Some matched items have their MBID here instead (mbid://), and no `Guid`.
     * */
    guid?: string
    /** IDs in other databases, such as the MBID. Plex leaves these out of sessions, history, and lists (unless `includeGuids` is sent). */
    Guid?: {id?: string}[]
    type?: string
    title?: string
    /** the track artist, when it differs from the album artist */
    originalTitle?: string
    /** album */
    parentTitle?: string
    /** album artist */
    grandparentTitle?: string
    thumb?: string
    parentThumb?: string
    grandparentThumb?: string
    librarySectionTitle?: string
    /** ms */
    duration?: number
}

/** An item that is playing, from /status/sessions */
export interface PlexSession extends PlexItem {
    sessionKey?: string
    /** ms */
    viewOffset?: number
    User?: {title?: string}
    Player?: {machineIdentifier?: string, product?: string, title?: string, state?: string}
}

export interface PlexLibrary {
    title: string
    type: string
    uuid: string
    /** section ID */
    key?: string
}

export interface PlexUser {
    username?: string
    title?: string
    friendlyName?: string
    email?: string
}

/** The server owner's `accountID` on every Plex server */
export const OWNER_ACCOUNT_ID = 1;

/** An entry from /status/sessions/history/all */
export interface PlexHistoryEntry extends Pick<PlexItem, 'ratingKey' | 'type' | 'title' | 'parentTitle' | 'grandparentTitle' | 'parentThumb' | 'grandparentThumb'> {
    historyKey: string
    librarySectionID?: string
    /** unix seconds */
    viewedAt: number
    accountID?: number
    deviceID?: number
}

export interface PlexDevice {
    name?: string
    clientIdentifier?: string
}

type PlexResponse<K extends string, T> = {MediaContainer?: Partial<Record<K, T[]>>};

export class PlexRequestError extends UpstreamError {
    path: string;
    status: number;
    constructor(path: string, status: number) {
        super(`Plex returned HTTP ${status} for ${path}`);
        this.path = path;
        this.status = status;
    }
}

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
    ignoreInvalidCert?: boolean
}

interface CachedItem {
    item?: PlexItem
    /** the HTTP status, when Plex returned an error */
    errorStatus?: number
}

interface PlexRequestOptions {
    params?: Record<string, string | number>
    accept?: string
    /** ms */
    timeout?: number
}

export class PlexApiClient extends AbstractApiClient {

    declare config: PlexApiClientConfig;

    /** Set only when the server's certificate should not be checked */
    private serverDispatcher?: Agent;
    private itemCache: Keyv<CachedItem>;

    constructor(name: string, config: PlexApiClientConfig, options: AbstractApiOptions) {
        super('Plex', name, config, options);
        this.itemCache = initMemoryCache<CachedItem>({lruSize: 1000, ttl: '1m'}) as Keyv<CachedItem>;
        if(config.ignoreInvalidCert) {
            this.logger.debug('Using http client that ignores self-signed certs');
            // https://github.com/nodejs/undici/issues/1489#issuecomment-1543856261
            this.serverDispatcher = new Agent({connect: {rejectUnauthorized: false}});
        }
    }

    getServerInfo = async (): Promise<{friendlyName?: string, version?: string}> => {
        const result = await this.get<{MediaContainer?: {friendlyName?: string, version?: string}}>('/', {timeout: LONG_TIMEOUT_MS});
        return result.MediaContainer ?? {};
    }

    /** The plex.tv account the token belongs to */
    getUser = async (): Promise<PlexUser> => await this.get<PlexUser>(`${PLEX_TV_URL}/user`, {timeout: LONG_TIMEOUT_MS});

    getLibraries = async (): Promise<PlexLibrary[]> => {
        const result = await this.get<PlexResponse<'Directory', Partial<PlexLibrary>>>('/library/sections', {timeout: LONG_TIMEOUT_MS});
        const libraries = result.MediaContainer?.Directory;
        if(libraries === undefined) {
            throw new Error('Plex libraries response did not include a list of libraries');
        }
        if(!libraries.every((x): x is PlexLibrary => x.title !== undefined && x.type !== undefined && x.uuid !== undefined)) {
            throw new Error('Plex libraries response included a library without a title, type, or uuid');
        }
        return libraries;
    }

    getSessions = async (): Promise<PlexSession[]> => {
        const result = await this.get<PlexResponse<'Metadata', PlexSession>>('/status/sessions', {timeout: LONG_TIMEOUT_MS});
        return result.MediaContainer?.Metadata ?? [];
    }

    /** An item's image and its content type */
    getThumb = async (ratingKey: string): Promise<[Readable, string]> => {
        // comes from the art URL, so it could otherwise change which path is requested
        if(!/^\d+$/.test(ratingKey)) {
            throw new Error(`Plex ratingKey must be a number, got '${ratingKey}'`);
        }
        const path = `/library/metadata/${ratingKey}/thumb`;
        return await this.request(path, async (response) => {
            const contentType = response.headers.get('content-type');
            if(response.body === null || !contentType?.startsWith('image/')) {
                throw new UpstreamError(`Plex returned '${contentType}' instead of an image for ${path}`);
            }
            return [Readable.fromWeb(response.body as WebReadableStream<Uint8Array>), contentType];
        }, {params: {width: 250, height: 250, minSize: 1, upscale: 0}, accept: 'image/jpeg', timeout: LONG_TIMEOUT_MS});
    }

    /** An item, or undefined when the response has none. HTTP errors are cached too, so live polling doesn't repeat a failing request. */
    getItemMetadata = async (ratingKey: string): Promise<PlexItem | undefined> => {
        const path = `/library/metadata/${ratingKey}`;
        let cached = await this.itemCache.get(ratingKey);
        if (cached === undefined) {
            try {
                const result = await this.get<PlexResponse<'Metadata', PlexItem>>(path);
                const item = result.MediaContainer?.Metadata?.[0];
                if(item !== undefined) {
                    this.logger.trace(`Guid: '${item.Guid?.map(g => g.id)?.join(", ")}', guid: '${item.guid}'`)
                    this.logger.trace(`Extracted MBID: '${itemMusicBrainzId(item)}'`);
                }
                cached = {item};
            } catch (e) {
                if (!(e instanceof PlexRequestError)) {
                    throw e;
                }
                cached = {errorStatus: e.status};
            }
            await this.itemCache.set(ratingKey, cached);
        }
        if(cached.errorStatus !== undefined) {
            throw new PlexRequestError(path, cached.errorStatus);
        }
        return cached.item;
    }

    /** Tracks in a library whose title contains `title`, ignoring case */
    searchLibraryTracks = async (librarySectionID: string, title: string): Promise<PlexItem[]> => {
        const result = await this.get<PlexResponse<'Metadata', PlexItem>>(`/library/sections/${librarySectionID}/all`, {params: {type: PLEX_TRACK_TYPE, title}});
        return result.MediaContainer?.Metadata ?? [];
    }

    /** History entries played since `since` (unix seconds), newest first */
    getHistoryEntries = async (since: number): Promise<PlexHistoryEntry[]> => {
        const entries: PlexHistoryEntry[] = [];
        while(true) {
            const result = await this.get<PlexResponse<'Metadata', PlexHistoryEntry>>('/status/sessions/history/all', {
                params: {
                    sort: 'viewedAt:desc',
                    // the server treats this as viewedAt>=since
                    'viewedAt>': since,
                    'X-Plex-Container-Start': entries.length,
                    'X-Plex-Container-Size': HISTORY_PAGE_SIZE,
                }
            });
            const page = result.MediaContainer?.Metadata ?? [];
            entries.push(...page);
            // only a full page can have more entries after it
            if(page.length !== HISTORY_PAGE_SIZE) {
                return entries;
            }
        }
    }

    /** Names of the server's accounts by ID */
    getAccounts = async (): Promise<Map<number, string | undefined>> => {
        const result = await this.get<PlexResponse<'Account', {id: number, name?: string}>>('/accounts');
        return new Map((result.MediaContainer?.Account ?? []).map(x => [x.id, x.name]));
    }

    /** The server's devices by ID */
    getDevices = async (): Promise<Map<number, PlexDevice>> => {
        const result = await this.get<PlexResponse<'Device', PlexDevice & {id: number}>>('/devices');
        return new Map((result.MediaContainer?.Device ?? []).map(x => [x.id, x]));
    }

    /** The app (product) of each device on the token's Plex account, by client identifier */
    getDeviceApps = async (): Promise<Map<string, string>> => {
        // the response also has each device's access token, so only these fields are kept
        const devices = await this.get<{clientIdentifier?: string, product?: string}[]>(`${PLEX_TV_URL}/devices`);
        const apps = new Map<string, string>();
        for(const {clientIdentifier, product} of devices) {
            if(clientIdentifier !== undefined && product !== undefined) {
                apps.set(clientIdentifier, product);
            }
        }
        return apps;
    }

    protected get = async <T>(path: string, options: Omit<PlexRequestOptions, 'accept'> = {}): Promise<T> =>
        await this.request(path, async (response) => await response.json() as T, options);

    /** Makes a GET request to a path on the server, or to a full plex.tv URL */
    protected request = async <T>(path: string, read: (response: Response) => Promise<T>, options: PlexRequestOptions = {}): Promise<T> => {
        const {params = {}, accept = 'application/json', timeout = DEFAULT_TIMEOUT_MS} = options;
        const isPlexTv = path.startsWith(PLEX_TV_URL);
        const url = isPlexTv ? new URL(path) : joinedUrl(this.config.url.url, path);
        for (const [k, v] of Object.entries(params)) {
            url.searchParams.set(k, v.toString());
        }
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(new DOMException('The request timed out', 'TimeoutError')), timeout);
        try {
            const response = await fetch(url, {
                headers: {
                    "X-Plex-Token": this.config.token,
                    "X-Plex-Product": "multi-scrobbler",
                    "Accept": accept,
                },
                signal: controller.signal,
                // plex.tv has a valid certificate, so it is always checked
                dispatcher: isPlexTv ? undefined : this.serverDispatcher
            } as RequestInit);
            // check before reading because Plex responds to some errors with HTML, even when JSON is requested
            if (!response.ok) {
                throw new PlexRequestError(path, response.status);
            }
            return await read(response);
        } catch (e) {
            if(e instanceof Error && e.name === 'TimeoutError') {
                throw new UpstreamError(`Plex didn't respond within ${timeout / 1000} seconds for ${path}`, {cause: e});
            }
            throw e;
        } finally {
            // an image may still be downloading, which has no time limit
            clearTimeout(timer);
        }
    }
}
