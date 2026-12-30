import type EventEmitter from "events";
import type { ComponentAuthType, URLData } from "../../core/Atomic.ts";
import type { PlayObject } from "../../core/PlaySchema.ts";
import { truncateStringToLength } from "../../core/StringUtils.ts";
import {
    asPlayerStateDataMaybePlay,
    type InternalConfig,
    type PlayerStateDataMaybePlay} from "../common/infrastructure/Atomic.ts";
import { COMPONENT_AUTH_TYPE, NO_DEVICE, REPORTED_PLAYER_STATUSES } from '../../core/Atomic.ts';
import { getFirstNonEmptyString, isDebugMode, } from "../utils.ts";
import { buildStatePlayerPlayIdententifyingInfo, hashObject, parseArrayFromMaybeString } from "../utils/StringUtils.ts";
import type {PlexApiSourceConfig} from "../common/infrastructure/config/source/plex.ts";
import { isPortReachable, normalizeWebAddress } from '../utils/NetworkUtils.ts';
import type { Readable } from 'node:stream';
import type { PlayerTracker } from './PlayerTracker/PlayerTracker.ts';
import type { SourceProfile } from '../../core/PlayerTrackerSchema.ts';
import { MemoryPositionalSource } from './MemoryPositionalSource.ts';
import { FixedSizeList } from 'fixed-size-list';
import { baseFormatPlayObj } from "../utils/PlayTransformUtils.ts";
import { AuthError } from "../common/errors/MSErrors.ts";
import { PlexApiClient, PlexRequestError, type PlexSession } from "../common/vendor/plex/PlexApiClient.ts";
import { addMusicBrainzIds, LOCAL_USER, plexItemToPlay } from "../common/vendor/plex/plexPlays.ts";

export default class PlexSource extends MemoryPositionalSource {
    users: string[] = [];

    override authType: ComponentAuthType = COMPONENT_AUTH_TYPE.unattended;

    api!: PlexApiClient;
    plexUser!: string;
    token!: string;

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

    libraries: {name: string, collectionType: string, uuid: string}[] = [];

    declare config: PlexApiSourceConfig;

    constructor(name: any, config: PlexApiSourceConfig, internal: InternalConfig, emitter: EventEmitter) {
        super('plex', name, config, internal, emitter);
        this.canPoll = true;
        this.multiPlatform = true;
        this.requiresAuth = true;
        this.requiresAuthInteraction = false;
        this.deviceId = `${name}-ms${internal.version}-${truncateStringToLength(10, '')(hashObject(config))}`;
        this.uniqueDropReasons = new FixedSizeList<string>(100);
        this.mediaIdsSeen = new FixedSizeList<string>(100);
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

        this.api = new PlexApiClient(this.name, {url: this.address, token: this.token, ignoreInvalidCert}, {logger: this.logger});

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
            const server = await this.api.getServerInfo();
            const account = await this.api.getUser();

            const plexUser = getFirstNonEmptyString([account.username, account.title, account.friendlyName, account.email]);
            if(plexUser === undefined) {
                throw new Error('Could not determine authenticated username from Plex Account details');
            }
            this.plexUser = plexUser;

            if(this.usersAllow.length === 0) {
                this.usersAllow.push(this.plexUser.toLocaleLowerCase());
                this.usersAllow.push(LOCAL_USER.toLocaleLowerCase());
            }

            this.logger.info(`Authenticated on behalf of user ${this.plexUser} on Server ${server.friendlyName} (version ${server.version})`);
            return true;
        } catch (e) {
            const unrecoverable = e instanceof PlexRequestError && [401, 403].includes(e.status);
            throw new AuthError(unrecoverable ? "Plex rejected the token. Check that it's valid for this server." : "Couldn't authenticate with Plex", {cause: e, unrecoverable});
        }
    }

    protected buildLibraryInfo = async () => {
        try {
            this.libraries = (await this.api.getLibraries()).map(x => ({name: x.title, collectionType: x.type, uuid: x.uuid}));
        } catch (e) {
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
            return true;
        } catch (e) {
            this.logger.error(new Error('Cannot start polling because Plex prerequisite data could not be built', {cause: e}));
            return false;
        }
    }

    isActivityValid = (state: PlayerStateDataMaybePlay, session: PlexSession): boolean | string => {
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

    getRecentlyPlayed = async (options = {}) => {

        const allSessions: [PlayerStateDataMaybePlay, PlexSession][] = (await this.api.getSessions())
        .map(x => [this.sessionToPlayerState(x), x]);
        const validSessions: PlayerStateDataMaybePlay[] = [];

        for(const sessionData of allSessions) {
            const validPlay = this.isActivityValid(sessionData[0], sessionData[1]);
            const sessionPlay = sessionData[0].play;
            if(validPlay === true && sessionPlay === undefined) {
                validSessions.push(sessionData[0]);
            } else if(validPlay === true && sessionPlay !== undefined) {
                // Pull MBIDs for track, album, and artist.
                await addMusicBrainzIds(sessionPlay, sessionData[1], this.api, this.logger);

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

    getExternalArt = async (data: {ratingKey: string}): Promise<[Readable, string]> => {
        try {
            return await this.api.getThumb(data.ratingKey);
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

    sessionToPlayerState = (obj: PlexSession): PlayerStateDataMaybePlay => {

        const {
            // represents milliseconds position of player
            // * only available when player is PLAYING (not paused)
            // * when user seeks or pauses/stops -> plays the initial position is accurate
            //   * when playing, is only updated every 15 seconds from the position of play
            viewOffset,
            Player: {
                state
            } = {},
            sessionKey
        } = obj;

        const play = baseFormatPlayObj(obj, plexItemToPlay(obj, this.componentId));

        const {trackId, deviceId} = play.meta;
        if((this.config.options?.logPayload || isDebugMode()) && trackId !== undefined && !this.mediaIdsSeen.data.includes(trackId)) {
            this.logger.debug(`First time seeing media ${play.meta.trackId} on ${deviceId} => ${JSON.stringify(play)}
Plex Payload:
${JSON.stringify(obj)}`);
            this.mediaIdsSeen.add(trackId);
        }

        const reportedStatus = state !== 'playing' ? REPORTED_PLAYER_STATUSES.paused : REPORTED_PLAYER_STATUSES.playing;
        return {
            platformId: [deviceId ?? NO_DEVICE, play.meta.user ?? LOCAL_USER],
            sessionId: sessionKey,
            play,
            status: reportedStatus,
            position: viewOffset !== undefined ? viewOffset / 1000 : undefined
        }
    }

    // Plex positions lag and jump: count wall-clock time and only treat big jumps as seeks
    protected playerProfile: Partial<SourceProfile> = {position: 'coarse', positionTolerance: 35};
}
