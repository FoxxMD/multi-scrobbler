import { creditMbid, playImage } from "../../../../core/MusicMetadata.ts";
import dayjs from "dayjs";
import type { PlayObject, SourcePlayerObj } from "../../../../core/PlaySchema.ts";
import { GatewayOpcodes, PresenceUpdateStatus } from "discord.js";
import { capitalize } from "../../../../core/StringUtils.ts";
import { urlToMusicService } from '../listenbrainz/lzUtils.ts';
import { ACTIVITY_TYPE, type ActivityData, type DiscordData, type DiscordStrongData, type ActivityTypeString as MSActivityType, type StatusType, type StatusDisplay, STATUS_DISPLAY_TYPE } from "../../infrastructure/config/client/discord.ts";
import { parseBool } from "../../../utils.ts";
import { removeUndefinedKeys } from '../../../../core/DataUtils.ts';
import { parseArrayFromMaybeString } from "../../../utils/StringUtils.ts";

export const playStateToActivityData = (data: SourcePlayerObj, opts: { useArt?: boolean, statusDisplay?: StatusDisplay } = {}): { activity: ActivityData, artUrl?: string } => {
    // unix timestamps in milliseconds
    let startTime: number | undefined,
        endTime: number | undefined;

    const play: PlayObject | undefined = data.play;
    if(play === undefined) {
        throw new Error('Cannot build activity data from player state without a Play');
    }

    const position = data.position ?? play.meta?.trackProgressPosition;
    if(position !== undefined && play.data.duration !== undefined) {
        let realPosition = position;
        if(data.playerLastUpdatedAt !== undefined) {
            // if we know when player was last updated then we can forward-correct actual position
            // by adding last known position + time since update
            const lastUpdated = dayjs(data.playerLastUpdatedAt);
            const sinceUpdate = dayjs().diff(lastUpdated, 's');
            realPosition = position + sinceUpdate;
        }
        startTime = dayjs().subtract(realPosition, 's').unix() * 1000;
        endTime = dayjs().add(play.data.duration - realPosition, 's').unix() * 1000;
    }

    const activityName = capitalize(play.meta?.musicService ?? play.meta?.mediaPlayerName ?? play.meta?.source ?? 'music')

    // discord requires all fields to be at least 2 characters long or else it returns this error
    //
    //  "code": 4000,
    //  "message": "child \"activity\" fails because [child \"details\" fails because [\"details\" length must be at least 2 characters long]]"
    //
    // so we pad all fields with zero-width space to get around this

    const activity: ActivityData = removeUndefinedKeys<ActivityData>({
        // https://docs.discord.com/developers/events/gateway-events#activity-object
        activityType: 2, // Listening
        // https://docs.discord.com/developers/events/gateway-events#activity-object
        statusDisplayType: opts.statusDisplay === 'track' ? STATUS_DISPLAY_TYPE.Details : STATUS_DISPLAY_TYPE.State, // state (artist) by default, details (track) if configured
        name: activityName,
        
        details: play.data.track?.name.padEnd(2,'\u200B'),
        state: play.data.artists !== undefined && play.data.artists.length > 0 ? play.data.artists.map(x => x.name.padEnd(2, '\u200B')).join(' / ') : undefined,
        // https://docs.discord.com/developers/events/gateway-events#activity-object-activity-assets
        // https://docs.discord.com/developers/events/gateway-events#activity-object-activity-asset-image
        assets: play.data.album !== undefined ? {
            largeText: play.data.album.name.padEnd(2, '\u200B')
        } : undefined,
        createdAt: dayjs().unix()
    }, false);
    if (endTime !== undefined && startTime !== undefined) {
        activity.timestamps = {
            start: startTime,
            end: endTime
        }
    }
    
    //let buttons: GatewayActivityButton[] = [];

    const {
        meta: {
            url: {
                web,
                origin
            } = {},
        },
    } = play;
    const recording = creditMbid(play.data?.track, 'recording');
    const url = origin ?? web;
    if(url !== undefined) {
        const knownService = urlToMusicService(url);
        if(knownService !== undefined) {
            activity.detailsUrl = url;

            // when including buttons discord accepts the presence update but does not actually use it
            // I think buttons may now be limited to official RPC or restricted to preset actions via things like secrets or registering commands
            // https://docs.discord.com/developers/developer-tools/game-sdk#activitysecrets-struct

            // buttons.push({
            //     label: `Listen on ${capitalize(knownService)}`,
            //     url: web
            // });
        }
    }
    if(recording !== undefined) {
        const mb = `https://musicbrainz.org/recording/${recording}`;
        if(activity.detailsUrl === undefined) {
            activity.detailsUrl = mb;
        } else {
            activity.stateUrl = mb;
        }
        // buttons.push({
        //     label: 'Open on Musicbrainz',
        //     url: `https://musicbrainz.org/recording/${recording}`
        // });
    }
    // if(buttons.length > 0) {
    //     activity.buttons = buttons;
    // }

    const artUrl = playImage(play.data, ['album', 'track', 'artist']);

    return { activity, artUrl };
};
export const configToStrong = (data: DiscordData): DiscordStrongData => {
    const {
        token, 
        applicationId, 
        artwork, 
        artworkDefaultUrl, 
        statusOverrideAllow = ['online', 'idle', 'dnd'], 
        listeningActivityAllow = [], 
        ipcLocations,
        statusDisplay = 'artist'
    } = data;

    const saRaw = parseArrayFromMaybeString(statusOverrideAllow);

    const strongConfig: DiscordStrongData = {
        token,
        applicationId,
        listeningActivityAllow: parseArrayFromMaybeString(listeningActivityAllow),
        statusOverrideAllow: saRaw.map(statusStringToType),
        artworkDefaultUrl,
        statusDisplay,
    };

    if (typeof artwork === 'boolean' || Array.isArray(artwork)) {
        strongConfig.artwork = artwork;
    } else if (typeof artwork === 'string') {
        if (['true', 'false'].includes(artwork.toLocaleLowerCase())) {
            strongConfig.artwork = parseBool(artwork);
        } else {
            strongConfig.artwork = parseArrayFromMaybeString(artwork);
        }
    }


    if (ipcLocations !== undefined) {
        if (typeof ipcLocations === 'string') {
            const ipcRaw = parseArrayFromMaybeString(ipcLocations);
            strongConfig.ipcLocations = ipcRaw;
        } else {
            strongConfig.ipcLocations = ipcLocations;
        }
    }

    return strongConfig;
};

