import dayjs from "dayjs";
import type { EventEmitter } from "events";
import normalizeUrl from 'normalize-url';
import { URL } from "url";
import { COMPONENT_AUTH_TYPE, type ComponentAuthType } from "../../core/Atomic.ts";
import type { PlayObject, PlayObjectMinimal } from "../../core/PlaySchema.ts";
import type {FormatPlayObjectOptions, InternalConfig} from "../common/infrastructure/Atomic.ts";
import type {JRiverFields, JRiverSourceConfig} from "../common/infrastructure/config/source/jriver.ts";
import { type Info, JRiverApiClient, PLAYER_STATE } from "../common/vendor/JRiverApiClient.ts";
import type {RecentlyPlayedOptions} from "./AbstractSource.ts";
import { MemoryPositionalSource } from "./MemoryPositionalSource.ts";
import { baseFormatPlayObj } from "../utils/PlayTransformUtils.ts";
import { creditsWithIds, isrcMeta, mbMeta, nameToCredit, namesToCredits } from "../../core/MusicMetadata.ts";
import { parseArtistCredits } from "../utils/StringUtils.ts";

/** Field names that match Picard's default tag names */
export const JRIVER_FIELDS_PRESETS: Record<string, JRiverFields> = {
    picard: {
        recordingMbid: 'MUSICBRAINZ_TRACKID',
        releaseMbid: 'MUSICBRAINZ_ALBUMID',
        artistMbids: 'MUSICBRAINZ_ARTISTID',
        artists: 'ARTISTS',
        isrc: 'ISRC'
    }
};

/**
 * Combine a fields preset with user-supplied field names.
 *
 * User values win over the preset and a field explicitly set to `undefined` does not erase a preset value.
 * */
export const resolveJRiverFields = (data: {fields?: JRiverFields, fieldsPreset?: string} = {}): JRiverFields => {
    const preset = data.fieldsPreset !== undefined ? JRIVER_FIELDS_PRESETS[data.fieldsPreset] : undefined;
    const defined = Object.fromEntries(Object.entries(data.fields ?? {}).filter(([, val]) => val !== undefined)) as JRiverFields;
    return {...preset, ...defined};
};

// JRiver list fields (artists, multi-value tags) are semi-colon separated
const splitList = (val: string): string[] => val.split(';').map(x => x.trim()).filter(x => x !== '');

export class JRiverSource extends MemoryPositionalSource {
    declare config: JRiverSourceConfig;

    url: URL;

    client: JRiverApiClient;
    clientReady: boolean = false;
    override authType: ComponentAuthType = COMPONENT_AUTH_TYPE.unattended;

    /** Resolved custom field names to request from JRiver and read metadata from */
    fields: JRiverFields;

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
                fields,
                fieldsPreset,
            } = {},
        } = config;
        this.fields = resolveJRiverFields({fields, fieldsPreset});
        this.url = JRiverSource.parseConnectionUrl(url);
        this.client = new JRiverApiClient(name, {...data, url: this.url.toString()}, {logger: this.logger});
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

    static formatPlayObj(obj: Info, options: FormatPlayObjectOptions & {version?: string, fields?: JRiverFields, ignoreSemicolonDelimiter?: boolean} = {}): PlayObject {
        const {newFromSource = true, fields = {}, ignoreSemicolonDelimiter = false} = options;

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

        /** Read a custom field as a non-empty string */
        const infoString = (key?: string): string | undefined => {
            if (key === undefined) {
                return undefined;
            }
            const val = obj[key];
            if (typeof val !== 'string') {
                return undefined;
            }
            const trimmed = val.trim();
            return trimmed === '' ? undefined : trimmed;
        };
        const artistStr = infoString(fields.artists) ?? Artist;
        let artists: string[] = [];
        if (artistStr !== undefined && artistStr.trim() !== '') {
            if (ignoreSemicolonDelimiter) {
                artists = [artistStr];
            } else {
                const parsed = parseArtistCredits(artistStr, [';']);
                if (parsed !== undefined) {
                    artists = [parsed.primary, ...(parsed.secondary ?? [])].map(x => x.trim()).filter(x => x !== '');
                }
            }
        }

        const artistMbidStr = infoString(fields.artistMbids);
        const recordingMbid = infoString(fields.recordingMbid);
        const releaseMbid = infoString(fields.releaseMbid);
        const isrc = infoString(fields.isrc);

        const album = Album === null || Album === '' ? undefined : Album;
        const length = Number.parseInt(DurationMS.toString()) / 1000;

        const play: PlayObjectMinimal = {
            data: {
                track: nameToCredit(Name, mbMeta(recordingMbid, 'recording'), isrcMeta(isrc)),
                album: nameToCredit(album, mbMeta(releaseMbid, 'release')),
                artists: creditsWithIds(namesToCredits(artists), artistMbidStr !== undefined ? splitList(artistMbidStr) : undefined, 'musicbrainz', 'artist'),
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
        const fieldNames = [...new Set(Object.values(this.fields).filter((x): x is string => x !== undefined))];
        const infoResp = await this.client.getInfo('-1', fieldNames);
        const {
            body: {
                data,
            } = {}
        } = infoResp;
        if(data !== undefined) {
            const {State} = data;
            if(State !== PLAYER_STATE.STOPPED) {
                play = [JRiverSource.formatPlayObj(data, {
                    version: this.client.version,
                    fields: this.fields,
                    ignoreSemicolonDelimiter: this.config.data.ignoreSemicolonDelimiter ?? false
                })];
            }
        }

        return await this.processRecentPlays(play);
    }

}
