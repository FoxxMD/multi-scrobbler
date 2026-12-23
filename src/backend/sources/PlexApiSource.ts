import { buildTrackString, creditsWithIds, mbMeta, withImage, withMetadata } from "../../core/MusicMetadata.ts";
import type EventEmitter from "events";
import type { ComponentAuthType, URLData } from "../../core/Atomic.ts";
import type { ComponentSourceApiJson } from "../../core/Api.ts";
import type { PlayObject, PlayObjectMinimal } from "../../core/PlaySchema.ts";
import { combinePartsToString, truncateStringToLength } from "../../core/StringUtils.ts";
import { nameToCredit, creditsToNames } from "../../core/MusicMetadata.ts";
import { namesToCredits } from "../../core/MusicMetadata.ts";
import {
    asPlayerStateDataMaybePlay,
    type FormatPlayObjectOptions,
    type InternalConfig,
    MBID_VARIOUS_ARTISTS,
    type PlayerStateDataMaybePlay} from "../common/infrastructure/Atomic.ts";
import { COMPONENT_AUTH_TYPE, NO_DEVICE, REPORTED_PLAYER_STATUSES, SCROBBLE_TS_SOC_END, SOURCE_SOT } from '../../core/Atomic.ts';
import { getFirstNonEmptyString, isDebugMode, } from "../utils.ts";
import { buildStatePlayerPlayIdententifyingInfo, hashObject, parseArrayFromMaybeString } from "../utils/StringUtils.ts";
import type {GetSessionsMetadata} from "@lukehagar/plexjs/sdk/models/operations/getsessions.js";
import { PlexAPI, HTTPClient, type Fetcher } from "@lukehagar/plexjs";
import { Agent } from 'undici';
import type {PlexApiSourceConfig} from "../common/infrastructure/config/source/plex.ts";
import { isPortReachable, normalizeWebAddress } from '../utils/NetworkUtils.ts';
import type {GetTokenDetailsUserPlexAccount} from '@lukehagar/plexjs/sdk/models/operations/gettokendetails.js';
import { parseRegexSingle } from '@foxxmd/regex-buddy-core';
import { Readable } from 'node:stream';
import type { PlayerTracker } from './PlayerTracker/PlayerTracker.ts';
import type { SourceProfile } from '../../core/PlayerTrackerSchema.ts';
import { MemoryPositionalSource } from './MemoryPositionalSource.ts';
import { FixedSizeList } from 'fixed-size-list';
import { SDKValidationError } from '@lukehagar/plexjs/sdk/models/errors/sdkvalidationerror.js';
import type { PlayWith } from "../common/database/drizzle/drizzleTypes.ts";
import { baseFormatPlayObj } from "../utils/PlayTransformUtils.ts";
import { RECONCILE_INTERVAL_MINUTES, type RecentlyPlayedOptions } from "./AbstractSource.ts";
import dayjs, { type Dayjs } from "dayjs";
import { messageWithCauses } from "../../core/ErrorUtils.ts";
import {
    historyEntryId,
    LOCAL_USER,
    OWNER_ACCOUNT_ID,
    PlexApiClient,
    type PlexDevice,
    type PlexHistoryEntry,
    type PlexItem,
    PlexHistoryForbiddenError,
    PlexRequestError
} from "../common/vendor/plex/PlexApiClient.ts";
import {
    findCoveringSpan,
    historyEntryUsers,
    HISTORY_LOOKAHEAD_SECONDS,
    isSameTrack,
    listenKey,
    type ListenSpan,
    LIVE_LOOKBACK_SECONDS,
    normalizeHistoryField,
    playToListenSpan
} from "../common/vendor/plex/PlexHistoryMatching.ts";

const shortDeviceId = truncateStringToLength(10, '');

const THUMB_REGEX = new RegExp(/\/library\/metadata\/(?<ratingkey>\d+)\/thumb\/\d+/)


const HISTORY_WINDOW_SECONDS = 7 * 24 * 60 * 60;
/**
 * Until live tracking polls once after polling starts, an entry waits this long after its track ends,
 * so a live play can cover it.
 * */
const HISTORY_SETTLE_SECONDS = 120;
/** Track duration the settle wait assumes when the duration is unknown */
const HISTORY_UNKNOWN_DURATION_SECONDS = 600;
/**
 * Entries older than the shortest retention period minus this margin aren't queued,
 * because the saved plays that cover them may be deleted.
 * */
const RETENTION_MARGIN_SECONDS = 60 * 60;
/** How long an entry waits for its track lookup to succeed before it's scrobbled with only its own fields */
const HISTORY_LOOKUP_HOLD_SECONDS = 24 * 60 * 60;
/** Room for the live plays found while they wait to be queued (up to 10 s in the polling loop) */
const RECENT_LIVE_PLAYS_MAX = 20;
/** Listens remembered per run, well above the most entries seen in one history window (about 1,300) */
const HISTORY_LISTENS_MAX = 5000;

/** The track lookup failed but may succeed later */
const LOOKUP_RETRY = Symbol('retry');

/** Progress through history since polling started. Each polling start begins a new run that checks the whole window. */
interface HistoryRun {
    /** For a new source, the first read returns only the newest plays, like other sources' backlogs */
    limitFirstRead: boolean
    /** When the source was added (unix seconds). Only the source's first read queues entries played before this. */
    playedSince?: number
    /** Entries up to this history ID are handled. Undefined until the first read. */
    cursor?: number
    /** Listens already handled from history, to skip other entries of the same listen */
    listens: FixedSizeList<ListenSpan>
    /** Entries the first read held. Later reads still check them, even if they were played before playedSince. */
    firstReadHeldIds: Set<number>
    liveUpdated: boolean
}

const newHistoryRun = (lastActiveAt?: Dayjs, createdAt?: Dayjs | null): HistoryRun => ({
    limitFirstRead: lastActiveAt === undefined,
    playedSince: createdAt?.unix(),
    listens: new FixedSizeList(HISTORY_LISTENS_MAX),
    firstReadHeldIds: new Set(),
    liveUpdated: false,
});

