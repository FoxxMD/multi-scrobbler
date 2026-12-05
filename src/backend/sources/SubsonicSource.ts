import * as crypto from 'crypto';
import dayjs, { type Dayjs } from "dayjs";
import isSameOrAfter from "dayjs/plugin/isSameOrAfter.js";
import type EventEmitter from "events";
import type { Request } from 'superagent';
import request from 'superagent';
import { COMPONENT_AUTH_TYPE, NO_DEVICE, REPORTED_PLAYER_STATUSES } from "../../core/Atomic.ts";
import type { PlayObject, PlayObjectMinimal } from "../../core/PlaySchema.ts";
import { isNodeNetworkException } from "../common/errors/NodeErrors.ts";
import { UpstreamError } from "../common/errors/UpstreamError.ts";
import { DEFAULT_RETRY_MULTIPLIER, type FormatPlayObjectOptions, type InternalConfig, type PlayerStateDataMaybePlay } from "../common/infrastructure/Atomic.ts";
import type {ComponentAuthType, PlayPlatformId} from '../../core/Atomic.ts';
import type {SubSonicSourceConfig} from "../common/infrastructure/config/source/subsonic.ts";
import { getSubsonicResponse, type EntryData, type OpenSubsonicExtensionsResponse, type SubsonicNowPlayingResponse, type SubsonicGetSongResponse, type SubsonicResponse, type SubsonicResponseCommon } from "../common/vendor/subsonic/interfaces.ts";
import { removeDuplicates } from "../utils.ts";
import { findCauseByFunc } from "../utils/ErrorUtils.ts";
import type {RecentlyPlayedOptions} from "./AbstractSource.ts";
import { MemoryPositionalSource } from "./MemoryPositionalSource.ts";
import { SubsonicPlayerState } from './PlayerState/SubsonicPlayerState.ts';
import type {PlayerStateOptions} from './PlayerState/AbstractPlayerState.ts';
import type {Logger} from '@foxxmd/logging';
import { baseFormatPlayObj } from '../utils/PlayTransformUtils.ts';
import { noRetryOnUpstreamError, tryApiCall } from '../utils/RequestUtils.ts';
import { nameToCredit, creditsToNames, withImage } from "../../core/MusicMetadata.ts";
import { timeToHumanTimestamp, todayAwareFormat } from '../../core/TimeUtils.ts';
import type { SubsonicSourceApiJson } from '../../core/Api.ts';
import { isSuperAgentResponseError } from '../common/errors/ErrorUtils.ts';
import { AuthError } from '../common/errors/MSErrors.ts';

dayjs.extend(isSameOrAfter);

interface SourceIdentifierData {
    /** Subsonic Version */
    version?: string,
    /** Media Player name */
    type?: string,
    /** Media Player version */
    serverVersion?: string,
    openSubsonic?: boolean
}

export class SubsonicSource extends MemoryPositionalSource {

    requiresAuth = true;
    override authType: ComponentAuthType = COMPONENT_AUTH_TYPE.unattended;

    multiPlatform: boolean = true;

    declare config: SubSonicSourceConfig;

    usersAllow: string[] = [];

    sourceData: SourceIdentifierData = {};

    playbackReportSupported = false;

    protected songArtistsCache = new Map<string, Pick<EntryData, 'artists' | 'albumArtists' | 'coverArt'>>();

    constructor(name: any, config: SubSonicSourceConfig, internal: InternalConfig, emitter: EventEmitter) {
        const {
            data: {
                ...restData
            } = {}
        } = config;
        const subsonicConfig = {...config, data: {...restData}};
        super('subsonic', name, subsonicConfig, internal,emitter);

        this.canPoll = true;
    }