export const activityIdToStr = (id: number): MSActivityType | string => {
    switch (id) {
        case ACTIVITY_TYPE.Playing:
            return 'playing';
        case ACTIVITY_TYPE.Streaming:
            return 'streaming';
        case ACTIVITY_TYPE.Listening:
            return 'listening';
        case ACTIVITY_TYPE.Watching:
            return 'watching';
        case ACTIVITY_TYPE.Custom:
            return 'custom';
        case ACTIVITY_TYPE.Competing:
            return 'competing';
        case ACTIVITY_TYPE.Hanging:
            return 'hanging';
        default:
            return `unknown activity type (${id})`;
    }
};

export const activityStringToType = (str: string): MSActivityType => {
    switch (str.trim().toLocaleLowerCase()) {
        case 'playing':
            return 'playing';
        case 'streaming':
            return 'streaming';
        case 'listening':
            return 'listening';
        case 'watching':
            return 'watching';
        case 'custom':
            return 'custom';
        case 'competing':
            return 'competing';
        case 'hanging':
            return 'hanging';
        default:
            throw new Error(`Not a valid activity type (${str}). Must be one of: playing | streaming | listening | watching | custom | competing | hanging`);
    }
};

export const statusStringToType = (str: string): StatusType => {
    switch (str.trim().toLocaleLowerCase()) {
        case 'online':
            return PresenceUpdateStatus.Online;
        case 'idle':
            return PresenceUpdateStatus.Idle;
        case 'dnd':
            return PresenceUpdateStatus.DoNotDisturb;
        case 'invisible':
            return PresenceUpdateStatus.Invisible;
        default:
            throw new Error(`Not a valid status type. Must be one of: online | idle | dnd | invisible`);
    }
};

export const opcodeToFriendly = (op: number) => {
    switch (op) {
        case GatewayOpcodes.Hello:
            return 'Hello';
        case GatewayOpcodes.HeartbeatAck:
            return 'HeartbeatAck';
        case GatewayOpcodes.Heartbeat:
            return 'Heartbeat';
        case GatewayOpcodes.Dispatch:
            return 'Dispatch';
        case GatewayOpcodes.InvalidSession:
            return 'InvalidSession';
        case GatewayOpcodes.Reconnect:
            return 'Reconnect';
        case GatewayOpcodes.Resume:
            return 'Resume';
        case GatewayOpcodes.Identify:
            return 'Identify';
        case GatewayOpcodes.PresenceUpdate:
            return 'PresenceUpdate';
        default:
            return op;
    }
};

