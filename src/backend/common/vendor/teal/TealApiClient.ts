import { creditIsrc, creditMbid, isrcMeta, mbMeta } from "../../../../core/MusicMetadata.ts";
import { nameToCredit } from "../../../../core/MusicMetadata.ts";
import dayjs, { type Dayjs, type ManipulateType } from "dayjs";
import { type MBID, PARSED_FROM } from "../../../../core/Atomic.ts";
import type { PlayObject, PlayObjectMinimal, ScrobbleActionResult } from "../../../../core/PlaySchema.ts";
import { getRoot } from "../../../ioc.ts";
import { removeUndefinedKeys } from '../../../../core/DataUtils.ts';
import { baseFormatPlayObj } from "../../../utils/PlayTransformUtils.ts";
import type { MSCache } from "../../Cache.ts";
import type {AbstractApiOptions, PagelessListensTimeRangeOptions, PagelessTimeRangeListens, PagelessTimeRangeListensResult} from "../../infrastructure/Atomic.ts";
import type {ListRecord, RecordOptions, TealClientData, TealData} from "../../infrastructure/config/client/tealfm.ts";
import AbstractApiClient from "../AbstractApiClient.ts";
import { ATProtoAppApiClient } from "../atproto/ATProtoAppApiClient.ts";
import type { FmTealActorStatus, FmTealAlphaFeedPlay, FmTealFeedPlay } from "./lexicons/index.ts";
import { ScrobbleSubmitError, SimpleError } from "../../errors/MSErrors.ts";
import { getScrobbleTsSOCDateWithContext, usecToUnix } from "../../../utils/TimeUtils.ts";
import { musicServiceToCononical } from "../listenbrainz/lzUtils.ts";
import { parseRegexSingle } from "@foxxmd/regex-buddy-core";
import { decodeTid, generateTID } from "@ewanc26/tid";
import { UpstreamError } from "../../errors/UpstreamError.ts";
import type { ComAtprotoRepoCreateRecord, ComAtprotoRepoPutRecord } from '@atcute/atproto';
import { nowPlayingExpirationDuration } from "../../../scrobblers/AbstractScrobbleClient.ts";
import { isrcNoHyphens, sortByNewestPlayDate } from "../../../../core/PlayUtils.ts";
import { isGenericUri } from "@atcute/lexicons/syntax";
import { ATProtoUnauthenticatedApiClient } from "../atproto/ATProtoUnauthenticatedApiClient.ts";

type TealPlayRecord = FmTealAlphaFeedPlay.Main | FmTealFeedPlay.Main;

const TEAL_PLAY_COLLECTIONS = ['fm.teal.feed.play', 'fm.teal.alpha.feed.play'] as const;

const asMusicServiceUri = (musicService?: string): `${string}:${string}` | undefined => {
    if (musicService === undefined) {
        return undefined;
    }
    return isGenericUri(musicService) ? musicService : `https://${musicService}`;
};

export abstract class AbstractTealApiClient extends AbstractApiClient implements PagelessTimeRangeListens {

    declare config: TealData;

    declare client: ATProtoAppApiClient | ATProtoUnauthenticatedApiClient;

    cache: MSCache;

    constructor(name: any, config: TealData, options: AbstractApiOptions) {
        super('teal', name, config, options);
        this.cache = getRoot().items.cache();
    }

    getPaginatedUnitOfTime(): ManipulateType {
        return 'second';
    }

    async getPagelessTimeRangeListens(params: PagelessListensTimeRangeOptions): Promise<PagelessTimeRangeListensResult> {
        const {to, limit} = params;

        let cursor: string;
        if(to !== undefined) {
            cursor = generateTID(dayjs.unix(to).toISOString());
        }

        const responses = await Promise.all(TEAL_PLAY_COLLECTIONS.map(collection => this.client.get((client) => client.get('com.atproto.repo.listRecords', {
            params: {
                repo: this.client.userData.did,
                collection,
                limit,
                cursor
            }
        }))));

        const fromTimestamps: number[] = [],
              playSets: PlayObject[][] = [];

        for (const resp of responses) {
            if (!resp.ok) {
                throw new UpstreamError('Fetching records from PDS failed', {cause: resp.data});
            }
            if(resp.data.cursor !== undefined) {
                fromTimestamps.push(usecToUnix(decodeTid(resp.data.cursor).timestampUs));
            }
            playSets.push((resp.data.records as ListRecord<TealPlayRecord>[]).map(x => listRecordToPlay(x)));
        }

        const from = fromTimestamps.length > 0 ? fromTimestamps.reduce((earliest, current) => current < earliest ? current : earliest) : undefined;
        const plays = playSets.flat().sort(sortByNewestPlayDate)

        return {data: plays, meta: {to, from, limit, more: false, order: 'desc'}};
    }
}