const describeHistoryPlay = (id: number, play: PlayObject): string => `Plex history entry ${id} (${buildTrackString(play, {include: ['time', 'artist', 'track', 'platform']})})`;

export default class PlexApiSource extends MemoryPositionalSource {
    users: string[] = [];

    override authType: ComponentAuthType = COMPONENT_AUTH_TYPE.unattended;

    plexApi!: PlexAPI;
    plexUser!: string;
    token!: string;

    httpClient!: HTTPClient;

    deviceId: string;

    address!: URLData;

    usersAllow: string[] = [];
    usersBlock: string[] = [];
    devicesAllow: string[] = [];
    devicesBlock: string[] = [];
    librariesAllow: string[] = [];
    librariesBlock: string[] = [];

    logFilterFailure!: false | 'debug' | 'warn';

    mediaIdsSeen: FixedSizeList<string>;
    uniqueDropReasons: FixedSizeList<string>;

    libraries: {name: string, collectionType: string, uuid: string, key?: string}[] = [];

    api!: PlexApiClient;

    history: HistoryRun = newHistoryRun();
    /** False after Plex refuses the token's history request (401 or 403), until polling restarts */
    canReadHistory = true;
    /**
     * When each entry was first held for a failed track lookup (unix seconds).
     * Kept across polling starts so the 24-hour wait doesn't restart.
     * */
    historyLookupHeldSince: Map<number, number> = new Map();
    /**
     * Live plays found recently, which may not be queued yet.
     * getRecentPlays leaves out queued plays, so it can't replace this.
     * */
    recentLivePlays: FixedSizeList<PlayObject>;
    /** Live updates in progress, during which players and discovered plays may not agree yet */
    liveUpdates: Set<Promise<unknown>> = new Set();

    declare config: PlexApiSourceConfig;

    constructor(name: any, config: PlexApiSourceConfig, internal: InternalConfig, emitter: EventEmitter) {
        super('plex', name, config, internal, emitter);
        this.canPoll = true;
        this.canBacklog = true;
        this.SCROBBLE_BACKLOG_COUNT = 100;
        this.multiPlatform = true;
        this.requiresAuth = true;
        this.requiresAuthInteraction = false;
        this.deviceId = `${name}-ms${internal.version}-${truncateStringToLength(10, '')(hashObject(config))}`;
        this.uniqueDropReasons = new FixedSizeList<string>(100);
        this.mediaIdsSeen = new FixedSizeList<string>(100);
        this.recentLivePlays = new FixedSizeList(RECENT_LIVE_PLAYS_MAX);

        // player cleanup discovers plays outside getRecentlyPlayed, so they are recorded here instead
        const discoverEndedListens = this.discoverEndedListens;
        this.discoverEndedListens = (player, ended) => this.trackLiveUpdate(async () => {
            const plays = await discoverEndedListens(player, ended);
            for(const play of plays) {
                this.recentLivePlays.add(play);
            }
            return plays;
        });
    }

    protected async doBuildInitData(): Promise<true | string | undefined> {
        const {
            data: {
                token,
                interval = 5,
                usersAllow = [],
                usersBlock = [],
                devicesAllow = [],
                devicesBlock = [],
                librariesAllow = [],
                librariesBlock = []
            } = {},
            options: {
                logFilterFailure = (isDebugMode() ? 'debug' : 'warn'),
                ignoreInvalidCert = false
            } = {}
        } = this.config;

        this.config.data.interval = interval;

        if((token === undefined || token.trim() === '')) {
            throw new Error(`'token' must be specified in config data`);
        }
        this.token = token;

        if (logFilterFailure !== false && !['debug', 'warn'].includes(logFilterFailure)) {
            this.logger.warn(`logFilterFailure value of '${logFilterFailure.toString()}' is NOT VALID. Logging will not occur if filters fail. You should fix this.`);
        } else {
            this.logFilterFailure = logFilterFailure;
        }

        if(usersAllow === true) {
            this.usersAllow = [];
        } else {
            const ua = parseArrayFromMaybeString(usersAllow, {lower: true});
            if(ua.length === 1 && ua[0] === 'true') {
                this.usersAllow = [];
            } else {
                this.usersAllow = ua;
            }
        }
        this.usersBlock = parseArrayFromMaybeString(usersBlock, {lower: true});
        this.devicesAllow = parseArrayFromMaybeString(devicesAllow, {lower: true});
        this.devicesBlock = parseArrayFromMaybeString(devicesBlock, {lower: true});
        this.librariesAllow = parseArrayFromMaybeString(librariesAllow, {lower: true});
        this.librariesBlock = parseArrayFromMaybeString(librariesBlock, {lower: true});

        if(this.librariesBlock.length > 0 && this.librariesAllow.length > 0) {
            this.logger.warn(`When both 'librariesAllow' and 'librariesBlock' are specified only 'librariesAllow' is used.`);
        }

        this.address = normalizeWebAddress(this.config.data.url);
        this.logger.debug(`Config URL: ${this.config.data.url} | Normalized: ${this.address.toString()}`);

        if(ignoreInvalidCert) {
            this.logger.debug('Using http client that ignores self-signed certs');

            // https://github.com/nodejs/undici/issues/1489#issuecomment-1543856261
            const bypassAgent = new Agent({
                connect: {
                    rejectUnauthorized: false,
                },
            });

            const bypassFetcher: Fetcher = (input, init) => {

                if (init == null) {
                    // @ts-ignore
                    return fetch(input, {dispatcher: bypassAgent});
                } else {
                    // @ts-ignore
                    return fetch(input, {...init, dispatcher: bypassAgent});
                }
            };
            this.httpClient = new HTTPClient({ fetcher: bypassFetcher });
        } else {
            this.httpClient = new HTTPClient();
        }

        this.plexApi = new PlexAPI({
            serverURL: this.address.url.toString(),
            accessToken: this.config.data.token,
            httpClient: this.httpClient
        });
        this.api = new PlexApiClient(this.name, {url: this.address, token: this.token, httpClient: this.httpClient}, {logger: this.logger});

        return true;
    }