    static formatPlayObj(obj: EntryData, options: FormatPlayObjectOptions & { sourceData?: SourceIdentifierData, baseUrl?: string } = {}): PlayerStateDataMaybePlay {
        const {
            newFromSource = false,
            baseUrl,
            sourceData: {
                version,
                type,
                serverVersion,
                openSubsonic
            } = {},
        } = options;
        const {
            id,
            title,
            album,
            artist,
            duration, // seconds
            minutesAgo,
            playerId,
            username,
            state,
            positionMs,
            artists: artistsMulti = [],
            albumArtists = [],
            coverArt
        } = obj;

        // prefer the structured artist lists (Navidrome/OpenSubsonic), otherwise `artist` is all artists combined in one string
        const artistNames = artistsMulti.map(x => x.name).filter(x => x !== undefined && x !== '');
        const albumArtistNames = albumArtists.map(x => x.name).filter(x => x !== undefined && x !== '');
        // getCoverArt requires authentication so the url is stored without credentials
        const coverUrl = coverArt !== undefined && baseUrl !== undefined ? `${baseUrl}/rest/getCoverArt?id=${encodeURIComponent(coverArt)}` : undefined;

        const position = positionMs !== undefined ? positionMs / 1000 : undefined;
        const deviceId = playerId === undefined || playerId === null ? undefined : String(playerId);

        const play: PlayObjectMinimal = {
            data: {
                artists: (artistNames.length > 0 ? artistNames : [artist]).map(x => nameToCredit(x)),
                ...(albumArtistNames.length > 0 ? {albumArtists: albumArtistNames.map(x => nameToCredit(x))} : {}),
                album: withImage(nameToCredit(album), coverUrl),
                track: nameToCredit(title),
                duration,
                // subsonic doesn't return an exact datetime, only how many whole minutes ago it was played
                // so we need to force the time to be 0 seconds always so that when we compare against scrobbles from client the time isn't off
                playDate: minutesAgo === 0 ? dayjs().startOf('minute') : dayjs().startOf('minute').subtract(minutesAgo, 'minute'),
            },

            meta: {
                source: 'Subsonic',
                trackId: id,
                newFromSource,
                user: username,
                deviceId,
                mediaPlayerName: type ?? `${openSubsonic ? 'Open ' : ''}Subsonic`,
                mediaPlayerVersion: type !== undefined && serverVersion !== undefined ? serverVersion : version,
                ...(position === undefined ? {} : {trackProgressPosition: position})
            }
        }
        const status = subsonicPlaybackStateToReportedStatus(state);

        return {
            platformId: [deviceId ?? NO_DEVICE, username],
            play: baseFormatPlayObj(obj, play),
            ...(status === undefined ? {} : {status}),
            ...(position === undefined ? {} : {position})
        };
    }

    doCallApi = async <T extends SubsonicResponseCommon = SubsonicResponseCommon>(req: Request, retries = 0): Promise<T> => {
        const {
            data: {
                user,
                password
            } = {},
            options: {
                maxRequestRetries = 1,
                retryMultiplier = DEFAULT_RETRY_MULTIPLIER
            } = {},
        } = this.config;

        if(user === undefined || password === undefined) {
            throw new Error(`'user' and 'password' must be defined in config data`);
        }

        const queryOpts: Record<string, string> = {
            u: user,
            v: '1.15.0',
            c: `multi-scrobbler - ${this.name}`,
            f: 'json'
        };
        if((this.config?.data?.legacyAuthentication ?? false)) {
            //queryOpts.p = password;
            queryOpts.p = `enc:${Buffer.from(password).toString('hex')}`
        } else {
            const salt = crypto.randomBytes(10).toString('hex');
            const hash = crypto.createHash('md5').update(`${password}${salt}`).digest('hex')
            queryOpts.t = hash;
            queryOpts.s = salt;
        }

        req.query(queryOpts);

        if((this.config?.data?.ignoreTlsErrors ?? false)) {
            req.disableTLSCerts();
        }

        try {
            const resp = await req as SubsonicResponse;

            let errorTxt: string | undefined;

            const {
                body,
                status: httpStatus,
                text,
                headers: {
                    ['content-type']: ct = undefined,
                } = {}
            } = resp;

            if(ct === undefined || !ct.includes('json')) {
                errorTxt = `Subsonic Server response (${httpStatus}) was unexpected. Expected content-type to be json but found '${ct}`;
            } else if(Object.keys(body).length === 0) {
                errorTxt = `Subsonic Server response (${httpStatus}) was unexpected. Body is empty.`;
            }
            if(errorTxt !== undefined && text !== undefined) {
                errorTxt = `${errorTxt} | Text Response Sample: ${text.substring(0, 500)}`;
            }
            if(errorTxt !== undefined) {
                throw new UpstreamError(errorTxt, {showStopper: true});
            }

            const {
                "subsonic-response": {
                    status,
                },
                "subsonic-response": ssResp
            } = body;

            if (status === 'failed') {
                const uError = new UpstreamError(`Subsonic API returned an error => ${parseApiResponseErrorToThrowable(resp)}`, {response: resp});
                if(uError.message.includes('Subsonic Api Response => (41)')) {
                    const tokenError = 'This server does not support token-based authentication and must use the legacy authentication approach with sends your password in CLEAR TEXT.';
                    if(this.config.data.legacyAuthentication !== undefined) {
                        if(this.config.data.legacyAuthentication === true) {
                            this.logger.error(`${tokenError} MS has already tried to use legacy authentication but it has failed. There is likely a different reason the server is rejecting authentication.`);
                        } else {
                            this.logger.error(`${tokenError} Your config settings do not allow legacy authentication to be used.`);
                        }
                        uError.showStopper = true;
                        throw uError;
                    } else {
                        this.config.data.legacyAuthentication = true;
                        throw new UpstreamError(`${tokenError} MS will attempt to use legacy authentication since 'legacyAuthentication' is not explicitly defined (or disabled) in config.`, {cause: uError, showStopper: false});
                    }
                } else {
                    throw uError;
                }
            }

            // @ts-expect-error it is assignable to T idk
            return ssResp;
        } catch (e: any) {
            if(e instanceof UpstreamError) {
                throw e;
            }

            if(e.message.includes('self-signed certificate')) {
                throw new UpstreamError(`Subsonic server uses self-signed certs which MS does not allow by default. This error can be ignored by setting 'ignoreTlsErrors: true' in config. WARNING this can result in cleartext communication which is insecure.`, {cause: e, showStopper: true});
            }

            throw new UpstreamError('Subsonic server response was unexpected', {cause: e});
        }
    }

