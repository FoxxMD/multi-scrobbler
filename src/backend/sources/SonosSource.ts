import { withAlbumArt } from "../../core/MusicMetadata.ts";
import type { EventEmitter } from "events";
import type { PlayObject, PlayObjectMinimal } from "../../core/PlaySchema.ts";
import type {
    FormatPlayObjectOptions,
    InternalConfig,
    PlayerStateDataMaybePlay,
} from "../common/infrastructure/Atomic.ts";
import { NO_USER } from '../../core/Atomic.ts';
import { NO_DEVICE } from '../../core/Atomic.ts';
import { REPORTED_PLAYER_STATUSES } from '../../core/Atomic.ts';
import type {ReportedPlayerStatus} from '../../core/Atomic.ts';
import type {RecentlyPlayedOptions} from "./AbstractSource.ts";
import { MemoryPositionalSource } from "./MemoryPositionalSource.ts";
import type {SonosActivityRule, SonosSourceConfig} from "../common/infrastructure/config/source/sonos.ts";
import type { SonosDevice} from '@svrooij/sonos';
import { SonosManager } from '@svrooij/sonos';
import type {SonosState} from "@svrooij/sonos/lib/models/sonos-state.js";
import type {Track} from "@svrooij/sonos/lib/models/track.js";
import { parseDurationFromTimestamp } from "../utils/TimeUtils.ts";
import { FixedSizeList } from "fixed-size-list";
import { buildStatePlayerPlayIdententifyingInfo, hashObject, parseArrayFromMaybeString } from "../utils/StringUtils.ts";
import { isDebugMode, playObjDataMatch, sleep } from "../utils.ts";
import dayjs, { type Dayjs } from "dayjs";
import { baseFormatPlayObj } from "../utils/PlayTransformUtils.ts";
import { nameToCredit } from "../../core/MusicMetadata.ts";
import { namesToCredits } from "../../core/MusicMetadata.ts";
import { testMaybeRegexCached } from "@foxxmd/regex-buddy-core";
import { getSonosMusicService } from "../common/vendor/sonos/SonosMusicService.ts";

const testRegex = testMaybeRegexCached(100);

/** Parses params from a Sonos URI like "x-sonos-spotify:spotify:track:xxx?sid=12&flags=0&sn=2" */
const parseUriParams = (uri?: string): Record<string, string> =>
    Object.fromEntries(new URLSearchParams(uri?.split('?')[1] ?? ''));

/** `prefix` is searched in CurrentURI, other keys must exactly match (or regex match) TrackUri params. All keys must match. */
export const activityRuleMatches = (rule: SonosActivityRule, currentUri: string | undefined, trackUriParams: Record<string, string>): boolean =>
    Object.entries(rule).every(([key, val]) => {
        if (key === 'prefix') {
            return currentUri !== undefined && testRegex(val, currentUri, {behavior: 'contains'})[0];
        }
        return trackUriParams[key] !== undefined && testRegex(val, trackUriParams[key], {behavior: 'exact'})[0];
    });

export interface DeviceState {
    device: SonosDevice
    state: SonosState
}

export type SimpleDevice = Pick<SonosDevice, 'Name' | 'GroupName' | 'Uuid' | 'Host'>;

export interface SimpleDeviceState {
    device: SimpleDevice
    state: SonosState
}

const CLIENT_PLAYER_STATE: Record<string, ReportedPlayerStatus> = {
    'GROUP_PLAYING': REPORTED_PLAYER_STATUSES.playing,
    'PLAYING': REPORTED_PLAYER_STATUSES.playing,
    'TRANSITIONING': REPORTED_PLAYER_STATUSES.playing,
    'GROUP_STOPPED': REPORTED_PLAYER_STATUSES.stopped,
    'STOPPED': REPORTED_PLAYER_STATUSES.stopped,
    'PAUSED_PLAYBACK': REPORTED_PLAYER_STATUSES.paused,
}