    protected async doCheckConnection(): Promise<true | string | undefined> {
        try {
            const reachable = await isPortReachable(this.address.port, {host: this.address.url.hostname});
            if(!reachable) {
                throw new Error(`Could not reach server at ${this.address}}`);
            }
            return true;
        } catch (e) {
            throw e;
        }
    }

    protected doAuthentication = async (): Promise<boolean> => {
        try {

            const server = await this.plexApi.server.getServerCapabilities();

            let userPlexAccount: GetTokenDetailsUserPlexAccount;

            try {
            const tokenDetails = await this.plexApi.authentication.getTokenDetails();
            if(tokenDetails.userPlexAccount === undefined) {
                throw new Error('Token details did not include a Plex Account');
            }
            userPlexAccount = tokenDetails.userPlexAccount;
            } catch (e) {
                if(e instanceof SDKValidationError && 'UserPlexAccount' in (e.rawValue as object)) {
                    userPlexAccount = (e.rawValue as {UserPlexAccount: GetTokenDetailsUserPlexAccount}).UserPlexAccount as GetTokenDetailsUserPlexAccount;
                } else {
                    throw new Error('Could not parse Plex Account details to determine authenticated username', {cause: e});
                }
            }

            const plexUser = getFirstNonEmptyString([userPlexAccount.username, userPlexAccount.title, userPlexAccount.friendlyName, userPlexAccount.email]);
            if(plexUser === undefined) {
                throw new Error('Could not determine authenticated username from Plex Account details');
            }
            this.plexUser = plexUser;

            if(this.usersAllow.length === 0) {
                this.usersAllow.push(this.plexUser.toLocaleLowerCase());
                this.usersAllow.push(LOCAL_USER.toLocaleLowerCase());
            }

            this.logger.info(`Authenticated on behalf of user ${this.plexUser} on Server ${server.object?.mediaContainer?.friendlyName} (version ${server.object?.mediaContainer?.version})`);
            return true;
        } catch (e: any) {
            if(e.message.includes('401') && e.message.includes('API error occurred')) {
                throw new Error('Plex Token was not valid for the specified server', {cause: e});
            } else {
                throw e;
            }
        }
    }
    protected buildLibraryInfo = async () => {
        try {
            const libraries = await this.plexApi.library.getAllLibraries();

            const directory = libraries.object?.mediaContainer?.directory;
            if(directory === undefined) {
                throw new Error('Plex libraries response did not include a list of libraries');
            }
            this.libraries = directory.map(x => ({name: x.title, collectionType: x.type, uuid: x.uuid, key: x.key}));
        } catch (e) {
            if(e instanceof SDKValidationError) {
                if((e.rawValue as any).object?.MediaContainer?.Directory !== undefined) {
                    // ensure directory has required values
                    const ok = (e.rawValue as any).object?.MediaContainer?.Directory.every((x: any) => x.title !== undefined && x.type !== undefined && x.uuid !== undefined);
                    if(ok) {
                        this.libraries = (e.rawValue as any).object.MediaContainer.Directory.map((x: any) => ({name: x.title, collectionType: x.type, uuid: x.uuid, key: x.key}));
                        return;
                    }
                }
                this.logger.debug({ rawValue: e.rawValue }, 'Plex Response');
            }
            throw new Error('Unable to get server libraries', {cause: e});
        }

    }

    getAllowedLibraries = () => {
        if(this.librariesAllow.length === 0) {
            return [];
        }
        return this.libraries.filter(x => this.librariesAllow.includes(x.name.toLocaleLowerCase()));
    }

    getBlockedLibraries = () => {
        if(this.librariesBlock.length === 0) {
            return [];
        }
        return this.libraries.filter(x => this.librariesBlock.includes(x.name.toLocaleLowerCase()));
    }

    getValidLibraries = () => this.libraries.filter(x => x.collectionType === 'artist');

    onPollPostAuthCheck = async () => {
        try {
            await this.buildLibraryInfo();
            // read lastActiveAt before the polling loop updates it, to tell whether the source is new
            this.history = newHistoryRun(this.lastActiveAt, this.dbComponent.createdAt);
            this.canReadHistory = true;
            this.addReconcileTask();
            return true;
        } catch (e) {
            this.logger.error(new Error('Cannot start polling because Plex prerequisite data could not be built', {cause: e}));
            return false;
        }
    }

    isActivityValid = (state: PlayerStateDataMaybePlay, session?: GetSessionsMetadata): boolean | string => {
        if(this.usersAllow.length > 0 && !this.usersAllow.includes(state.platformId[1].toLocaleLowerCase())) {
            return `usersAllow does not include user ${state.platformId[1]}`;
        }
        if(this.usersBlock.length > 0 && this.usersBlock.includes(state.platformId[1].toLocaleLowerCase())) {
            return `usersBlock includes user ${state.platformId[1]}`;
        }

        if(this.devicesAllow.length > 0 && !this.devicesAllow.some(x => state.platformId[0].toLocaleLowerCase().includes(x))) {
            return `devicesAllow does not include a phrase found in ${state.platformId[0]}`;
        }
        if(this.devicesBlock.length > 0 && this.devicesBlock.some(x => state.platformId[0].toLocaleLowerCase().includes(x))) {
            return `devicesBlock includes a phrase found in ${state.platformId[0]}`;
        }


        const statePlay = state.play;
        if(statePlay !== undefined) {
            const allowedLibraries = this.getAllowedLibraries();
            if(allowedLibraries.length > 0 && !allowedLibraries.some(x => (statePlay.meta.library ?? '').toLocaleLowerCase() === x.name.toLocaleLowerCase())) {
                return `media not included in librariesAllow`;
            }
            
            if(allowedLibraries.length === 0) {
                const blockedLibraries = this.getBlockedLibraries();
                if(blockedLibraries.length > 0) {
                    const blockedLibrary = blockedLibraries.find(x => (statePlay.meta.library ?? '').toLocaleLowerCase() === x.name.toLocaleLowerCase());
                    if(blockedLibrary !== undefined) {
                        return `media included in librariesBlock '${blockedLibrary.name}'`;
                    }
                }

                // this is inside this block because we SHOULD allow non-music libraries if
                // user specified name in librariesAllow
                // -- so only check for this if nothing is specified
                if(!this.getValidLibraries().some(x => (statePlay.meta.library ?? '') === x.name)) {
                    return `media not included in a valid library`;
                }
            }
        }

        if(state.play !== undefined) {
            if(state.play.meta.mediaType !== 'track'
            ) {
                return `media detected as ${state.play.meta.mediaType} is not allowed`;
            }
        }

        return true;
    }