    callApi = async <T extends SubsonicResponseCommon = SubsonicResponseCommon>(reqFunc: () => Request): Promise<T> => {
        try {
            return await tryApiCall(() => this.doCallApi(reqFunc()), {
                ...this.config.options,
                logger: this.logger,
                shouldRetry: noRetryOnUpstreamError
            }) as T;
        } catch (e) {
            throw e;
        }
    }

    protected async doBuildInitData(): Promise<true | string | undefined> {
        const {data: {user, password, url} = {}} = this.config;

        if (user === undefined) {
            throw new Error(`Cannot setup Subsonic source, 'user' is not defined`);
        }
        if (password === undefined) {
            throw new Error(`Cannot setup Subsonic source, 'password' is not defined`);
        }
        if (url === undefined) {
            throw new Error(`Cannot setup Subsonic source, 'url' is not defined`);
        }

        let usersAllowVal = this.config.data.usersAllow;
        if(usersAllowVal !== undefined && usersAllowVal !== null) {
            if(!Array.isArray(usersAllowVal)) {
                usersAllowVal = [usersAllowVal];
            }
            if(usersAllowVal.filter(x => x.toString().trim() !== '').length > 0) {
                this.usersAllow = usersAllowVal.map(x => x.toString().trim());
            }
        }

        if(this.usersAllow.length === 0) {
            this.logger.verbose('Will monitor plays by all users');
        } else {
            this.logger.verbose(`Will only monitor plays for the following users: ${this.usersAllow.join(', ')}`);
        }

        return true;
    }

    protected async doCheckConnection(): Promise<true | string | undefined> {
        const {url} = this.config.data;
        try {
            const resp = await this.callApi(() => request.get(`${url}/rest/ping`));
            this.sourceData = resp as SourceIdentifierData;
            this.logger.info(`Subsonic Server reachable: ${identifiersFromResponse(resp)}`);
            await this.discoverPlaybackReportSupport();
            return true;
        } catch (e: any) {

            const subResponseError = getSubsonicResponseFromError(e);
            const resp = subResponseError?.response !== undefined ? getSubsonicResponse(subResponseError.response) : undefined;
            if(resp !== undefined) {
                this.logger.info(`Subsonic Server reachable: ${identifiersFromResponse(resp)}`);
                this.sourceData = resp as SourceIdentifierData;
                await this.discoverPlaybackReportSupport();
                return true;
            }

            if(e instanceof UpstreamError) {
                throw e;
            } else if(isNodeNetworkException(e)) {
                throw new UpstreamError('Could not communicate with Subsonic server', {cause: e});
            } else if(e.status >= 500) {
                throw new UpstreamError('Subsonic server returning an unexpected response', {cause: e})
            } else {
                throw new Error('Unexpected error occurred', {cause: e})
            }
        }
    }

