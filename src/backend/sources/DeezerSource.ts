import { nameToCredit } from "../../core/MusicMetadata.ts";
import { namesToCredits } from "../../core/MusicMetadata.ts";
import dayjs from "dayjs";
import type EventEmitter from "events";
import request from 'superagent';
import { COMPONENT_AUTH_TYPE, type ComponentAuthType } from "../../core/Atomic.ts";
import type { PlayObject, PlayObjectMinimal } from "../../core/PlaySchema.ts";
import { DEFAULT_RETRY_MULTIPLIER, type FormatPlayObjectOptions, type InternalConfig } from "../common/infrastructure/Atomic.ts";
import type {DeezerSourceConfig} from "../common/infrastructure/config/source/deezer.ts";
import { parseRetryAfterSecsFromObj, sleep, sortByOldestPlayDate, } from "../utils.ts";
import { readJson } from '../utils/DataUtils.ts';
import { joinedUrl } from "../utils/NetworkUtils.ts";
import AbstractSource, { type RecentlyPlayedOptions } from "./AbstractSource.ts";
import { baseFormatPlayObj } from "../utils/PlayTransformUtils.ts";

export default class DeezerSource extends AbstractSource {
    workingCredsPath;

    override authType: ComponentAuthType = COMPONENT_AUTH_TYPE.unattended;
    requiresAuth = true;
    requiresAuthInteraction = true;

    baseUrl = 'https://api.deezer.com';
    redirectUri: string;

    declare config: DeezerSourceConfig;

    constructor(name: any, config: DeezerSourceConfig, internal: InternalConfig, emitter: EventEmitter) {
        super('deezerapi', name, config, internal, emitter);
        const {
            data: {
                interval = 60,
                redirectUri,
                ...rest
            } = {},
        } = config;

        if (interval < 15) {
            this.logger.warn('Interval should be above 30 seconds...😬');
        }

        this.config.data = {
            ...rest,
            interval,
            redirectUri,
        };

        this.redirectUri = redirectUri || joinedUrl(this.localUrl, 'deezer/callback').toString();

        this.workingCredsPath = `${this.dataDir}/currentCreds-${name}.json`;
        this.canPoll = true;
        this.canBacklog = true;
        this.supportsUpstreamRecentlyPlayed = true;
        // https://developers.deezer.com/api/user/history
        // https://stackoverflow.com/a/19497151/1469797
        this.SCROBBLE_BACKLOG_COUNT = 50;
    }

    static formatPlayObj(obj: any, options: FormatPlayObjectOptions = {}): PlayObject {
        const {newFromSource = false} = options;
        const {
            title: name,
            artist: {
                name: artistName,
            } = {},
            duration,
            timestamp,
            id,
            link,
            album: {
                title: albumName,
            } = {},
        } = obj;
        const play: PlayObjectMinimal = {
            data: {
                artists: namesToCredits([artistName]),
                album: nameToCredit(albumName),
                track: nameToCredit(name),
                duration,
                playDate: dayjs(timestamp * 1000),
            },
            meta: {
                source: 'Deezer',
                musicService: 'Deezer',
                trackId: id !== undefined && id !== null ? String(id) : undefined,
                parsedFrom: 'history',
                newFromSource,
                url: {
                    web: link
                }
            }
        }
        return baseFormatPlayObj(obj, play);
    }

    protected async doBuildInitData(): Promise<true | string | undefined> {
        this.logger.warn('This Source uses the official Deezer API with an existing access token. Deezer no longer allows creating new apps, so a token from a previously created app (or the currentCreds-<name>.json file) is required. The Deezer (Internal) ARL source is unaffected by official API changes.');

        try {
            const credFile = await readJson(this.workingCredsPath, {throwOnNotFound: false, interpolateEnvs: false});
            if(credFile !== undefined) {
                this.config.data.accessToken = credFile.accessToken;
            } else {
                this.logger.warn(`No Deezer credentials file found at ${this.workingCredsPath}`);
            }
        } catch (e) {
            throw new Error('Current deezer credentials file exists but could not be parsed', {cause: e});
        }
        if (this.config.data.accessToken === undefined) {
            // the OAuth login flow (passport-deezer) was removed, it had not been reachable from the dashboard for some time
            throw new Error('No Deezer access token found in config or credentials file. Provide an accessToken in the config data or a currentCreds-<name>.json file with a valid token from a previously created Deezer app.');
        }
        return true;
    }

    protected async doCheckConnection(): Promise<true | string | undefined> {
        try {
            await request.get('https://api.deezer.com/infos');
            return true;
        } catch (e) {
            throw e;
        }
    }

    doAuthentication = async () => {
        if(this.config.data.accessToken === undefined) {
            throw new Error(`No access token is present. User interaction for authentication is required.`);
        }
        try {
            await this.callApi(request.get(`${this.baseUrl}/user/me`));
            return true;
        } catch (e) {
            throw e;
        }
    }

    getUpstreamRecentlyPlayed = async (options: RecentlyPlayedOptions = {}): Promise<PlayObject[]> => this.getRecentlyPlayed(options)

    getRecentlyPlayed = async (options: RecentlyPlayedOptions = {}) => {
        const resp = await this.callApi(request.get(`${this.baseUrl}/user/me/history?limit=${options.limit || 20}`));
        return resp.data.map((x: any) => DeezerSource.formatPlayObj(x)).sort(sortByOldestPlayDate);
    }

    callApi = async (req: any, retries = 0): Promise<any> => {
        const {
            maxRequestRetries = 1,
            retryMultiplier = DEFAULT_RETRY_MULTIPLIER
        } = this.config.options ?? {};

        req.query({
            access_token: this.config.data.accessToken,
            output: 'json'
           });
        try {
            const resp = await req;
            const {
                body = {},
                body: {
                    error,
                } = {}
            } = resp;
            if (error !== undefined) {
                const err = new Error(error.message);
                // @ts-expect-error TS(2339): Property 'type' does not exist on type 'Error'.
                err.type = error.type;
                // @ts-expect-error TS(2339): Property 'code' does not exist on type 'Error'.
                err.code = error.code;
                // @ts-expect-error TS(2339): Property 'response' does not exist on type 'Error'... Remove this comment to see the full error message
                err.response = resp;
                throw  err;
            }
            return body;
        } catch (e: any) {
            if(retries < maxRequestRetries) {
                const retryAfter = parseRetryAfterSecsFromObj(e) ?? (retryMultiplier * (retries + 1));
                this.logger.warn(`Request failed but retries (${retries}) less than max (${maxRequestRetries}), retrying request after ${retryAfter} seconds...`);
                await sleep(retryAfter * 1000);
                return await this.callApi(req, retries + 1)
            }
            const {
                message,
                response: {
                    status,
                    body: {
                        "subsonic-response": {
                            status: ssStatus,
                            error: {
                                code,
                                message: ssMessage,
                            } = {},
                        } = {},
                        "subsonic-response": ssResp
                    } = {},
                    text,
                } = {},
                response,
            } = e;
            const msg = response !== undefined ? `API Call failed: Server Response => ${ssMessage}` : `API Call failed: ${message}`;
            const responseMeta = ssResp ?? text;
            this.logger.error({status, response: responseMeta}, msg);
            throw e;
        }
    }

    protected getBackloggedPlays = async (options: RecentlyPlayedOptions = {}) => await this.getRecentlyPlayed({formatted: true, ...options})
}