    formatPlayObjAware(obj: GetSessionsMetadata, options: FormatPlayObjectOptions = {}): PlayObject {
        const play = PlexApiSource.formatPlayObj(obj, options);

        const thumb = getFirstNonEmptyString([obj.thumb, obj.parentThumb, obj.grandparentThumb]);

        if(thumb !== undefined) {
            const res = parseRegexSingle(THUMB_REGEX, thumb)
            if(res !== undefined) {
                play.data.track = withImage(play.data.track, `/api/components/${this.componentId}/art?ratingKey=${res.named.ratingkey}`);
            }
        }

        return play;
    }

    static formatPlayObj(obj: GetSessionsMetadata, options: FormatPlayObjectOptions = {}): PlayObject {

        const {
            type,
            viewOffset,
            title: track,
            parentTitle: album,
            grandparentTitle: artist, // OR album artist
            librarySectionTitle: library,
            duration,
            guid,
            sessionKey,
            player: {
                product,
                title: playerTitle,
                machineIdentifier
            } = {},
            user: {
                title: userTitle,
            } = {},
            // plex returns the track artist as originalTitle (when there is an album artist)
            // otherwise this is undefined
            originalTitle: trackArtist
        } = obj;

        const realArtists: string[] = [];
        const albumArtists: string[] = [];

        if(trackArtist !== undefined) {
            realArtists.push(trackArtist);
            if(artist !== undefined) {
                albumArtists.push(artist);
            }
        } else if(artist !== undefined) {
            realArtists.push(artist);
        }

        const play: PlayObjectMinimal = {
            data: {
                artists: namesToCredits(realArtists),
                albumArtists: namesToCredits(albumArtists),
                album: nameToCredit(album),
                track: nameToCredit(track),
                // albumArtists: AlbumArtists !== undefined ? AlbumArtists.map(x => x.Name) : undefined,
                duration: duration !== undefined ? duration / 1000 : undefined
            },
            meta: {
                // If a user does not have to login to Plex (local IP and no Home Management(?)) then the User node is never populated
                // in this case we will use a special constant to signal this is the local user
                user: userTitle ?? LOCAL_USER,
                trackId: guid,
                // server: ServerId,
                mediaType: type,
                source: 'Plex',
                library,
                deviceId: combinePartsToString([shortDeviceId(machineIdentifier), product, playerTitle]),
                sessionId: sessionKey,
                trackProgressPosition: viewOffset !== undefined ? viewOffset / 1000 : undefined,
            }
        }
        return baseFormatPlayObj(obj, play);
    }

    getRecentlyPlayed = async (options = {}) => await this.trackLiveUpdate(async () => {
        const plays = await this.updateLiveSessions();
        this.history.liveUpdated = true;
        return plays;
    });

    protected trackLiveUpdate = async <T>(run: () => Promise<T>): Promise<T> => {
        const update = run();
        this.liveUpdates.add(update);
        try {
            return await update;
        } finally {
            this.liveUpdates.delete(update);
        }
    }

    protected updateLiveSessions = async (): Promise<PlayObject[]> => {
        const result = await this.plexApi.sessions.getSessions();

        const allSessions: [PlayerStateDataMaybePlay, GetSessionsMetadata][] = (result.object?.mediaContainer?.metadata ?? [])
        .map(x => [this.sessionToPlayerState(x), x]);
        const validSessions: PlayerStateDataMaybePlay[] = [];

        for(const sessionData of allSessions) {
            const validPlay = this.isActivityValid(sessionData[0], sessionData[1]);
            const sessionPlay = sessionData[0].play;
            if(validPlay === true && sessionPlay === undefined) {
                validSessions.push(sessionData[0]);
            } else if(validPlay === true && sessionPlay !== undefined) {
                // Pull MBIDs for track, album, and artist.
                sessionData[0].play = await this.withMusicBrainzIds(sessionPlay, sessionData[1]);

                // need to add this to original object since lifecycle has already been set in sessionToPlayerState
                //sessionData[0].play.meta.lifecycle.original = clone(sessionData[0].play);
              
                validSessions.push(sessionData[0]);
            } else if(this.logFilterFailure !== false) {
                const stateIdentifyingInfo = buildStatePlayerPlayIdententifyingInfo(sessionData[0]);
                const dropReason = `Player State for  -> ${stateIdentifyingInfo} <-- is being dropped because ${validPlay}`;
                if(!this.uniqueDropReasons.data.some(x => x === dropReason)) {
                    this.logger[this.logFilterFailure](dropReason);
                    this.uniqueDropReasons.add(dropReason);
                }
            }
        }
        return await this.processRecentPlays(validSessions);
    }

