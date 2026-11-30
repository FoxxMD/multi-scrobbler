import type {Logger} from "@foxxmd/logging";
import type EventEmitter from "events";
import { COMPONENT_AUTH_TYPE, type ComponentAuthType } from "../../core/Atomic.ts";
import type { PlayObject, SourcePlayerObj } from "../../core/PlaySchema.ts";
import { capitalize } from "../../core/StringUtils.ts";
import { buildTrackString } from "../../core/MusicMetadata.ts";
import { isNodeNetworkException } from "../common/errors/NodeErrors.ts";
import type {AbstractApiOptions, FormatPlayObjectOptions, InternalConfigOptional, TimeRangeListensFetcher} from "../common/infrastructure/Atomic.ts";
import type {LastfmClientConfig} from "../common/infrastructure/config/client/lastfm.ts";
import LastfmApiClient, { LastFMIgnoredScrobble, LastfmProRequiredError, playToClientPayload, formatPlayObj, LASTFM_HOST } from "../common/vendor/LastfmApiClient.ts";
import AbstractScrobbleClient, { nowPlayingUpdateByPlayDuration } from "./AbstractScrobbleClient.ts";
import { findCauseByReference } from "../utils/ErrorUtils.ts";
import { createGetScrobblesForTimeRangeFunc } from "../utils/ListenFetchUtils.ts";
import type { ComponentClientApiJson } from "../../core/Api.ts";

export default class LastfmScrobbler extends AbstractScrobbleClient {

    api!: LastfmApiClient;
    override authType: ComponentAuthType = COMPONENT_AUTH_TYPE.interactive;
    requiresAuth = true;
    requiresAuthInteraction = true;
    upstreamType: string = 'Last.fm';
    getScrobblesForTimeRange!: TimeRangeListensFetcher
    protected internalOptions: InternalConfigOptional & AbstractApiOptions;
    override scrobbleDelayFloor?: number | undefined = 1000;

    declare config: LastfmClientConfig;

    constructor(name: any, config: LastfmClientConfig, options: InternalConfigOptional & AbstractApiOptions, emitter: EventEmitter, logger: Logger, type = 'lastfm') {
        super(type, name, config, emitter, logger);
        this.internalOptions = options;
        // https://www.last.fm/api/show/user.getRecentTracks
        this.MAX_INITIAL_SCROBBLES_FETCH = 100;
        this.supportsNowPlaying = true;
        // last.fm shows Now Playing for the same time as the duration of the track being submitted
        this.nowPlayingMaxThreshold = nowPlayingUpdateByPlayDuration;
    }

    formatPlayObj = (obj: any, options: FormatPlayObjectOptions = {}) => formatPlayObj(obj, options);

    protected async doBuildInitData(): Promise<true | string | undefined> {
        this.api = new LastfmApiClient(this.name, this.config.data, {...this.internalOptions, type: 'lastfm', logger: this.logger});
        this.getScrobblesForTimeRange = createGetScrobblesForTimeRangeFunc(this.api, this.api.logger);
        await this.api.initialize();
        if(this.api.url.url.hostname !== LASTFM_HOST) {
            this.logger.debug(`Detected non-official LFM server, scrobble interval floor is disabled`);
            this.scrobbleDelayFloor = 0;
        }
        return true;
    }

    protected async doCheckConnection(): Promise<true | string | undefined> {
        try {
            await this.api.testConnection();
            return true;
        } catch (e) {
            throw e;
        }
    }

    doAuthentication = async () => {
        try {
            const res = await this.api.testAuth();
            if(this.api.isPro === false) {
                this.disableProFeatures();
            }
            return res;
        } catch (e) {
            if(isNodeNetworkException(e)) {
                this.logger.error(`Could not communicate with ${this.upstreamType} API`);
            }
            throw e;
        }
    }

    /** Free API keys can only scrobble/now playing, so turn off everything that reads scrobbles from Last.fm */
    protected disableProFeatures() {
        this.preloadScrobbles = false;
        this.upstreamRefresh.refreshEnabled = false;
        if(this.warnings.some(x => x instanceof LastfmProRequiredError)) {
            return;
        }
        const warning = new LastfmProRequiredError(`${this.upstreamType} API Key is not Pro (free). Secondary duplicate checks using live, upstream data are disabled. Only MS database duplicate checks, scrobbling, and Now Playing will work.`);
        this.logger.warn(warning.message);
        this.warnings.push(warning);
        this.emitComponentUpdate<Partial<ComponentClientApiJson>>({warnings: this.warnings});
    }

    cleanSourceSearchTitle = (playObj: PlayObject) => {
        const {
            data: {
                track,
            } = {},
        } = playObj;
        return (track?.name ?? '').toLocaleLowerCase().trim();
    }

    public playToClientPayload(playObject: PlayObject): object {
        return playToClientPayload(playObject);
    }

    doScrobble = async (playObj: PlayObject) => {

        const {
            meta: {
                source,
                newFromSource = false,
            } = {}
        } = playObj;

        const sType = newFromSource ? 'New' : 'Backlog';

        try {
          const respPlay = await this.api.scrobble(playObj);
          if (newFromSource) {
            this.logger.info(`Scrobbled (New)     => (${source}) ${buildTrackString(playObj)}`);
        } else {
            this.logger.info(`Scrobbled (Backlog) => (${source}) ${buildTrackString(playObj)}`);
        }
        return respPlay;
        } catch (e: any) {
            const ignored = findCauseByReference(e, LastFMIgnoredScrobble);
            if(ignored !== undefined) {
                await this.notifyScrobbleFailure(playObj, {title: `Client - ${capitalize(this.type)} - ${this.name} - Scrobble Ignored`, message: `Failed to scrobble => ${buildTrackString(playObj)} | ${e.message}`, priority: 'warn'});
            } else {
                await this.notifyScrobbleFailure(playObj, {title: `Client - ${capitalize(this.type)} - ${this.name} - Scrobble Error`, message: `Failed to scrobble => ${buildTrackString(playObj)} | Error: ${e.message}`, priority: 'error'});
            }
            this.logger.error({playInfo: buildTrackString(playObj), payload: playToClientPayload(playObj)}, `Scrobble Error (${sType})`);
            throw e;
        }
    }

    doPlayingNow = async (data: SourcePlayerObj) => {
        // last.fm shows Now Playing for the same time as the duration of the track being submitted
        if(data.play === undefined) {
            return;
        }
        try {
            return this.api.playingNow(data.play);
        } catch (e) {
            throw e;
        }
    }
}