    private async discoverPlaybackReportSupport() {
        const {url} = this.config.data;
        this.playbackReportSupported = false;
        try {
            const {openSubsonicExtensions} = await this.callApi<OpenSubsonicExtensionsResponse>(() => request.get(`${url}/rest/getOpenSubsonicExtensions`));
            this.playbackReportSupported = openSubsonicExtensions.some(({name}) => name === 'playbackReport');
            this.logger.info(`OpenSubsonic Playback Report support: ${this.playbackReportSupported ? 'available' : 'unavailable'}`);
        } catch (e) {
            this.logger.info({error: e}, 'Could not determine OpenSubsonic Playback Report support');
        }
    }

    protected filterExpiredNowPlaying(states: PlayerStateDataMaybePlay[]): PlayerStateDataMaybePlay[]{
        if(this.config.data.detectStaleNowPlayingFromMinutesAgo === false){
            return states;
        }

        return states.filter(state => {
            // Playback reports are more accurate than the minute-granularity fallback.
            if (state.position !== undefined || state.status !== undefined || state.play === undefined) {
                return true;
            }
            const {play} = state;
            const {artists = [], duration, playDate, track} = play.data;
            if (duration === undefined || playDate === undefined) {
                return true;
            }
            if (!isSubsonicNowPlayingExpired(play)) {
                return true;
            }
            const tolerance = getSubsonicNowPlayingTolerance(duration);
            const expiresAt = playDate.add(duration + tolerance, 'second');
            this.logger.trace(`Ignoring Subsonic now-playing entry as inactive: '${creditsToNames(artists).join(', ')} - ${track?.name}'. Estimated start: ${todayAwareFormat(playDate)}; track duration: ${timeToHumanTimestamp(duration * 1000)}. The entry expired at ${todayAwareFormat(expiresAt)}.`);
            return false;
        });
    }

    doAuthentication = async () => {
        const {url} = this.config.data;
        try {
            await this.callApi(() => request.get(`${url}/rest/ping`));
            this.logger.info('Subsonic API Status: ok');
            return true;
        } catch (e) {
            const superagentError = findCauseByFunc<request.ResponseError>(e, (ee) => isSuperAgentResponseError(ee));
            throw new AuthError('Failed to authenticate', {cause: e, unrecoverable: superagentError?.status !== undefined && [403,401].includes(superagentError.status)})
        }
    }

    getRecentlyPlayed = async (options: RecentlyPlayedOptions = {}) => {
        const {formatted = false} = options;
        const {url} = this.config.data;
        const resp = await this.callApi<SubsonicNowPlayingResponse>(() => request.get(`${url}/rest/getNowPlaying`));
        const {
            nowPlaying: {
                entry = []
            } = {}
        } = resp;
        const enriched = await Promise.all(entry.map(x => this.enrichEntry(x)));
        const states = enriched.map(x => {
            if (this.playbackReportSupported && x.state === undefined && x.positionMs === undefined) {
                this.logger.debug({entry: x}, 'Playback Report support was advertised by the server but a now-playing entry contained no playback report fields. This is likely caused by the client used for playback not reporting playback information to the server.');
            }
            return SubsonicSource.formatPlayObj(x, {sourceData: this.sourceData, baseUrl: url});
        });
        // Some servers continue reporting the same song as playing after playback stops. Ignore it so it cannot be treated as a new repeat session.
        const active = this.filterExpiredNowPlaying(states);
        // sometimes subsonic sources will return the same track as being played twice on the same player, need to remove this so we don't duplicate plays
        const dedupedPlays = removeDuplicates(active.flatMap(({play}) => play === undefined ? [] : [play]));
        const deduped = active.filter(({play}) => play === undefined || dedupedPlays.includes(play));
        const allowedUsers = this.usersAllow.map(x => x.toLocaleLowerCase());
        const userFiltered = allowedUsers.length === 0 ? deduped : deduped.filter(state => {
            const user = state.play?.meta.user;
            return user === undefined || allowedUsers.includes(user.toLocaleLowerCase());
        });
        return await this.processRecentPlays(userFiltered);
    }