    protected withMusicBrainzIds = async (play: PlayObject, keys: {ratingKey?: string, parentRatingKey?: string, grandparentRatingKey?: string}): Promise<PlayObject> => {
        const [trackMbId, albumMbId, albumArtistMbId] = await Promise.all([
            this.getMusicBrainzId(keys.ratingKey),
            this.getMusicBrainzId(keys.parentRatingKey),
            this.getMusicBrainzId(keys.grandparentRatingKey),
        ]);

        const playArtists = play.data.artists ?? [];
        const playAlbumArtists = play.data.albumArtists ?? [];
        const albumArtistNames = creditsToNames(playAlbumArtists);

        play.data.track = withMetadata(play.data.track, mbMeta(trackMbId, 'track'));
        play.data.album = withMetadata(play.data.album, mbMeta(albumMbId, 'release'));
        // Plex doesn't store MBIDs for track artists, so we use the
        // album artist MBID instead BUT ONLY if
        // * album artists aren't populated 
        // * or artists == albumArtists
        // AND explicitly *do not* allow Various Artists MBID for artists
        // --
        // otherwise we might accidentally set "Various Artists" like MBIDs as actual artist
        if(albumArtistMbId !== undefined 
            && albumArtistMbId !== MBID_VARIOUS_ARTISTS 
            && (playAlbumArtists.length === 0 
                || playArtists.every(y => albumArtistNames.includes(y.name)))) {
            // since we don't get artist and mbid at the same time we only be sure these are actually associated
            // if there is only one of each
            play.data.artists = creditsWithIds(playArtists, [albumArtistMbId], 'musicbrainz', 'artist');
        }

        if(albumArtistMbId !== undefined) {
            // since we don't get albumartist and mbid at the same time we only be sure these are actually associated
            // if there is only one of each
            play.data.albumArtists = creditsWithIds(playAlbumArtists, [albumArtistMbId], 'musicbrainz', 'artist');
        }
        return play;
    }

    getExternalArt = async (data: {ratingKey: string}): Promise<[Readable, string]> => {
        try {
            const resp = await this.plexApi.media.getThumbImage({
                ratingKey: parseInt(data.ratingKey),
                width: 250,
                height: 250,
                minSize: 1,
                upscale: 0,
                xPlexToken: this.token
            });

            // @ts-expect-error its fine
            return [Readable.fromWeb(resp.responseStream), resp.contentType]
        } catch (e) {
            throw new Error('Failed to get art', { cause: e });
        }
    }

    pickPlatformSession = (sessions: (PlayObject | PlayerStateDataMaybePlay)[], player: PlayerTracker): PlayObject | PlayerStateDataMaybePlay => {
        if(sessions.length === 1) {
            return sessions[0];
        }
        // if all are player states and have session ids
        // then choose the player state with the "latest" session key
        if(sessions.every(x => asPlayerStateDataMaybePlay(x) && 'sessionId' in x)) {
            const pStateSessions = sessions as PlayerStateDataMaybePlay[];
            pStateSessions.sort((a, b) => parseInt(a.sessionId ?? '0') - parseInt(b.sessionId ?? '0'));

            const validSession = pStateSessions[sessions.length - 1];
            const droppingSessions = pStateSessions.filter(x => x.sessionId !== validSession.sessionId).map(x => buildStatePlayerPlayIdententifyingInfo(x)).join('\n');
            player.logger.debug(`More than one data/state found in incoming data, dropping these sessions with "earlier" session keys:\n${droppingSessions}`);

            return validSession;
        }
        return sessions[0];
    }

    sessionToPlayerState = (obj: GetSessionsMetadata): PlayerStateDataMaybePlay => {

        const {
            // represents milliseconds position of player
            // * only available when player is PLAYING (not paused)
            // * when user seeks or pauses/stops -> plays the initial position is accurate
            //   * when playing, is only updated every 15 seconds from the position of play
            viewOffset,
            player: {
                machineIdentifier,
                product,
                title,
                state
            } = {},
            sessionKey
        } = obj;

        const msDeviceId = combinePartsToString([shortDeviceId(machineIdentifier), product, title]);

        const play: PlayObject = this.formatPlayObjAware(obj);

        const {trackId} = play.meta;
        if((this.config.options?.logPayload || isDebugMode()) && trackId !== undefined && !this.mediaIdsSeen.data.includes(trackId)) {
            this.logger.debug(`First time seeing media ${play.meta.trackId} on ${msDeviceId} => ${JSON.stringify(play)}
Plex Payload:
${JSON.stringify(obj)}`);
            this.mediaIdsSeen.add(trackId);
        }

        const reportedStatus = state !== 'playing' ? REPORTED_PLAYER_STATUSES.paused : REPORTED_PLAYER_STATUSES.playing;
        return {
            platformId: [msDeviceId ?? NO_DEVICE, play.meta.user ?? LOCAL_USER],
            sessionId: sessionKey,
            play,
            status: reportedStatus,
            position: viewOffset !== undefined ? viewOffset / 1000 : undefined
        }
    }

    // Plex positions lag and jump: count wall-clock time and only treat big jumps as seeks
    protected playerProfile: Partial<SourceProfile> = {position: 'coarse', positionTolerance: 35};
    
    getMusicBrainzId = async (ratingKey: string | undefined): Promise<string | undefined> => {
        if (ratingKey === undefined) {
            return undefined;
        }
        try {
            const item = await this.api.getItemMetadata(ratingKey);
            if (item.status !== 200) {
                throw new PlexRequestError(`/library/metadata/${ratingKey}`, item.status);
            }
            return item.mbid;
        } catch (e) {
            this.logger.warn(new Error(`Failed to get MusicBrainz IDs from Plex for item ${ratingKey}`, {cause: e}));
        }
        return undefined;
    }

    public override initTasks(opts: {deadDelay?: number, runImmediately?: boolean} = {}) {
        super.initTasks(opts);
        this.addReconcileTask();
    }

