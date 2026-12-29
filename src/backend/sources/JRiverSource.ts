import dayjs from "dayjs";
import type { EventEmitter } from "events";
import normalizeUrl from 'normalize-url';
import { URL } from "url";
import { COMPONENT_AUTH_TYPE, type ComponentAuthType } from "../../core/Atomic.ts";
import type { PlayObject, PlayObjectMinimal } from "../../core/PlaySchema.ts";
import type {FormatPlayObjectOptions, InternalConfig} from "../common/infrastructure/Atomic.ts";
import { FIELDS_PRESETS, type JRiverFields, type JRiverSourceConfig } from "../common/infrastructure/config/source/jriver.ts";
import { type Info, JRiverApiClient, PLAYER_STATE } from "../common/vendor/JRiverApiClient.ts";
import type {RecentlyPlayedOptions} from "./AbstractSource.ts";
import { MemoryPositionalSource } from "./MemoryPositionalSource.ts";
import { baseFormatPlayObj } from "../utils/PlayTransformUtils.ts";
import { creditsWithIds, isrcMeta, mbMeta, nameToCredit, namesToCredits } from "../../core/MusicMetadata.ts";
import { REGEX_ISRC_HYPHENS, REGEX_ISRC_NO_HYPHENS } from "../../core/PlayUtils.ts";
import { getNonEmptyString } from "../utils.ts";

const parseFieldList = (value: string | undefined): string[] => {
    if (value === undefined) {
        return [];
    }
    return value.split(';').map(x => x.trim()).filter(x => x !== '');
}

export class JRiverSource extends MemoryPositionalSource {
    declare config: JRiverSourceConfig;

    url: URL;

    client: JRiverApiClient;
    fields: JRiverFields;
    clientReady: boolean = false;
    override authType: ComponentAuthType = COMPONENT_AUTH_TYPE.unattended;

    constructor(name: any, config: JRiverSourceConfig, internal: InternalConfig, emitter: EventEmitter) {
        const {
            data,
        } = config;
        const {
            ...rest
        } = data || {};
        super('jriver', name, {...config, data: {...rest}}, internal, emitter);

        const {
            data: {
                url = 'http://localhost:52199/MCWS/v1/',
                fieldsPreset,
                fields
            } = {},
        } = config;
        this.url = JRiverSource.parseConnectionUrl(url);
        this.fields = {...(fieldsPreset !== undefined ? FIELDS_PRESETS[fieldsPreset] : {}), ...fields};
        this.client = new JRiverApiClient(name, {...data, url: this.url.toString(), fields: this.fields}, {logger: this.logger});
        this.requiresAuth = true;
        this.canPoll = true;
        this.multiPlatform = true;
    }

    static parseConnectionUrl(val: string) {
        const normal = normalizeUrl(val, {removeTrailingSlash: true, normalizeProtocol: true})
        const url = new URL(normal);

        if (url.port === null || url.port === '') {
            url.port = '52199';
        }
        if (url.pathname === '/') {
            url.pathname = '/MCWS/v1/';
        } else if (url.pathname === '/MCWS/v1') {
            url.pathname = '/MCWS/v1/';
        }
        return url;
    }

    protected async doBuildInitData(): Promise<true | string | undefined> {
        const {
            data: {
                url
            } = {}
        } = this.config;
        this.logger.verbose(`Config URL: '${url ?? '(None Given)'}' => Normalized: '${this.url.toString()}'`)
        return true;
    }

    protected async doCheckConnection(): Promise<true | string | undefined> {
        try {
            return await this.client.testConnection();
        } catch (e) {
            throw e;
        }
    }

    doAuthentication = async () => {
        try {
            const resp = await this.client.testAuth();
            this.clientReady = true;
            return true;
        } catch (e) {
            throw e;
        }
    }

    static formatPlayObj(obj: Info, options: FormatPlayObjectOptions & {version?: string, fields?: JRiverFields} = {}): PlayObject {
        const {newFromSource = true, fields = {}} = options;

        const {
            Artist,
            Album,
            Name,
            DurationMS,
            PositionMS: trackProgressPosition,
            FileKey,
            ZoneID,
            ZoneName,
        } = obj;

        const fieldValue = (names: string | string[] = []) => [names].flat()
            .map(name => getNonEmptyString((obj as Info & Record<string, unknown>)[name]))
            .find(value => value !== undefined);

        const listedArtists = parseFieldList(fieldValue(fields.artists));
        const artistMbids = parseFieldList(fieldValue(fields.artistMbids));
        const isrc = fieldValue(fields.isrc);
        // tags can contain something else (EX catalog number) and Clients throw on an invalid ISRC
        const validIsrc = isrc !== undefined && (REGEX_ISRC_HYPHENS.test(isrc) || REGEX_ISRC_NO_HYPHENS.test(isrc)) ? isrc : undefined;

        let artists: string[] = [];
        if (listedArtists.length > 0) {
            artists = listedArtists;
        } else if (Artist !== null && Artist !== undefined) {
            artists = [Artist];
        }
        const album = Album === null || Album === '' ? undefined : Album;
        const length = Number.parseInt(DurationMS.toString()) / 1000;

        const play: PlayObjectMinimal = {
            data: {
                track: nameToCredit(Name, mbMeta(fieldValue(fields.recordingMbid), 'recording'), isrcMeta(validIsrc)),
                album: nameToCredit(album, mbMeta(fieldValue(fields.releaseMbid), 'release')),
                artists: creditsWithIds(namesToCredits(artists), artistMbids, 'musicbrainz', 'artist'),
                duration: Math.round(length),
                playDate: dayjs()
            },
            meta: {
                source: 'mopidy',
                mediaPlayerName: 'JRiver',
                mediaPlayerVersion: options.version,
                trackId: FileKey,
                newFromSource,
                trackProgressPosition: trackProgressPosition !== undefined ? Math.round(Number.parseInt(trackProgressPosition.toString()) / 1000) : undefined,
                deviceId: `Zone${ZoneID}${ZoneName !== undefined ? `-${ZoneName}` : ''}`,
            }
        }
        return baseFormatPlayObj(obj, play);
    }

    getRecentlyPlayed = async (options: RecentlyPlayedOptions = {}) => {
        if (!this.clientReady) {
            this.logger.warn('Cannot actively poll since client is not connected.');
            return [];
        }

        let play: PlayObject[] = [];

        //should it use zones?
        //const zoneResp = await this.client.getZones();
        const infoResp = await this.client.getInfo();
        const {
            body: {
                data,
            } = {}
        } = infoResp;
        if(data !== undefined) {
            const {State} = data;
            if(State !== PLAYER_STATE.STOPPED) {
                play = [JRiverSource.formatPlayObj(data, {version: this.client.version, fields: this.fields})];
            }
        }

        return await this.processRecentPlays(play);
    }

}
