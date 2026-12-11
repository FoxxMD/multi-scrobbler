import dayjs from "dayjs";
import type EventEmitter from "events";
import { PARSED_FROM, SOURCE_SOT } from "../../core/Atomic.ts";
import type { PlayObject } from "../../core/PlaySchema.ts";
import type {
    ExpressRequest,
    FormatPlayObjectOptions,
    InternalConfig,
    PlayerStateData} from "../common/infrastructure/Atomic.ts";
import { NO_DEVICE, NO_USER } from '../../core/Atomic.ts';
import { REPORTED_PLAYER_STATUSES } from '../../core/Atomic.ts';
import type {ReportedPlayerStatus} from '../../core/Atomic.ts';
import type {ListenbrainzEndpointSourceConfig} from "../common/infrastructure/config/source/endpointlz.ts";
import { listenPayloadToPlay, type ListenPayloadParseOptions } from "../common/vendor/ListenbrainzApiClient.ts";
import type {SubmitPayload} from '../../core/vendor/listenbrainz/interfaces.ts';
import type {ListenPayload} from '../../core/vendor/listenbrainz/interfaces.ts';
import MemorySource from "./MemorySource.ts";
import { eventSourceProfile } from "./PlayerTracker/profiles.ts";
import { AUTH_HEADER_DEFAULT_REGEX, parseSlugFromRequest, parseTokenFromRequest, type RequestIdentifierRegexes } from "../utils/RequestUtils.ts";

const noSlugMatch = new RegExp(/\/api\/listenbrainz\/?$|(\/1\/?|\/1\/.+)$/i);
const slugMatch = new RegExp(/\/api\/listenbrainz\/([^\/]+)$/i);

export const requestMatchers: RequestIdentifierRegexes = {
    slug: slugMatch,
    noSlug: noSlugMatch,
    token: AUTH_HEADER_DEFAULT_REGEX
}

export const authHeaderRegex = new RegExp(/Token (.+)$/i);

export class EndpointListenbrainzSource extends MemorySource {

    declare config: ListenbrainzEndpointSourceConfig;

    constructor(name: any, config: ListenbrainzEndpointSourceConfig, internal: InternalConfig, emitter: EventEmitter) {
        super('endpointlz', name, config, internal, emitter);
        this.playerProfile = eventSourceProfile(config.data);
        this.multiPlatform = false;
        this.playerSourceOfTruth = SOURCE_SOT.INGRESS;

        const {
            data = {},
            data: {
                slug,
            } = {}
        } = this.config;
        this.config.data = {
            token: undefined,
            ...data,
            slug: slug === null ? undefined : slug,
        };
    }

    protected async doBuildInitData(): Promise<true | string | undefined> {
        const {token, slug} = this.config.data ?? {};
        if ((token ?? '').trim() === '' && (slug ?? '').trim() === '') {
            this.logger.warn(`No token or slug is configured so this Source accepts listens from anyone that can reach multi-scrobbler. This is deprecated and will be removed in a future release. Configure a token (recommended) or a slug.`);
        }
        return;
    }

    matchRequest(req: Pick<ExpressRequest, 'baseUrl' | 'originalUrl' | 'header'>): boolean {
        const {token: configToken, slug: configSlug} = this.config.data ?? {};
        let matchesToken = configToken === undefined;
        const reqToken = parseTokenFromRequest(req, requestMatchers);
        if (reqToken === false) {
            return false;
        }
        matchesToken = configToken === undefined && reqToken === undefined ||
            (reqToken !== undefined && configToken !== undefined
                && configToken.toLowerCase().trim() === reqToken.toLowerCase().trim());

        if (!matchesToken) {
            return false;
        }

        let matchesPath = false;
        const slug = parseSlugFromRequest(req, requestMatchers);
        if (slug === false) {
            return false;
        } else {
            matchesPath = (configSlug === undefined && slug === undefined) || (slug !== undefined && configSlug !== undefined && configSlug.toLowerCase().trim() === slug.toLocaleLowerCase().trim());
        }

        return matchesToken && matchesPath;
    }

    static formatPlayObj(obj: ListenPayload, options: FormatPlayObjectOptions & {
        nowPlaying?: boolean
    } = {}): PlayObject {
        const play = listenPayloadToPlay(obj, {nowPlaying: options.nowPlaying});
        play.meta.newFromSource = true;
        return play;
    }

    getRecentlyPlayed = async (options = {}) => {
        return await this.getFlatRecentlyDiscoveredPlays();
    }

    isValidScrobble = (playObj: PlayObject) => {
        return true;
    }

    handle = async (stateData: PlayerStateData[]) => {

        // if request was an import (multiple plays) then we don't want to process for "now playing" player
        // so only process if we only have one payload in the request
        if(stateData.length === 1) {
            if(stateData[0].play.meta.nowPlaying === true) {
                this.setStatus('Received Now Playing');
            } else {
                this.setStatus('Received single Play');
            }
            const discovered = await this.processRecentPlays(stateData);
            if(this.config.data?.inferProgress === true) {
                // the tracker decides when to scrobble (inferred progress) instead of scrobbling every scrobble event
                if(discovered.length > 0) {
                    await this.queuePlay(discovered);
                }
                this.componentRepo.updateById(this.dbComponent.id, {lastActiveAt: dayjs()});
                this.setStatus('Waiting for Plays');
                return;
            }
        } else {
            this.setStatus('Received batch Plays');
        }

        const discoverable = stateData.filter(x => x.play.meta.nowPlaying === false && this.isValidScrobble(x.play));
        await this.queuePlay(discoverable.map(x => ({...x.play, meta: {...x.play.meta, parsedFrom: PARSED_FROM.ingress}})))
        // const discovered = await this.discover(discoverable.map(x => x.play));
        // if (discovered.length > 0) {
        //     await this.scrobble(discovered);
        // }
        this.componentRepo.updateById(this.dbComponent.id, {lastActiveAt: dayjs()});
        this.setStatus('Waiting for Plays');
    }

    protected async postInitialize(): Promise<void> {
        this.setStatus('Waiting for Plays');
    }

}

export const playStateFromRequest = (obj: SubmitPayload, opts?: ListenPayloadParseOptions): PlayerStateData[] => {
    const {
        listen_type,
        payload,
    } = obj;

    const playStates: PlayerStateData[] = payload.map((x) => {
        const play = listenPayloadToPlay(x, {nowPlaying: listen_type === 'playing_now', ...opts});
        play.meta.sourceSOT = SOURCE_SOT.INGRESS;
        return {
            platformId: [play.meta.deviceId ?? NO_DEVICE, NO_USER],
            play,
            status: listenTypeAsPlayerStatus(listen_type),
            stateUpdatedAt: dayjs()
        }
    });
    return playStates;
}

export const listenTypeAsPlayerStatus = (event: string): ReportedPlayerStatus => {
    switch (event) {
        case 'single':
        case 'playing_now':
            return REPORTED_PLAYER_STATUSES.playing;
        default:
            return REPORTED_PLAYER_STATUSES.unknown;
    }
}