    /**
     * Later reads in a run find new entries by history ID, because plays Plexamp uploads late keep their old viewedAt.
     * Never throws, so history errors can't stop live polling.
     */
    protected getBackloggedPlays = async (options: RecentlyPlayedOptions = {}): Promise<PlayObject[]> => {
        if(!this.canReadHistory) {
            this.logger.debug('Not reading Plex history because the token does not have access to it');
            return [];
        }
        try {
            const plays = await this.readHistory(options);
            this.setHistoryForbidden(undefined);
            return plays;
        } catch (e) {
            if(e instanceof PlexRequestError && [401, 403].includes(e.status)) {
                this.canReadHistory = false;
                this.scheduler.removeById('reconcile');
                if(e.status === 403) {
                    this.setHistoryForbidden(new PlexHistoryForbiddenError(`This Plex token can't read the server's play history (HTTP 403 for ${e.path}), usually because it isn't the server owner's token, so plays from Plex history won't be scrobbled. To scrobble them, use the owner's token and list your Plex user in usersAllow. To stop this warning, set scrobbleBacklog to false.`));
                } else {
                    this.setHistoryForbidden(undefined);
                    this.logger.warn(`Plex rejected the token (HTTP 401 for ${e.path}), so Plex history won't be checked until polling restarts.`);
                }
            } else {
                this.logger.warn(`Couldn't check Plex history for missed plays (${messageWithCauses(e as Error)}). Live plays will still be scrobbled, and history will be checked again in ${RECONCILE_INTERVAL_MINUTES} minutes.`);
                this.logger.debug(e);
            }
            return [];
        }
    }

    /** Shows the warning on the dashboard while it applies, or clears it when undefined */
    protected setHistoryForbidden = (warning: PlexHistoryForbiddenError | undefined) => {
        const shown = this.warnings.some(x => x instanceof PlexHistoryForbiddenError);
        if(warning !== undefined) {
            this.logger.warn(warning.message);
        }
        if(shown === (warning !== undefined)) {
            return;
        }
        this.warnings = warning === undefined ? this.warnings.filter(x => !(x instanceof PlexHistoryForbiddenError)) : [...this.warnings, warning];
        this.emitComponentUpdate<Partial<ComponentSourceApiJson>>({warnings: this.warnings});
    }

    /**
     * How far back entries may be queued, in seconds.
     * After a restart, only saved plays show an entry was handled, so the window ends before retention deletes them.
     * */
    protected historyQueueWindowSeconds = (): number => {
        const {completed, duped, failed} = this.retentionOpts.deleteAfter;
        const kept = Math.min(completed.asSeconds(), duped.asSeconds(), failed.asSeconds());
        return Math.max(0, Math.min(HISTORY_WINDOW_SECONDS, kept - RETENTION_MARGIN_SECONDS));
    }