export class SonosSource extends MemoryPositionalSource {
    declare config: SonosSourceConfig;

    manager: SonosManager;
    deviceHashSeen: FixedSizeList<string>;
    uniqueDropReasons: FixedSizeList<string>;
    logFilterFailure!: false | 'debug' | 'warn';
    logEmptyPlayer!: boolean

    devicesAllow: string[] = [];
    devicesBlock: string[] = [];
    groupsAllow: string[] = [];
    groupsBlock: string[] = [];
    activityAllow: SonosActivityRule[] = [];
    activityBlock: SonosActivityRule[] = [];

    // sid => name for every service the household knows about, including custom ones
    protected householdServices: Map<number, string> = new Map();

    protected badDeviceError: Record<string, {err: string, time?: Dayjs}> = {};

    constructor(name: any, config: SonosSourceConfig, internal: InternalConfig, emitter: EventEmitter) {
        const {
            data,
        } = config;
        const {
            interval = 5, // reduced polling interval because its likely we are on the same network
            ...rest
        } = data || {};
        super('sonos', name, { ...config, data: { ...rest, interval } }, internal, emitter);

        this.requiresAuth = false;
        this.canPoll = true;
        // each sonos device (or group coordinator) plays independently
        this.multiPlatform = true;
        this.manager = new SonosManager();
        this.deviceHashSeen = new FixedSizeList<string>(100);
        this.uniqueDropReasons = new FixedSizeList<string>(100);
    }

    protected async doBuildInitData(): Promise<true | string | undefined> {
        const {
            options: {
                logFilterFailure = (isDebugMode() ? 'debug' : 'warn'),
                logEmptyPlayer = isDebugMode()
            } = {},
            data: {
                devicesAllow = [],
                devicesBlock = [],
                groupsAllow = [],
                groupsBlock = [],
                activityAllow = [],
                activityBlock = []
            } = {}
        } = this.config;
        if (logFilterFailure !== false && !['debug', 'warn'].includes(logFilterFailure)) {
            this.logger.warn(`logFilterFailure value of '${logFilterFailure.toString()}' is NOT VALID. Logging will not occur if filters fail. You should fix this.`);
        } else {
            this.logFilterFailure = logFilterFailure;
        }
        this.logEmptyPlayer = logEmptyPlayer;

        this.devicesAllow = parseArrayFromMaybeString(devicesAllow, {lower: true});
        this.devicesBlock = parseArrayFromMaybeString(devicesBlock, {lower: true});
        this.groupsAllow = parseArrayFromMaybeString(groupsAllow, {lower: true});
        this.groupsBlock = parseArrayFromMaybeString(groupsBlock, {lower: true});

        this.activityAllow = activityAllow;
        this.activityBlock = activityBlock;

        return true;
    }

    protected async doCheckConnection(): Promise<true | string | undefined> {
        try {
            await this.manager.InitializeFromDevice(this.config.data.host);
            const devicesSummary = [];
            // something about .map isn't iterating all devices?
            // see if this works instead
            // for good measure advanced to next tick
            await sleep(500);
            for (const x of this.manager.Devices) {
                devicesSummary.push(`Name: ${x.Name} | IP: ${x.Host} | Group: ${x.GroupName}`);
            }
            await this.loadHouseholdServices();
            this.logger.debug(`Devices in Sonos network\n${devicesSummary.join('\n')}`);
            return `Sonos network is available with ${this.manager.Devices.length} devices`;
        } catch (e) {
            throw e;
        }
    }

    protected async loadHouseholdServices() {
        try {
            const services = await this.manager.Devices[0].MusicServicesService.ListAndParseAvailableServices(true);
            this.householdServices = new Map(services.map(x => [x.Id, x.Name]));
        } catch (e) {
            // non-critical, unknown services fall back to "Sonos service {sid}"
            this.logger.debug(new Error('Could not get music service list from Sonos', {cause: e}));
        }
    }