    /**
     * Older OpenSubsonic servers omit `artists`/`albumArtists` from getNowPlaying but include them in getSong.
     * Plain Subsonic only has the combined `artist` string so there is nothing more to find.
     */
    private async enrichEntry(entry: EntryData): Promise<EntryData> {
        if (entry.artists !== undefined || !this.sourceData.openSubsonic) {
            return entry;
        }
        let extra = this.songArtistsCache.get(entry.id);
        if (extra === undefined) {
            try {
                const {url} = this.config.data;
                const {song} = await this.callApi<SubsonicGetSongResponse>(() => request.get(`${url}/rest/getSong`).query({id: entry.id}));
                extra = {artists: song.artists, albumArtists: song.albumArtists, coverArt: song.coverArt};
            } catch (e) {
                this.logger.debug({error: e}, `Could not get full track info for ${entry.id}, using combined artist string`);
                extra = {};
            }
            if (this.songArtistsCache.size >= 100) {
                this.songArtistsCache.delete(this.songArtistsCache.keys().next().value!);
            }
            this.songArtistsCache.set(entry.id, extra);
        }
        return {...entry, artists: extra.artists, albumArtists: extra.albumArtists, coverArt: entry.coverArt ?? extra.coverArt};
    }

    getNewPlayer = (logger: Logger, id: PlayPlatformId, opts: PlayerStateOptions) => new SubsonicPlayerState(logger, id, opts);

    public getApiData(): SubsonicSourceApiJson {
        return {
            ...super.getApiData(),
            playbackReporting: this.playbackReportSupported
        }
    }
}

const subsonicPlaybackStateToReportedStatus = (state: string | undefined) => {
    switch (state) {
        case 'playing':
            return REPORTED_PLAYER_STATUSES.playing;
        case 'paused':
            return REPORTED_PLAYER_STATUSES.paused;
        case 'stopped':
            return REPORTED_PLAYER_STATUSES.stopped;
        case undefined:
            return undefined;
        default:
            return REPORTED_PLAYER_STATUSES.unknown;
    }
};

export const getSubsonicResponseFromError = (error: unknown): UpstreamError | undefined => findCauseByFunc(error, (err) => {
        if(err instanceof UpstreamError && err.response !== undefined) {
            return getSubsonicResponse(err.response) !== undefined;
        }
        return false;
    }) as UpstreamError | undefined

export const parseApiResponseErrorToThrowable = (resp: SubsonicResponse) => {
    const {
        status,
        text,
        body: {
            "subsonic-response": {
                status: ssStatus,
                version,
                type,
                serverVersion,
                error: {
                    code,
                    message: ssMessage,
                } = {},
            } = {},
            "subsonic-response": ssResp = {}
        } = {},
        body = {},
    } = resp;
    if(Object.keys(ssResp).length > 0) {
        return `(${identifiersFromResponse((body as any)['subsonic-response'])}) Subsonic Api Response => (${code}) ${ssStatus}: ${ssMessage}`;
    }
    if(Object.keys(body).length > 0) {
        return `Subsonic Server Response => (${status}) ${JSON.stringify(body)}`;
    }
    if(text !== undefined && text.trim() !== '') {
        return `Subsonic Server Response => (${status}) ${text.substring(0, 100)}`;
    }
    return `Subsonic Server HTTP Response ${status} (no response content)`;
}

export const identifiersFromResponse = (data: SubsonicResponseCommon) => {
    const {
        version,
        type,
        serverVersion,
    } = data;
    const identifiers = [];
    if(type !== undefined) {
        identifiers.push(type);
    }
    if(version !== undefined) {
        identifiers.push(`v${version}`);
    }
    if(serverVersion !== undefined) {
        identifiers.push(`server v${serverVersion}`);
    }
    if(identifiers.length === 0) {
        return 'No Server Identifiers';
    }
    return identifiers.join(' | ');
}

export const isSubsonicNowPlayingExpired = (play: PlayObject, now: Dayjs = dayjs()): boolean => {
    const {duration, playDate} = play.data;
    if (duration === undefined || duration <= 0 || playDate === undefined) {
        return false;
    }
    const tolerance = getSubsonicNowPlayingTolerance(duration);
    return now.isAfter(playDate.add(duration + tolerance, 'second'));
}

/**
 * Subsonic only reports the track start in whole minutes. Allow for that lost precision before treating a lingering now-playing row as stale.
 */
const getSubsonicNowPlayingTolerance = (duration: number): number => {
    const nowPlayingMinToleranceTimeSeconds = 60;
    return nowPlayingMinToleranceTimeSeconds + (duration * 0.05)
};