    /** Reads history and returns new plays. Changes the run's state only if it succeeds. */
    protected readHistory = async (options: RecentlyPlayedOptions): Promise<PlayObject[]> => {
        const run = this.history;
        const now = dayjs().unix();
        const deviceFiltersSet = this.devicesAllow.length > 0 || this.devicesBlock.length > 0;
        const firstRead = run.cursor === undefined;

        const [entries, accounts, devices, deviceApps] = await Promise.all([
            this.api.getHistoryEntries(now - HISTORY_WINDOW_SECONDS),
            this.api.getAccounts(),
            this.api.getDevices(),
            deviceFiltersSet ? this.api.getDeviceApps() : Promise.resolve(undefined),
        ]);
        if(deviceApps !== undefined) {
            for(const device of devices.values()) {
                device.product = device.clientIdentifier !== undefined ? deviceApps.get(device.clientIdentifier) : undefined;
            }
        }

        // entries keep their order, newest viewedAt first
        const candidates = firstRead ? entries : entries.filter(x => historyEntryId(x) > (run.cursor ?? 0));
        let limit: number | undefined;
        const retentionSince = now - this.historyQueueWindowSeconds();
        let queueSince = retentionSince;
        if(firstRead && run.limitFirstRead) {
            limit = options.limit ?? this.SCROBBLE_BACKLOG_COUNT;
            this.logger.debug(`Checking only the newest ${limit === 1 ? 'play' : `${limit} plays`} in Plex history, because this is a new source`);
        } else {
            queueSince = Math.max(queueSince, run.playedSince ?? 0);
            if(firstRead) {
                this.logger.debug(`Checking Plex history for plays since ${dayjs.unix(queueSince).local().format()}`);
            }
        }

        // filters need only the entry's own fields, so they run before the limit and track lookups
        const passing: {entry: PlexHistoryEntry, id: number, play: PlayObject}[] = [];
        for(const entry of candidates) {
            const id = historyEntryId(entry);
            if(entry.title === undefined || entry.grandparentTitle === undefined) {
                this.logger.debug(`Skipping Plex history entry ${id} because it has no title or artist`);
                continue;
            }
            const play = this.historyEntryToPlay(entry, undefined, accounts, devices);
            if(entry.type !== 'track') {
                this.logger.debug(`Skipping ${describeHistoryPlay(id, play)} because its type is ${entry.type}, not track`);
                continue;
            }
            const filterReason = this.historyPlayFilterReason(play, entry, devices);
            if(filterReason !== undefined) {
                const dropReason = `Plays from Plex history are being dropped because ${filterReason}`;
                if(this.logFilterFailure !== false && !this.uniqueDropReasons.data.includes(dropReason)) {
                    this.logger[this.logFilterFailure](dropReason);
                    this.uniqueDropReasons.add(dropReason);
                }
                continue;
            }
            passing.push({entry, id, play});
        }

        const newListens: ListenSpan[] = [];
        const record = (play: PlayObject, duration = play.data.duration) => {
            newListens.push({...playToListenSpan(play) as ListenSpan, duration});
        };
        // entries outside the window aren't queued, but are recorded so later entries of their listens aren't either
        const queueable = passing.filter(({entry, id, play}) => {
            // entries the first read held are bound only by retention, not playedSince
            if(entry.viewedAt < (run.firstReadHeldIds.has(id) ? retentionSince : queueSince)) {
                record(play);
                return false;
            }
            return true;
        });
        // plays past the limit aren't scrobbled, but are recorded so their duplicates aren't either
        queueable.slice(limit ?? queueable.length).forEach(x => record(x.play));
        const selected = queueable.slice(0, limit);
        // oldest ID first, so the first entry of a listen is the one scrobbled
        selected.sort((a, b) => a.id - b.id);

        const savedSpans = await this.getSavedListenSpans(selected.map(x => x.entry.viewedAt));
        const recentLiveSpans = () => this.recentLivePlays.data.map(x => playToListenSpan(x)).filter(x => x !== undefined);

        /** Whether the entry is part of a listen already handled. Records the listen if a play covers it. */
        const isHandled = (entry: PlexHistoryEntry, id: number, play: PlayObject, spans: ListenSpan[]): boolean => {
            const find = (x: ListenSpan[]) => findCoveringSpan(x, historyEntryUsers(entry, play.meta.user), entry.title, entry.viewedAt, play.data.duration);
            const covering = find(spans);
            if(covering !== undefined) {
                this.logger.debug(`Skipping ${describeHistoryPlay(id, play)} because it is part of a listen already ${covering.fromHistory ? 'queued from history' : 'tracked live'}, played at ${covering.playDate.local().format()}`);
                record(play, play.data.duration ?? covering.duration);
                return true;
            }
            if(find([...run.listens.data, ...newListens]) !== undefined) {
                this.logger.debug(`Skipping ${describeHistoryPlay(id, play)} because it duplicates another history entry for the same track and account`);
                return true;
            }
            return false;
        };

        // a covered entry stays covered, so skip covered entries before looking up their tracks
        const uncovered = selected.filter(({entry, id, play}) => !isHandled(entry, id, play, [...savedSpans, ...recentLiveSpans()]));

        const unsettledIds: number[] = [];
        const prepared: {entry: PlexHistoryEntry, id: number, play: PlayObject, playedItem?: GetSessionsMetadata}[] = [];
        const searches = new Map<string, Promise<PlexItem[]>>();
        for(const {entry, id, play: entryPlay} of uncovered) {
            const playedItem = await this.findPlayedItem(entry, describeHistoryPlay(id, entryPlay), searches);
            if(playedItem === LOOKUP_RETRY) {
                const heldSince = this.historyLookupHeldSince.get(id) ?? now;
                if(now - heldSince < HISTORY_LOOKUP_HOLD_SECONDS) {
                    this.historyLookupHeldSince.set(id, heldSince);
                    this.logger.debug(`Waiting for the next history check (in ${RECONCILE_INTERVAL_MINUTES} minutes) to use ${describeHistoryPlay(id, entryPlay)} because its track couldn't be looked up`);
                    unsettledIds.push(id);
                    continue;
                }
                this.logger.debug(`Using only the history entry's own fields for ${describeHistoryPlay(id, entryPlay)} because its track couldn't be looked up for ${HISTORY_LOOKUP_HOLD_SECONDS / 3600} hours`);
            }
            const item = playedItem === LOOKUP_RETRY ? undefined : playedItem;
            prepared.push({entry, id, playedItem: item, play: item !== undefined ? this.historyEntryToPlay(entry, item, accounts, devices) : entryPlay});
        }

        // players and discovered plays only agree between live updates
        while(this.liveUpdates.size > 0) {
            await Promise.allSettled(this.liveUpdates);
        }
        const playing = new Set<string>();
        for(const player of this.players.values()) {
            if(player.state.listen !== undefined) {
                playing.add(listenKey(player.platformId[1], player.state.listen.play.data.track?.name));
            }
        }
        const spans = [...savedSpans, ...recentLiveSpans()];

        const used: typeof prepared = [];
        for(const prep of prepared) {
            const {entry, id, play} = prep;
            const duration = play.data.duration;
            if(!run.liveUpdated && entry.viewedAt + (duration ?? HISTORY_UNKNOWN_DURATION_SECONDS) + HISTORY_SETTLE_SECONDS > now) {
                this.logger.debug(`Waiting for the next history check (in ${RECONCILE_INTERVAL_MINUTES} minutes) to use ${describeHistoryPlay(id, play)} because live tracking hasn't checked what is playing yet`);
                unsettledIds.push(id);
                continue;
            }
            if(historyEntryUsers(entry, play.meta.user).some(x => playing.has(listenKey(x, entry.title)))) {
                // Plex adds an entry at about 50% of an online play, while live tracking still has the listen
                this.logger.debug(`Waiting for the next history check (in ${RECONCILE_INTERVAL_MINUTES} minutes) to use ${describeHistoryPlay(id, play)} because a player is still playing the track`);
                unsettledIds.push(id);
                continue;
            }
            // the looked-up duration can show that the entry is part of a listen after all
            if(isHandled(entry, id, play, spans)) {
                continue;
            }
            record(play);
            used.push(prep);
        }

        const plays: PlayObject[] = [];
        for(const {play, playedItem} of used) {
            plays.push(playedItem !== undefined ? await this.withMusicBrainzIds(play, playedItem) : play);
        }

        for(const listen of newListens) {
            run.listens.add(listen);
        }
        // held entries are read again next time
        const maxId = entries.reduce((acc, x) => Math.max(acc, historyEntryId(x)), run.cursor ?? 0);
        const cursor = unsettledIds.length > 0 ? Math.min(...unsettledIds) - 1 : maxId;
        run.cursor = cursor;
        // entries at or below the cursor are not read again in this run
        run.firstReadHeldIds = new Set((firstRead ? unsettledIds : [...run.firstReadHeldIds]).filter(x => x > cursor));
        for(const id of [...this.historyLookupHeldSince.keys()]) {
            if(id <= cursor) {
                this.historyLookupHeldSince.delete(id);
            }
        }

        return plays;
    }