    public isValidState = (data: DeviceState, play: PlayObject): string | undefined => {
        if(this.devicesAllow.length > 0 && !this.devicesAllow.some(x => data.device.Name.toLocaleLowerCase().includes(x))) {
            return `'devicesAllow does not include a phrase found in ${data.device.Name}`;
        }
        if(this.devicesBlock.length > 0 && this.devicesBlock.some(x => data.device.Name.toLocaleLowerCase().includes(x))) {
            return `'devicesBlock includes a phrase found in ${data.device.Name}`;
        }
        if(this.groupsAllow.length > 0 && !this.groupsAllow.some(x => (data.device.GroupName ?? '').toLocaleLowerCase().includes(x))) {
            return `'groupsAllow does not include a phrase found in ${data.device.GroupName}`;
        }
        if(this.groupsBlock.length > 0 && this.groupsBlock.some(x => (data.device.GroupName ?? '').toLocaleLowerCase().includes(x))) {
            return `'groupsBlock includes a phrase found in ${data.device.GroupName}`;
        }
        if (this.activityAllow.length > 0 || this.activityBlock.length > 0) {
            const meta = data.state.positionInfo?.TrackMetaData;
            const params = parseUriParams(typeof meta === 'object' ? meta.TrackUri : undefined);
            const currentUri = data.state.mediaInfo?.CurrentURI;
            if (this.activityAllow.length > 0 && !this.activityAllow.some(x => activityRuleMatches(x, currentUri, params))) {
                return `activityAllow did not match any rule for CurrentURI '${currentUri}'`;
            }
            const blocked = this.activityBlock.find(x => activityRuleMatches(x, currentUri, params));
            if (blocked !== undefined) {
                return `activityBlock matched rule ${JSON.stringify(blocked)} for CurrentURI '${currentUri}'`;
            }
        }
        if (typeof data.state.positionInfo?.TrackMetaData === 'string') {
            // ???
            return;
        }
        if(data.state.positionInfo?.TrackMetaData?.UpnpClass === undefined) {
            return `UpnpClass does not exist, likely not a valid play`;
        }
        if (!data.state.positionInfo.TrackMetaData.UpnpClass.toLocaleLowerCase().includes('musictrack')) {
            return `UpnpClass does include 'musictrack', found '${data.state.positionInfo.TrackMetaData.UpnpClass}'`;
        }
        return;
    }

