import { creditsWithIds, mbMeta, withAlbumArt } from "../../core/MusicMetadata.ts";
import { WS } from "iso-websocket";
import type { Api } from "@jellyfin/sdk";
import { Jellyfin } from "@jellyfin/sdk/lib/jellyfin.js";
import {
    type BaseItemDto,
    BaseItemKind,
    type CollectionType,
    type CollectionTypeOptions,
    MediaType,
    type SessionInfoDto,
    type UserDto,
    type VirtualFolderInfo
} from "@jellyfin/sdk/lib/generated-client/index.js";
import {
    SystemInfoIssue
} from "@jellyfin/sdk/lib/index.js";
import {
    getAuthenticationApi,
    getImageApi,
    getLibraryApi,
    getLibraryStructureApi,
    getSessionApi,
    getSystemApi,
    getUserApi,
    getUserViewApi,
} from "@jellyfin/sdk/lib/utils/api/index.js";
import dayjs from "dayjs";
import type EventEmitter from "events";
import { FixedSizeList } from "fixed-size-list";
import type { Credit, ComponentAuthType } from "../../core/Atomic.ts";
import type { PlayObject, PlayObjectMinimal } from "../../core/PlaySchema.ts";
import { genGroupIdStr } from '../../core/PlayUtils.ts';
import { combinePartsToString, truncateStringToLength } from "../../core/StringUtils.ts";
import { buildTrackString, creditsToNames } from "../../core/MusicMetadata.ts";
import { nameToCredit } from "../../core/MusicMetadata.ts";
import { namesToCredits } from "../../core/MusicMetadata.ts";
import type {FormatPlayObjectOptions, InternalConfig, PlayerStateDataMaybePlay} from "../common/infrastructure/Atomic.ts";
import { COMPONENT_AUTH_TYPE, NO_DEVICE, NO_USER, REPORTED_PLAYER_STATUSES } from '../../core/Atomic.ts';
import type {JellyApiSourceConfig} from "../common/infrastructure/config/source/jellyfin.ts";
import { getPlatformIdFromData, isDebugMode } from "../utils.ts";
import { noCasePropObj } from "../utils/DataUtils.ts";
import { joinedUrl } from "../utils/NetworkUtils.ts";
import { baseFormatPlayObj } from "../utils/PlayTransformUtils.ts";
import { hashObject, parseArrayFromMaybeString } from "../utils/StringUtils.ts";
import { MemoryPositionalSource } from "./MemoryPositionalSource.ts";
import * as axios from 'axios';
import { AuthError } from "../common/errors/MSErrors.ts";
import type { ImageUrlsApi } from "@jellyfin/sdk/lib/utils/api/image-urls-api.js";

const shortDeviceId = truncateStringToLength(10, '');

export interface JellyfinLibrary {
    name: string;
    id?: string;
    paths: string[];
    collectionType?: CollectionType | CollectionTypeOptions;
}

export default class JellyfinApiSource extends MemoryPositionalSource {
    users: string[] = [];

    client: Jellyfin
    api!: Api
    imageApi!: ImageUrlsApi
    wsClient!: WS;
    address!: string;
    user!: UserDto

    deviceId: string;

    usersAllow: string[] = [];
    usersBlock: string[] = [];
    devicesAllow: string[] = [];
    devicesBlock: string[] = [];
    librariesAllow: string[] = [];
    librariesBlock: string[] = [];
    allowedLibraryTypes: (CollectionType | CollectionTypeOptions)[] = [];
    allowedMediaTypes: MediaType[] = [MediaType.Audio];

    logFilterFailure!: false | 'debug' | 'warn';

    mediaIdsSeen: FixedSizeList<string>;
    mediaIdLibrary: FixedSizeList<{id: string, libraryId: string | false}>;
    uniqueDropReasons: FixedSizeList<string>;

    libraries: JellyfinLibrary[] = [];

    declare config: JellyApiSourceConfig;
    override authType: ComponentAuthType = COMPONENT_AUTH_TYPE.unattended;