export class TealApiUnauthenticatedClient extends AbstractTealApiClient {
    declare client: ATProtoUnauthenticatedApiClient;
    constructor(...args: ConstructorParameters<typeof AbstractTealApiClient>) {
        super(...args);
        const [name, config, options] = args;
        this.client = new ATProtoUnauthenticatedApiClient(name, config, {...options, logger: this.logger});
    }
}

export class TealApiAuthenticatedClient extends AbstractTealApiClient {
    declare client: ATProtoAppApiClient;
    constructor(name: any, config: TealClientData, options: AbstractApiOptions) {
        super(name, config, options);
        if(config.appPassword !== undefined) {
            this.client = new ATProtoAppApiClient(name, config, {...options, logger: this.logger});
        } else {
            throw new Error(`Must define either 'baseUri' or 'appPassword' in configuration!`);
        }
    }

    async createScrobbleRecord(record: FmTealFeedPlay.Main, rkeyPlayDate?: Dayjs): Promise<ScrobbleActionResult> {
        const input: ComAtprotoRepoCreateRecord.$input = {
            repo: this.client.userData.did,
            collection: 'fm.teal.feed.play',
            rkey: rkeyPlayDate !== undefined ? generateTID(rkeyPlayDate.toDate()) : undefined,
            record
        };
        try {
            const res =  await this.client.post((client) => client.post('com.atproto.repo.createRecord', {
                input,
                params: {}
                }));
            if(!res.ok) {
                throw new ScrobbleSubmitError(`Failed to create record for scrobble`, { payload: input, responseBody: {status: res.status, body: res.data } });
            }
            return {payload: input, response: res.data, createdAt: dayjs().toISOString()};
        } catch (e: any) {
            throw new ScrobbleSubmitError(`Failed to create record for scrobble`, { cause: e, payload: input, response: 'response' in e ? e.response : undefined });
        }
    }

    async updateStatusRecord(record: FmTealActorStatus.Main): Promise<ScrobbleActionResult> {
        const input: ComAtprotoRepoPutRecord.$input = {
            repo: this.client.userData.did,
            collection: "fm.teal.actor.status",
            rkey: "self",
            record
        };
        try {
            const res = await this.client.post((client) => client.post('com.atproto.repo.putRecord', {
                input,
                params: {}
            }));
            if(!res.ok) {
                throw new ScrobbleSubmitError(`Failed to update status record`, { payload: input, responseBody: {status: res.status, body: res.data } });
            }
            return {payload: input, response: res.data, createdAt: dayjs().toISOString()};
        } catch (e: any) {
            throw new ScrobbleSubmitError(`Failed to update status record`, { cause: e, payload: input, response: 'response' in e ? e.response : undefined });
        }
    }
}

/** Teal records store MBIDs as `mbid:<uuid>` URIs, our metadata (and Listenbrainz) need the bare uuid */
export const uriToMbid = (uri: string | undefined): string | undefined => uri?.replace(/^mbid:/, '');

export const recordToPlay = (record: TealPlayRecord, options: RecordOptions = {}): PlayObject => {
    const artists = record.artists ?? [];
    let musicService: string | undefined;
    if('musicServiceUri' in record) {
        musicService = record.musicServiceUri
    } else if(`musicServiceBaseDomain` in record) {
        musicService = record.musicServiceBaseDomain;
    }
    let origin: string | undefined;
    if('originUri' in record) {
        origin = record.originUri;
    } else if(`originUrl` in record) {
        origin = record.originUrl;
    }

    const play: PlayObjectMinimal = {
        data: {
            track: nameToCredit(record.trackName, mbMeta(uriToMbid(record.recordingMbId), 'recording'), isrcMeta(record.isrc)),
            artists: artists.filter(x => x.artistName !== undefined).map(x => nameToCredit(x.artistName, mbMeta(uriToMbid(x.artistMbId), 'artist'))),
            duration: record.duration,
            playDate: dayjs(record.playedTime),
            album: nameToCredit(record.releaseName, mbMeta(uriToMbid(record.releaseMbId), 'release')),
        },
        meta: {
            source: 'tealfm',
            parsedFrom: PARSED_FROM.history,
            musicService,
            playId: options.playId,
            url: {
                web: options.web,
                origin
            },
            user: options.user
        }
    };

    return baseFormatPlayObj(record, play);
}