    getRecentlyPlayed = async (options: RecentlyPlayedOptions = {}) => {

        const playerStates: PlayerStateDataMaybePlay[] = [];
        for (const d of this.manager.Devices) {
            let state: SonosState;
            try {
                state = await d.GetState();
            } catch (e) {
                if(e instanceof Error) {
                    let muted = false,
                    seen = false;
                    const badDevice = this.badDeviceError[d.Name];
                    if(badDevice !== undefined) {
                        seen = badDevice.err === e.message;
                        if(seen && badDevice.time !== undefined && Math.abs(badDevice.time.diff(dayjs(), 's')) < 60) {
                            muted = true;
                        }
                    }
                    if(muted) {
                        // already logged in the last minute
                        continue;
                    }
                    if(seen) {
                        // already logged full error, just log that its still happening
                        this.logger.debug(`Could not get Device '${d.Name}' state due to already seen error. Will mute for 1 minute => ${e.message}`);
                        this.badDeviceError[d.Name] = {err: e.message, time: dayjs()};
                        continue;
                    }
                    this.logger.warn(new Error(`Could not get Device '${d.Name}' state`, {cause: e}));
                    this.badDeviceError[d.Name] = {err: e.message};
                    continue;
                } else {
                    this.logger.error(new Error(`Uncaught exception of unknown type when getting Device '${d.Name}' state`, {cause: e}));
                    continue;
                }
            }
            // clear any state errors for this device
            if(this.badDeviceError[d.Name] !== undefined) {
                delete this.badDeviceError[d.Name];
            }
            const x = {
                state,
                device: d
            };

            const {
                Name,
                GroupName,
                Uuid,
                Host
            } = x.device

            const deviceId = Name === undefined ? NO_DEVICE : `${Name}-${GroupName ?? 'NoGroup'}`;

            try {
                const status = CLIENT_PLAYER_STATE[x.state.transportState] ?? REPORTED_PLAYER_STATUSES.unknown;

                // TODO if status is stopped then drop state if player is also stopped?

                let seen = true;

                const {
                    positionInfo: {
                        TrackURI: posTrackURI,
                        TrackMetaData
                    } = {}
                } = state;

                const invariantData = getInvariantDeviceData(x);

                const hash = hashObject(invariantData);
                if (!this.deviceHashSeen.data.includes(hash)) {
                    seen = false;
                    this.deviceHashSeen.add(hash);
                    if (this.config.options?.logPayload || isDebugMode()) {
                        this.logger.debug({...invariantData}, 'Sonos Data');
                    }
                }

                const play: PlayObject | undefined = status === REPORTED_PLAYER_STATUSES.stopped || posTrackURI === undefined ? undefined : formatPlayObj(x.state, { device: x.device, musicServices: this.householdServices });
                let playIsEmpty = false;

                if (play !== undefined && (play.data?.track === undefined && play.data?.artists === undefined)) {
                    // likely sonos is paused and reporting an empty play
                    playIsEmpty = true;
                }

                const position = play !== undefined ? play.meta.trackProgressPosition : undefined;

                const playerState: PlayerStateDataMaybePlay = {
                    platformId: [deviceId, NO_USER],
                    status: playIsEmpty ? REPORTED_PLAYER_STATUSES.stopped : status,
                    play: playIsEmpty ? undefined : play,
                    position
                }

                if (!playIsEmpty && play !== undefined) {
                    let reason = this.isValidState(x, play);
                    if(reason === undefined) {
                        const dup = playerStates.find(x => x.play !== undefined && playObjDataMatch(x.play, play));
                        if(dup !== undefined) {
                            reason = 'Another player is playing the same track';
                        }
                    }
                    if(reason !== undefined) {
                        const dropReason = `Player State for  -> ${buildStatePlayerPlayIdententifyingInfo(playerState)} <-- is being dropped because ${reason}`;
                        if (!this.uniqueDropReasons.data.some(x => x === dropReason)) {
                            if(this.logFilterFailure !== false) {
                                this.logger[this.logFilterFailure](dropReason);
                            }
                            this.uniqueDropReasons.add(dropReason);
                        }
                        continue;
                    }
                } else  {
                    let allowOneNonProgress = false;

                    const playerId = this.genPlayerId(playerState);
                    if(this.players.get(playerId)?.isProgressing() === true) {
                        // update player state with a stopped/paused/unknown reported state so that player scrobbles any existing play
                        allowOneNonProgress = true;
                    }

                    if(!allowOneNonProgress) {
                        // if no player or status is not progressing then drop
                        // so sonos devices that aren't doing anything get stale/orphaned/pruned
                        if(this.logEmptyPlayer) {
                            this.logger.debug(`Player State for  -> ${deviceId} <-- is being dropped because it is empty`);
                        }
                        continue;
                    }
                }

                playerStates.push(playerState);
            } catch (e) {
                this.logger.error({ device: { Name, GroupName, Uuid, Host }, state: x.state }, 'Sonos Data');
                throw new Error('Failed to parse Sonos data', { cause: e });
            }
        }
        return await this.processRecentPlays(playerStates);
    }

}


/**
 * Sonos reports durations/positions as a timestamp string (0:03:16) when known.
 * When unknown it may report "NOT_IMPLEMENTED" or, for some inputs like bluetooth, an empty object.
 * */
export const isSonosTimestamp = (val: unknown): val is string => typeof val === 'string' && val !== "NOT_IMPLEMENTED";