    constructor(name: any, config: JellyApiSourceConfig, internal: InternalConfig, emitter: EventEmitter) {
        super('jellyfin', name, config, internal, emitter);
        this.canPoll = true;
        this.multiPlatform = true;
        this.requiresAuth = true;
        this.deviceId = `${name}-ms${internal.version}-${truncateStringToLength(10, '')(hashObject(config))}`;

        this.client = new Jellyfin({
            clientInfo: {
                name: 'Multi-Scrobbler',
                version: internal.version
            },
            deviceInfo: {
                name: `MS - ${name}`,
                id: this.deviceId
            }
        });

        this.uniqueDropReasons = new FixedSizeList<string>(100);
        this.mediaIdsSeen = new FixedSizeList<string>(100);
        this.mediaIdLibrary = new FixedSizeList<{id: string, libraryId: string | false}>(100);
    }

    protected async doBuildInitData(): Promise<true | string | undefined> {
        const {
            data: {
                user,
                password,
                apiKey,
                usersAllow = [user],
                usersBlock = [],
                devicesAllow = [],
                devicesBlock = [],
                librariesAllow = [],
                librariesBlock = [],
                additionalAllowedLibraryTypes = [],
                allowMediaTypes = [],
                allowUnknown
            } = {},
            options: {
                logFilterFailure = (isDebugMode() ? 'debug' : 'warn')
            } = {}
        } = this.config;

        if((password === undefined || password.trim() === '') && (apiKey === undefined || apiKey.trim() === '')) {
            throw new Error(`Either 'password' or 'apiKey' must be specified in config data`);
        }

        if (logFilterFailure !== false && !['debug', 'warn'].includes(logFilterFailure)) {
            this.logger.warn(`logFilterFailure value of '${logFilterFailure.toString()}' is NOT VALID. Logging will not occur if filters fail. You should fix this.`);
        } else {
            this.logFilterFailure = logFilterFailure;
        }

        if(usersAllow === true) {
            this.usersAllow = [];
        } else {
            const ua = parseArrayFromMaybeString(usersAllow as string | string[], {lower: true});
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
        this.allowedLibraryTypes = Array.from(new Set(['music', ...parseArrayFromMaybeString(additionalAllowedLibraryTypes, {lower: true})])) as CollectionType[];
        const mt = parseArrayFromMaybeString(allowMediaTypes, {lower: true});
        if(mt.length > 0) {
            this.allowedMediaTypes = [];
            for(const a of allowMediaTypes) {
                try {
                    this.allowedMediaTypes.push(stringToMediaType(a));
                } catch (e) {
                    throw e;
                }
            }
        }
        if(allowUnknown !== undefined) {
            this.logger.warn('allowUnknown is deprecated! use allowMediaTypes (`JELLYFIN_MEDIATYPES_ALLOW`) instead.');
            if(mt.length > 0) {
                this.logger.warn('allowUnknown and allowMediaTypes are both set. Ignoring allowUnknown.')
            } else if(allowUnknown === true) {
                this.allowedMediaTypes.push(MediaType.Unknown);
            }
        }

        return true;
    }

    protected buildWSClient(url: string, token: string) {
        this.wsClient = new WS(`ws://${url}/socket?api_key=${token}&deviceId=${Buffer.from(this.deviceId).toString('base64')}`, {
            automaticOpen: false,
            retry: {
                retries: 0
            }
        });
        this.wsClient.addEventListener('close', (e) => {
            this.logger.warn({labels: 'WS'}, `Connection was closed: ${e.code} => ${e.reason}`);
        });
        this.wsClient.addEventListener('open', (e) => {
            this.logger.verbose({labels: 'WS'}, `Connection was established.`);
        });
        this.wsClient.addEventListener('message', (e) => {
            this.logger.debug({labels: 'WS'}, e.data);
        });
    }

    protected async doCheckConnection(): Promise<true | string | undefined> {
        try {
            const servers = await this.client.discovery.getRecommendedServerCandidates(this.config.data.url);
            if(servers.length === 0) {
                throw new Error(`No servers were parseable from the given Jellyfin URL ${this.config.data.url}`);
            }
            const best = this.client.discovery.findBestServer(servers);
            if(best === undefined) {
                for(const s of servers) {
                    const sysError = s.issues.find(x => x instanceof SystemInfoIssue);
                    if(sysError !== undefined) {
                        this.logger.warn(new Error(`Server ${s.address} failed to communicate or something went wrong (SystemInfoIssue)`, {cause: sysError.error}));
                    } else {
                        for(const i of s.issues) {
                            this.logger.warn(`Server ${s.address} has an issue (${i.constructor.name})`)
                        }
                    }
                }
                throw new Error('Unable to determine a valid Server to connect to. See warnings above.');
            }
            this.api = this.client.createApi(best.address);
            this.imageApi = getImageApi(this.api);
            this.address = best.address;
            const info = await getSystemApi(this.api).getPublicSystemInfo();
            return `Found Server ${info.data.ServerName} (${info.data.Version})`;
        } catch (e) {
            throw e;
        }
    }

    protected usesPasswordAuth = (): boolean => {
        const { password } = this.config.data;
        return password !== undefined && password.trim() !== '';
    }

    protected librariesHavePaths = (): boolean => this.libraries.some(x => x.paths.length > 0);

    /**
     * https://gist.github.com/nielsvanvelzen/ea047d9028f676185832e51ffaf12a6f
     * */
    protected doAuthentication = async (): Promise<boolean> => {
        const usePassword = this.usesPasswordAuth();
        try {
            if(usePassword) {
                const auth = await getAuthenticationApi(this.api).authenticateUserByName({authenticateUserByName: {Username: this.config.data.user, Pw: this.config.data.password}});
                if(auth.data.User === undefined || auth.data.User === null) {
                    this.api.update({accessToken: ''});
                    throw new Error('Authentication response did not include a User');
                }
                if(auth.data.AccessToken === undefined || auth.data.AccessToken === null || auth.data.AccessToken.trim() === '') {
                    this.api.update({accessToken: ''});
                    throw new Error('Authentication response did not include an AccessToken');
                }
                this.user = auth.data.User;
                this.logger.info(`Authenticated with user ${this.user.Name}`);

                // not in use for now
                //this.buildWSClient(this.address, token);
            } else {
                this.api.update({accessToken: this.config.data.apiKey});
                const users = await getUserApi(this.api).getUsers();
                const user = users.data.find(x => x.Name?.toLocaleLowerCase() === this.config.data.user.toLocaleLowerCase());
                if(user === undefined) {
                    throw new Error(`No user with name '${this.config.data.user}' exists on the server`);
                }
                this.user = user;
                this.logger.info(`Authenticated with API Key on behalf of user ${this.user.Name}`);
            }
            return true;
        } catch (e) {
            const status = axios.isAxiosError(e) ? (e.status ?? e.response?.status) : undefined;
            const unrecoverable = status !== undefined && [401,403].includes(status);
            throw new AuthError(`${usePassword ? 'User/Password' : 'API Key'} failed to authenticate`, {cause: e, unrecoverable});
        }
    }

    // protected getItemFromLibrary = async (id: string, virtualFolderId: string) => {
    //     const items = await getItemsApi(this.api).getItems({
    //         // NowPlayingItem.Id
    //         ids: [id], 
    //         // does not work, always returns item anyway
    //         parentId: virtualFolderId
    //     });
    // }

    protected buildLibraryInfoFromUserViews = async () => {
        try {
            const views = await getUserViewApi(this.api).getUserViews({userId: this.user?.Id, includeHidden: true});
            this.libraries = (views.data.Items ?? []).map(x => ({
                name: x.Name ?? '',
                id: x.Id,
                paths: [],
                collectionType: x.CollectionType ?? undefined
            }));
        } catch (e) {
            throw new Error('Unable to get server Libraries from user views', {cause: e});
        }
    }

    protected buildLibraryInfo = async () => {
        this.mediaIdLibrary.reset();

        if(this.usesPasswordAuth() && this.user?.Policy?.IsAdministrator !== true) {
            await this.buildLibraryInfoFromUserViews();
            return;
        }

        try {
            const virtualResp = await getLibraryStructureApi(this.api).getVirtualFolders();
            const folders = virtualResp.data as VirtualFolderInfo[];
            this.libraries = folders.map(x => ({
                name: x.Name ?? '',
                id: x.ItemId ?? undefined,
                paths: x.Locations ?? [],
                collectionType: x.CollectionType
            }));
        } catch (e) {
            const status = axios.isAxiosError(e) ? (e.status ?? e.response?.status) : undefined;
            if(status === 403) {
                this.logger.verbose('Server returned 403 for virtual folders; falling back to user views for library info');
                await this.buildLibraryInfoFromUserViews();
                return;
            }
            throw new Error('Unable to get server Libraries and paths', {cause: e});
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

    getValidLibraries = () => this.libraries.filter(x => x.collectionType !== undefined && this.allowedLibraryTypes.includes(x.collectionType))

    onPollPostAuthCheck = async () => {
        try {
            await this.buildLibraryInfo();
            return true;
        } catch (e) {
            this.logger.error(new Error('Cannot start polling because JF prerequisite data could not be built', {cause: e}));
            return false;
        }
    }

    isActivityValid = (state: PlayerStateDataMaybePlay, session: SessionInfoDto): boolean | string => {
        if(this.usersAllow.length > 0 && !this.usersAllow.includes(state.platformId[1].toLocaleLowerCase())) {
            return `'usersAllow does not include user ${state.platformId[1]}`;
        }
        if(this.usersBlock.length > 0 && this.usersBlock.includes(state.platformId[1].toLocaleLowerCase())) {
            return `'usersBlock includes user ${state.platformId[1]}`;
        }

        if(this.devicesAllow.length > 0 && !this.devicesAllow.some(x => state.platformId[0].toLocaleLowerCase().includes(x))) {
            return `'devicesAllow does not include a phrase found in ${state.platformId[0]}`;
        }
        if(this.devicesBlock.length > 0 && this.devicesBlock.some(x => state.platformId[0].toLocaleLowerCase().includes(x))) {
            return `'devicesBlock includes a phrase found in ${state.platformId[0]}`;
        }


        if(session.NowPlayingItem !== undefined) {
            if(this.libraries.length === 0) {
                return 'No libraries were found on the server';
            }

            const rawPath = session.NowPlayingItem.Path;
            const Path = rawPath !== undefined && rawPath !== null && rawPath.trim() !== '' ? rawPath : undefined;
            const Id = session.NowPlayingItem.Id;
            const hasLibraryPaths = this.librariesHavePaths();
            const libraryEntry = Id !== undefined ? this.mediaIdLibrary.data.find(x => x.id === Id) : undefined;
            const libraryId = libraryEntry?.libraryId;

            const matchesLibrary = (lib: JellyfinLibrary): boolean =>
                (Path !== undefined && lib.paths.some(p => Path.includes(p)))
                || (typeof libraryId === 'string' && lib.id !== undefined && lib.id === libraryId);

            const canMatchByPath = hasLibraryPaths && Path !== undefined;
            const canMatchById = typeof libraryId === 'string';

            if(!canMatchByPath && !canMatchById) {
                if(!hasLibraryPaths) {
                    if(libraryId === false) {
                        return 'No CollectionFolder (library) was found for media';
                    }
                    this.logger.warn(`No library entry found for ${Id ?? 'unknown media'}`);
                    return 'No CollectionFolder was fetched for media, cannot determine if it is in a valid library';
                }
                const allowedLibraries = this.getAllowedLibraries();
                if(allowedLibraries.length > 0) {
                    return 'media does not have a path, cannot be included in librariesAllow';
                }
                return 'media does not have a path, cannot be part of a valid library';
            }

            const allowedLibraries = this.getAllowedLibraries();
            if(allowedLibraries.length > 0 && !allowedLibraries.some(x => matchesLibrary(x))) {
                return `media not included in librariesAllow`;
            }

            if(allowedLibraries.length === 0) {
                const blockedLibraries = this.getBlockedLibraries();
                if(blockedLibraries.length > 0) {
                    const blockedLibrary = blockedLibraries.find(x => matchesLibrary(x));
                    if(blockedLibrary !== undefined) {
                        return `media included in librariesBlock '${blockedLibrary.name}'`;
                    }
                }

                if(!this.getValidLibraries().some(x => matchesLibrary(x))) {
                    return `media not included in a valid library`;
                }
            }
        }

        if(state.play !== undefined) {
            if(state.play.meta?.mediaType === undefined && !this.allowedMediaTypes.includes(MediaType.Unknown)) {
                return `media without a MediaType detected is not allowed (Unknown not included in allowMediaTypes)`;
            }
            if(!this.allowedMediaTypes.includes(state.play.meta.mediaType as MediaType)) {
                return `media detected as ${state.play.meta.mediaType} (MediaType) is not included in allowMediaTypes`;
            }
        }

        if(session.NowPlayingItem !== undefined) {
            if('ExtraType' in session.NowPlayingItem && session.NowPlayingItem.ExtraType === 'ThemeSong'/* 
                || play.data.track === 'theme' && 
                (play.data.artists === undefined || play.data.artists.length === 0) */) {
                    return `media detected as a ThemeSong (ExtraType) is not allowed`;
            }
            if(session.NowPlayingItem === undefined && !this.allowedMediaTypes.includes(MediaType.Unknown)) {
                return `media without a Type detected is not allowed (Unknown not included in allowMediaTypes)`;
            }
            if(!this.allowedMediaTypes.includes(session.NowPlayingItem.Type as MediaType)) {
                return `media detected as a ${session.NowPlayingItem.Type} (Type) is not allowed`;
            }
        }

        return true;
    }

    replaceUrlIfNeeded = (url: string): string => {
        if(
            this.config.data.frontendUrlOverride !== undefined &&
            this.config.data.frontendUrlOverride.length > 0 &&
            url !== undefined &&
            url.length > 0
        ) {
            return url.replace(this.config.data.url, this.config.data.frontendUrlOverride);
        }
        return url;
    }

    formatPlayObjAware(obj: BaseItemDto, options: FormatPlayObjectOptions = {}): PlayObject {
        const play = JellyfinApiSource.formatPlayObj(obj, options);

        const {
            ParentId,
            AlbumId,
            AlbumPrimaryImageTag,
            ServerId
        } = obj;


        if(typeof AlbumId === 'string' && AlbumPrimaryImageTag !== undefined) {
            play.data = withAlbumArt(play.data, this.replaceUrlIfNeeded(this.imageApi.getItemImageUrlById(AlbumId, undefined, {maxHeight: 500})));
        }
        if(typeof ParentId === 'string') {
            const u = joinedUrl(new URL(this.address), '/web/#/details')
            u.searchParams.append('id', ParentId);
            if(typeof ServerId === 'string') {
                u.searchParams.append('serviceId', ServerId);
            }
            play.meta.url = {
                ...(play.meta?.url || {}),
                web: this.replaceUrlIfNeeded(u.toString().replace('%23', '#'))
            }
        }

        return play;
    }

    static formatPlayObj(obj: BaseItemDto, options: FormatPlayObjectOptions = {}): PlayObject {

        const {
            Album,
            AlbumId,
            AlbumArtist,
            AlbumArtists,
            Artists,
            ArtistItems,
            Id,
            MediaType: md, // should be MediaType.Audio
            Name, // track title
            ServerId,
            RunTimeTicks,
            Type, // should be BaseItemKind.Audio
            UserData,
            ProviderIds
        } = obj;

        const {
            MusicBrainzAlbum,
            MusicBrainzTrack,
            MusicBrainzRecording,
            MusicBrainzArtist,
            MusicBrainzAlbumArtist
        } = ProviderIds ?? {};

        // artists may be strings or objects with (differently cased) name/id props
        const toCredits = (list: unknown[] | null | undefined): Credit[] => (list ?? [])
            .map(x => nameToCredit(typeof x === 'string' ? x : (noCasePropObj(x as object) as {name?: string}).name))
            .filter((x): x is Credit => x !== undefined);

        let normalizedArtists: Credit[] = [];
        if((Artists ?? []).length > 0) {
            normalizedArtists = toCredits(Artists);
        } else if((ArtistItems ?? []).length > 0) {
            normalizedArtists = toCredits(ArtistItems);
        }
        // jellyfin only gives us one artist mbid so we only know which artist it belongs to if there is only one artist
        const playArtists = creditsWithIds(normalizedArtists, typeof MusicBrainzArtist === 'string' ? [MusicBrainzArtist] : undefined, 'musicbrainz', 'artist');
        let normalizedAlbumArtists = toCredits(AlbumArtists);
        if(typeof AlbumArtist === 'string') {
            normalizedAlbumArtists.push({name: AlbumArtist});
            normalizedAlbumArtists = namesToCredits(Array.from(new Set(creditsToNames(normalizedAlbumArtists))));
        }
        const playAlbumArtists = creditsWithIds(normalizedAlbumArtists, typeof MusicBrainzAlbumArtist === 'string' ? [MusicBrainzAlbumArtist] : undefined, 'musicbrainz', 'artist');

        const play: PlayObjectMinimal = {
            data: {
                artists: playArtists,
                album: nameToCredit(Album, mbMeta(MusicBrainzAlbum, 'release')),
                // jellyfin can return both the Track MBID and Recording MBID
                // https://github.com/jellyfin/jellyfin/blob/0a0aaefad55ed16f88d3a3d61549331342e52377/MediaBrowser.Providers/MediaInfo/AudioFileProber.cs#L421
                track: nameToCredit(Name, mbMeta(MusicBrainzTrack, 'track'), mbMeta(MusicBrainzRecording, 'recording')),
                albumArtists: playAlbumArtists,
                playDate: UserData !== undefined ? dayjs(UserData.LastPlayedDate) : undefined,
                duration: typeof RunTimeTicks === 'number' ? ticksToSeconds(RunTimeTicks) : undefined
            },
            meta: {
                trackId: Id,
                server: ServerId ?? undefined,
                mediaType: md,
                source: 'Jellyfin',
            }
        }
        return baseFormatPlayObj(obj,play);
    }

    getRecentlyPlayed = async (options = {}) => {

        // for potential future use with offline scrobbling?
        //const activities = await getActivityLogApi(this.api).getLogEntries({hasUserId: true, minDate: dayjs().subtract(1, 'day').toISOString()});
        //const items = await getItemsApi(this.api).getItems({ids: ['ID']});
        //const userData = await getItemsApi(this.api).getItemUserData({itemId: 'ID', userId: this.user.Id});

        const sessions = await getSessionApi(this.api).getSessions();
        const nonMSSessions = sessions.data
        .filter(x => x.DeviceId !== this.deviceId)
        .map(x => [this.sessionToPlayerState(x), x] as [PlayerStateDataMaybePlay, SessionInfoDto])
        .filter((x: [PlayerStateDataMaybePlay, SessionInfoDto]) => {
            return x[0].play !== undefined
            || this.hasPlayer(x[0]);
        }) as [PlayerStateDataMaybePlay, SessionInfoDto][];
        const validSessions: PlayerStateDataMaybePlay[] = [];
        const hasLibraryPaths = this.librariesHavePaths();
        const hasLibraryIds = this.libraries.some(x => x.id !== undefined);
        const isNonAdminPassword = this.usesPasswordAuth() && this.user?.Policy?.IsAdministrator !== true;

        for(const sessionData of nonMSSessions) {
            const nowPlaying = sessionData[1].NowPlayingItem;
            const itemId = nowPlaying?.Id;
            const rawPath = nowPlaying?.Path;
            const hasPath = rawPath !== undefined && rawPath !== null && rawPath.trim() !== '';
            const needsLibraryLookup = itemId !== undefined
                && hasLibraryIds
                && (!hasLibraryPaths || !hasPath);

            if(needsLibraryLookup && this.mediaIdLibrary.data.find(x => x.id === itemId) === undefined) {
                try {
                    const ancestorUserId = isNonAdminPassword
                        ? (this.user?.Id ?? sessionData[1].UserId)
                        : (sessionData[1].UserId ?? this.user?.Id);
                    const ancestors = await getLibraryApi(this.api).getAncestors({
                        itemId,
                        userId: ancestorUserId
                    });
                    const folder = (ancestors.data ?? []).find(x => x.Type === BaseItemKind.CollectionFolder);
                    this.mediaIdLibrary.add({
                        id: itemId,
                        libraryId: folder?.Id ?? false
                    });
                } catch (e) {
                    this.logger.warn(new Error(`Unable to get library ancestors for media ${itemId}`, {cause: e}));
                }
            }

            const validPlay = this.isActivityValid(sessionData[0], sessionData[1]);
            if(validPlay === true) {
                if(isDebugMode()) {
                    const stateIdentifyingInfo: string = genGroupIdStr(getPlatformIdFromData(sessionData[0]));
                    this.logger.trace(`${stateIdentifyingInfo} => Activity Date ${sessionData[1].LastActivityDate} | Playback Checkin: ${sessionData[1].LastPlaybackCheckIn} `)
                }
                validSessions.push(sessionData[0]);
            } else if(this.logFilterFailure !== false) {
                let stateIdentifyingInfo: string = genGroupIdStr(getPlatformIdFromData(sessionData[0]));
                if(sessionData[0].play !== undefined) {
                    stateIdentifyingInfo = buildTrackString(sessionData[0].play, {include: ['artist', 'track', 'platform']});
                }
                const dropReason = `Player State for  -> ${stateIdentifyingInfo} <-- is being dropped because ${validPlay}`;
                if(!this.uniqueDropReasons.data.some(x => x === dropReason)) {
                    this.logger[this.logFilterFailure](dropReason);
                    this.uniqueDropReasons.add(dropReason);
                }
                this.logger[this.logFilterFailure](dropReason);
            }
        }
        return await this.processRecentPlays(validSessions);
    }

    sessionToPlayerState = (obj: SessionInfoDto): PlayerStateDataMaybePlay => {

        const {
            UserName,
            UserId,
            NowPlayingItem,
            DeviceId,
            DeviceName,
            Client,
            LastActivityDate,
            LastPlaybackCheckIn,
            PlayState: {
                PositionTicks,
                IsPaused,
                CanSeek
            }
        } = obj as SessionInfoDto & Required<Pick<SessionInfoDto, 'PlayState'>>;

        const msDeviceId = combinePartsToString([shortDeviceId(DeviceId), DeviceName, Client]);
        // sometimes, immediately after a track change on the player, PlayState indicates it is NOT paused but
        // does not return PositionTicks
        const playerPosition = typeof PositionTicks === 'number' ? ticksToSeconds(PositionTicks) : undefined; // dayjs.duration(PositionTicks / 1000, 'ms').asSeconds() : undefined;

        let play: PlayObject | undefined;
        if(NowPlayingItem !== undefined) {
            const sessionPlay = this.formatPlayObjAware(NowPlayingItem);
            play = {
                data: {
                    ...sessionPlay.data
                },
                meta: {
                    ...sessionPlay.meta,
                    user: UserName ?? UserId,
                    deviceId: msDeviceId,
                    trackProgressPosition: playerPosition,
                    //lastActivityDate: LastActivityDate,
                    //lastPlaybackCheckin: LastPlaybackCheckIn
                }
            }

            const itemId = NowPlayingItem.Id;
            if(this.config.options?.logPayload && itemId !== undefined && !this.mediaIdsSeen.data.includes(itemId)) {
                this.logger.debug(`First time seeing media ${itemId} on ${msDeviceId} (play position ${playerPosition}) => ${JSON.stringify(NowPlayingItem)}`);
                this.mediaIdsSeen.add(itemId);
            }
        }

        let reportedStatus = REPORTED_PLAYER_STATUSES.stopped;
        if(NowPlayingItem !== undefined) {
            reportedStatus = IsPaused ? REPORTED_PLAYER_STATUSES.paused : REPORTED_PLAYER_STATUSES.playing;
        }

        const sessionUpdatedAt = LastActivityDate !== undefined ? dayjs(LastActivityDate) : undefined;

        return {
            platformId: [msDeviceId ?? NO_DEVICE, (UserName ?? UserId ?? NO_USER)],
            play,
            status: reportedStatus,
            position: playerPosition,
            stateUpdatedAt: sessionUpdatedAt,
            playUpdatedAt: sessionUpdatedAt
            //timestamp: LastActivityDate !== undefined ? dayjs(LastActivityDate) : undefined
        }
    }

}

/**
 * https://github.com/jellyfin/jellyfin-web/pull/1866/files#diff-08dcbf5550945f2ee7ace7c72d8b367bbeb77f23b4610b450e1b7decb0fc9363
* */
const ticksToSeconds = (ticks: number) => {
    if (typeof ticks === 'number') {
        return ticks / 10000000;
    } else {
        return ticks; // Undefined or not a number.
    }
}

/**
 * https://github.com/jellyfin/jellyfin-web/pull/1866/files#diff-08dcbf5550945f2ee7ace7c72d8b367bbeb77f23b4610b450e1b7decb0fc9363
 * */
const ticksToMs = (ticks: number) => {
    if (typeof ticks === 'number') {
        return ticks / 10000;
    } else {
        return ticks; // Undefined or not a number.
    }
}

const stringToMediaType = (str: string): MediaType => {
    switch(str.trim().toLocaleLowerCase()) {
        case 'unknown':
            return MediaType.Unknown;
        case 'video':
        case 'videos':
            return MediaType.Video;
        case 'audio':
        case 'music':
            return MediaType.Audio;
        case 'photo':
        case 'photos':
            return MediaType.Photo;
        case 'book':
        case 'books':
            return MediaType.Book;
        case 'musicvideo':
        case 'musicvideos':
            return 'MusicVideo' as MediaType;
        default:
            throw new Error(`Not a valid MediaType: ${str}`);
    }
}