    /**
     * Find the library item an entry played, searching the library if the entry's ratingKey points to a missing item
     * or another track with the same guid.
     * Returns LOOKUP_RETRY when Plex couldn't respond, and undefined when nothing matches.
     * */
    protected findPlayedItem = async (entry: PlexHistoryEntry, description: string, searches: Map<string, Promise<PlexItem[]>>): Promise<GetSessionsMetadata | undefined | typeof LOOKUP_RETRY> => {
        if(entry.ratingKey !== undefined) {
            try {
                const item = await this.api.getItemMetadata(entry.ratingKey);
                if(item.status >= 500) {
                    this.logger.debug(`Plex returned HTTP ${item.status} for item ${entry.ratingKey} of ${description}`);
                    return LOOKUP_RETRY;
                }
                if(item.metadata !== undefined && isSameTrack(item.metadata, entry)) {
                    return item.metadata;
                }
                this.logger.debug(item.metadata === undefined
                    ? `Searching the library for ${description} because Plex returned HTTP ${item.status} without item ${entry.ratingKey}`
                    : `Searching the library for ${description} because its item ${entry.ratingKey} is a different track ('${item.metadata.title}' on '${item.metadata.parentTitle}')`);
            } catch (e) {
                this.logger.debug(new Error(`Couldn't load item ${entry.ratingKey} of ${description}`, {cause: e}));
                return LOOKUP_RETRY;
            }
        }
        if(entry.librarySectionID === undefined || entry.title === undefined) {
            return undefined;
        }
        const searchKey = `${entry.librarySectionID}\u0000${entry.title}`;
        let search = searches.get(searchKey);
        if(search === undefined) {
            search = this.api.searchLibraryTracks(entry.librarySectionID, entry.title);
            searches.set(searchKey, search);
        }
        let items: PlexItem[];
        try {
            items = await search;
        } catch (e) {
            if(e instanceof PlexRequestError && e.status < 500) {
                this.logger.debug(`Using only the history entry's own fields for ${description} because Plex returned HTTP ${e.status} for the library search`);
                return undefined;
            }
            this.logger.debug(new Error(`Couldn't search the library for ${description}`, {cause: e}));
            return LOOKUP_RETRY;
        }
        const match = items.find(x => isSameTrack(x, entry) && normalizeHistoryField(x.grandparentTitle) === normalizeHistoryField(entry.grandparentTitle));
        if(match === undefined) {
            this.logger.debug(`Using only the history entry's own fields for ${description} because the library has no track with its title, album, and artist`);
        }
        return match;
    }

    /** Spans of this source's saved plays that could cover entries at these times (unix seconds) */
    protected getSavedListenSpans = async (viewedAts: number[]): Promise<ListenSpan[]> => {
        if(viewedAts.length === 0) {
            return [];
        }
        const range: [Dayjs, Dayjs] = [dayjs.unix(Math.min(...viewedAts) - LIVE_LOOKBACK_SECONDS), dayjs.unix(Math.max(...viewedAts) + HISTORY_LOOKAHEAD_SECONDS)];
        const rows = await this.playRepo.findPlays({playedAt: {type: 'between', range}, with: ['input']}) as PlayWith<'input'>[];
        return rows.map(x => playToListenSpan(x.play, x.input?.play)).filter(x => x !== undefined);
    }

    /**
     * Returns why the source filters drop a play from history, if they do.
     * With devicesBlock set, plays on devices that plex.tv doesn't list are dropped, because their app is unknown.
     * */
    protected historyPlayFilterReason = (play: PlayObject, entry: PlexHistoryEntry, devices: Map<number, PlexDevice>): string | undefined => {
        const valid = this.isActivityValid({platformId: [play.meta.deviceId ?? NO_DEVICE, play.meta.user ?? LOCAL_USER], play});
        if(valid !== true) {
            return valid === false ? 'it did not pass the filters' : valid;
        }
        if(this.devicesBlock.length > 0) {
            const device = entry.deviceID !== undefined ? devices.get(entry.deviceID) : undefined;
            if(device?.product === undefined) {
                return `devicesBlock is set and plex.tv doesn't list the app used on ${device?.name ?? `device ${entry.deviceID}`}`;
            }
        }
        return undefined;
    }

    /**
     * Build a play from the entry's own track, album, and artist, which show what was played.
     * `playedItem`, the entry's library item if it is the same track, adds the track artist, duration, and guid.
     */
    protected historyEntryToPlay = (entry: PlexHistoryEntry, playedItem: GetSessionsMetadata | undefined, accounts: Map<number, string | undefined>, devices: Map<number, PlexDevice>): PlayObject => {
        const {
            ratingKey, title, parentTitle, grandparentTitle, type, thumb, parentThumb, grandparentThumb, viewedAt, accountID, deviceID, librarySectionID
        } = entry;
        const play = this.formatPlayObjAware({
            ratingKey, title, parentTitle, grandparentTitle, type, thumb, parentThumb, grandparentThumb,
            originalTitle: playedItem?.originalTitle,
            duration: playedItem?.duration,
            guid: playedItem?.guid,
            librarySectionTitle: playedItem?.librarySectionTitle,
        } as GetSessionsMetadata);

        let user: string;
        if(accountID === OWNER_ACCOUNT_ID) {
            user = this.plexUser;
        } else {
            const name = accountID !== undefined ? accounts.get(accountID) : undefined;
            if(name === '') {
                user = LOCAL_USER;
            } else {
                user = name ?? (accountID !== undefined ? `Unknown account ${accountID}` : 'Unknown account');
            }
        }
        const device = deviceID !== undefined ? devices.get(deviceID) : undefined;
        const playedAt = dayjs.unix(viewedAt);

        // viewedAt is when an offline play ended, or when an online play passed about 50%
        play.data.playDate = playedAt;
        play.data.playDateCompleted = playedAt;
        play.meta.scrobbleTsSOC = SCROBBLE_TS_SOC_END;
        // history timestamps are accurate, so a play about one duration from another is a repeat, not a duplicate
        play.meta.sourceSOT = SOURCE_SOT.HISTORY;
        play.meta.user = user;
        play.meta.deviceId = device !== undefined ? combinePartsToString([shortDeviceId(device.clientIdentifier), device.product, device.name]) : NO_DEVICE;
        play.meta.library = this.libraries.find(x => x.key !== undefined && x.key === librarySectionID)?.name ?? play.meta.library;
        return play;
    }
}

async function streamToString(stream: any) {
  const reader = stream.getReader();
  const textDecoder = new TextDecoder();
  let result = '';

  async function read() {
    const { done, value } = await reader.read();

    if (done) {
      return result;
    }

    result += textDecoder.decode(value, { stream: true });
    return read();
  }

  return read();
}