export const formatPlayObj = (obj: SonosState, options: FormatPlayObjectOptions & { device?: SonosDevice, musicServices?: ReadonlyMap<number, string> } = {}): PlayObject => {

    const {
        Name,
        GroupName,
        Uuid
    } = options.device ?? {};

    const {
        mediaInfo: {
            CurrentURIMetaData
        } = {},
        positionInfo: {
            // 0:03:16
            TrackDuration,
            // 0:01:31
            RelTime,
            // 2147483647
            // always the same
            RelCount,
            TrackMetaData,
            // "x-sonos-vli:RINCON_48A6B8EF0F2E01400:2,spotify:9969e2e07a6c024b39964aa7e0378262"
            TrackURI
        } = {}
    } = obj;

    const metadatas: Track[] = [];

    if (CurrentURIMetaData !== undefined && typeof CurrentURIMetaData !== 'string') {
        metadatas.push(CurrentURIMetaData);
    }
    if (TrackMetaData !== undefined && typeof TrackMetaData !== 'string') {
        metadatas.push(TrackMetaData);
    }

    let titleStr: string | undefined;

    if (metadatas.length === 0) {
        titleStr = TrackMetaData as string ?? CurrentURIMetaData as string;
    }

    const mergedMetadata: Track = Object.assign({}, ...metadatas);

    const {
        Album,
        AlbumArtUri,
        // only renders first artist
        Artist,
        // should be same as TrackDuration
        Duration,
        // CurrentURIMetadata => Spotify
        // TrackMetaData => (the actual title)
        Title = titleStr,
        // "x-sonos-vli:*:audio:*"
        ProtocolInfo,
        // "x-sonos-spotify:spotify:track:0yh5FKzDJfz3xkEOvnOfTm?sid=12&flags=0&sn=2"
        TrackUri, // may be able to parse track resource
        // TrackMetaData => object.item.audioItem.musicTrack (for spotify)
        // CurrentURIMetadata => object.item.audioItem.linein
        UpnpClass
    } = mergedMetadata;

    let dur: number | undefined;
    if (isSonosTimestamp(Duration)) {
        dur = parseDurationFromTimestamp(Duration)?.asSeconds();
    } else if (isSonosTimestamp(TrackDuration)) {
        dur = parseDurationFromTimestamp(TrackDuration)?.asSeconds();
    }

    let progress: number | undefined;
    if (isSonosTimestamp(RelTime)) {
        progress = parseDurationFromTimestamp(RelTime)?.asSeconds();
    }

    if (titleStr === undefined && Title !== undefined && Title !== 'Spotify') {
        titleStr = Title;
    }

    const play: PlayObjectMinimal = {
        data: withAlbumArt({
            track: nameToCredit(titleStr),
            album: nameToCredit(Album),
            artists: Artist === undefined ? undefined : namesToCredits([Artist]),
            duration: dur,
        }, AlbumArtUri),
        meta: {
            user: NO_USER,
            deviceId: Name === undefined ? NO_DEVICE : `${Name}-${GroupName ?? 'NoGroup'}`,
            sessionId: Uuid,
            trackProgressPosition: progress,
            source: 'Sonos',
            musicService: getSonosMusicService([TrackURI, TrackUri], options.musicServices)
        }
    }
    return baseFormatPlayObj({...obj, device: options.device}, play);
}

export const getInvariantDeviceData = (data: DeviceState): SimpleDeviceState => {

    const { device, state } = data;

    const {
        positionInfo: {
            RelTime,
            ...restPos
        } = {},
        ...restState
    } = state;

    return {
        device: {
            Name: device.Name,
            GroupName: device.GroupName,
            Host: device.Host,
            Uuid: device.Uuid
        },
        state: {
            ...restState,
            // @ts-expect-error
            positionInfo: {
                ...restPos,
                RelTime: '0',
            },
            volume: 0
        }
    }
}