export const playToStatusRecord = (play: PlayObject | undefined, notPlaying: boolean, position?: number): FmTealActorStatus.Main => {
    const item = notPlaying || play === undefined
        ? { trackName: "", artists: [] }
        : (() => {
            const {
                $type,
                musicServiceUri,
                originUri,
                trackDiscriminant,
                releaseDiscriminant,
                ...record
            } = playToRecord(play);
            return {
                ...record,
                musicServiceBaseDomain: musicServiceUri,
                originUrl: originUri
            };
        })();

    let expiry: Dayjs;
    if (notPlaying) {
        // if clearing status we set expiration as one minute in the past
        expiry = dayjs().subtract(1, 'minute');
    } else {
        expiry = dayjs().add(nowPlayingExpirationDuration({ play, position }));
    }

    return {
        $type: "fm.teal.actor.status",
        time: dayjs().toISOString(),
        expiry: expiry.toISOString(),
        item: {
            artists: [],
            ...item
        }
    };
};
export const mbidToUri = (mbid: MBID): MBIDURI => {
    return `mbid:${mbid}`;
};
export const mbidUriOrUndefined = (mbid?: MBID): undefined | MBIDURI => {
    if (mbid === undefined) {
        return undefined;
    }
    return mbidToUri(mbid);
};
export type MBIDURI = `mbid:${MBID}`;
export const playToRecord = (play: PlayObject): FmTealFeedPlay.Main => {
    const musicService = musicServiceToCononical(play.meta.musicService) ?? play.meta.musicService;

    if(play.data.track === undefined) {
        throw new SimpleError('Play must have a track title to be converted to a teal.fm record');
    }
    const isrc = creditIsrc(play.data.track);
    const record: FmTealFeedPlay.Main = {
        $type: "fm.teal.feed.play",
        trackName: play.data.track.name,
        artists: (play.data.artists ?? []).map(x => removeUndefinedKeys({ artistName: x.name, artistMbId: mbidUriOrUndefined(creditMbid(x, 'artist') as MBID) }, false)),
        duration: play.data.duration !== undefined ? Math.round(play.data.duration) : undefined,
        playedTime: getScrobbleTsSOCDateWithContext(play)[0].toISOString(),
        releaseName: play.data.album?.name,
        submissionClientAgent: `multi-scrobbler/${getRoot().items.version}`,
        musicServiceUri: asMusicServiceUri(musicService),
        originUri: isGenericUri(play.meta.url?.origin) ? play.meta.url?.origin : undefined,
        isrc: isrc !== undefined ? isrcNoHyphens(isrc) : undefined,
        trackMbId: mbidUriOrUndefined(creditMbid(play.data.track, 'track') as MBID),
        recordingMbId: mbidUriOrUndefined(creditMbid(play.data.track, 'recording') as MBID),
        releaseMbId: mbidUriOrUndefined(creditMbid(play.data.album, 'release') as MBID)
    };

    return record;
};
export const listRecordToPlay = (listRecord: ListRecord<TealPlayRecord>): PlayObject => {
    const opts: RecordOptions = {};
    const uriRes = parseRegexSingle(ATPROTO_URI_REGEX, listRecord.uri);
    if (uriRes !== undefined) {
        opts.web = `https://atproto.at/viewer?uri=${uriRes.named.resource}`;
        opts.playId = uriRes.named.tid;
        opts.user = uriRes.named.did;
    }
    return recordToPlay(listRecord.value, opts);
};
/** The rkey (tid) of a teal play record AT URI, IE the playId its mirrored record gets */
export const tealUriToRkey = (uri: string): string | undefined => parseRegexSingle(ATPROTO_URI_REGEX, uri)?.named.tid;
export const ATPROTO_URI_REGEX = new RegExp(/at:\/\/(?<resource>(?<did>did.*?)\/fm.teal(?:\.alpha)?\.feed.play\/(?<tid>.*))/);
