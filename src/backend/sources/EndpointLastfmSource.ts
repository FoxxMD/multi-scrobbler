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
import MemorySource from "./MemorySource.ts";
import type {LastFMEndpointSourceConfig} from "../common/infrastructure/config/source/endpointlfm.ts";
import { ingressPayloads, type LastFmSingleSubmitPayload, type LastFmSubmitPayload, scrobblePayloadToPlay } from "../common/vendor/LastfmApiClient.ts";
import { eventSourceProfile } from "./PlayerTracker/profiles.ts";
import { parseRegexSingle } from "@foxxmd/regex-buddy-core";
import { AUTH_HEADER_DEFAULT_REGEX, parseSlugFromRequest, type RequestIdentifierRegexes } from "../utils/RequestUtils.ts";

const noSlugMatch = new RegExp(/(?:\/api\/lastfm\/?)$|(?:^\/1\/?|^\/2.0\/?)$/i);
const slugMatch = new RegExp(/\/api\/lastfm\/([^\/]+)(\/|\/2.0\/)?$/i);

export const requestMatchers: RequestIdentifierRegexes = {
    slug: slugMatch,
    noSlug: noSlugMatch,
    token: AUTH_HEADER_DEFAULT_REGEX
}
export class EndpointLastfmSource extends MemorySource {

    declare config: LastFMEndpointSourceConfig;

    constructor(name: any, config: LastFMEndpointSourceConfig, internal: InternalConfig, emitter: EventEmitter) {
        super('endpointlfm', name, config, internal, emitter);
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
            ...data,
            slug: slug === null ? undefined : slug,
        };
    }

    protected async doBuildInitData(): Promise<true | string | undefined> {
        const {apiKey, slug} = this.config.data ?? {};
        if ((apiKey ?? '').trim() === '' && (slug ?? '').trim() === '') {
            this.logger.warn(`No apiKey or slug is configured so this Source accepts scrobbles from anyone that can reach multi-scrobbler. This is deprecated and will be removed in a future release. Configure an apiKey or a slug.`);
        }
        return;
    }

    matchRequest(req: Pick<ExpressRequest, 'baseUrl' | 'originalUrl' | 'header'>): boolean {
        const slug = parseSlugFromRequest(req, requestMatchers);
        if (slug === false) {
            return false;
        }

        const configSlug = this.config.data?.slug;
        return (configSlug === undefined && slug === undefined) || (slug !== undefined && configSlug !== undefined && configSlug.toLowerCase().trim() === slug.toLocaleLowerCase().trim());
    }

    static formatPlayObj(obj: LastFmSingleSubmitPayload, options: FormatPlayObjectOptions = {}): PlayObject {
        return scrobblePayloadToPlay(obj);
    }

    getRecentlyPlayed = async (options = {}) => {
        return await this.getFlatRecentlyDiscoveredPlays();
    }

    isValidScrobble = (playObj: PlayObject) => {
        return true;
    }

    handle = async (stateData: PlayerStateData[]) => {

        if(stateData.length === 1) {
            if(stateData[0].play.meta.nowPlaying === true) {
                this.setStatus('Received Now Playing');
            } else {
                this.setStatus('Received Play');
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
            this.setStatus(`Received ${stateData.length} batch Plays`);
        }

        const discoverable = stateData.filter(x => x.play.meta.nowPlaying === false);
        await this.queuePlay(discoverable.map(x => ({...x.play, meta: {...x.play.meta, parsedFrom: PARSED_FROM.ingress}})));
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

export const playStateFromRequest = (obj: LastFmSubmitPayload): PlayerStateData[] => {
    let payloads: LastFmSingleSubmitPayload[];
    if(obj.method === 'track.updateNowPlaying') {
        payloads = [obj];
    } else {
        payloads = ingressPayloads(obj);
    }
    return payloads.map(x => {
        const play = scrobblePayloadToPlay(x);
        play.meta.sourceSOT = SOURCE_SOT.INGRESS;
        return {
            platformId: [play.meta.deviceId ?? NO_DEVICE, NO_USER],
            play,
            status: obj.method === 'track.updateNowPlaying' ? REPORTED_PLAYER_STATUSES.playing : REPORTED_PLAYER_STATUSES.unknown,
            stateUpdatedAt: dayjs()
        }
    });
}

export const parseSlugFromString = (path: string): string | false | undefined => {
    const noSlug = parseRegexSingle(noSlugMatch, path);
    if (noSlug !== undefined) {
        return undefined;
    }
    const slugResult = parseRegexSingle(slugMatch, path);
    if (slugResult !== undefined) {
        return slugResult.groups[0];
    }
    return false;
}