/**
 * Zod schemas for PlayObject and SourcePlayerObj, and the Play types derived from them.
 *
 * Only depends on Atomic.ts, which must never import from this module.
 *
 * Date fields use the `zDayjs` codec so one schema describes both shapes:
 *
 * * `z.output<>` = backend shape, dates are `Dayjs`
 * * `z.input<>` = JSON shape, dates are ISO8601 strings
 *
 * Use `.decode()` (JSON -> backend) and `.encode()` (backend -> JSON) to convert between them.
 *
 * * `*Schema` = strict full shape, used for types
 * * `playObjectInternalSchema` = loose version of the full shape used for (de)serializing stored/received plays so unknown keys are kept
 * * `public*Schema` = subset of full shape that is safe to expose to users (docs, payloads). Use `toPublicPlay`/`toPublicPlayer` to redact objects to this shape.
 * */
import dayjs, { type Dayjs } from "dayjs";
import type { ErrorObject } from "serialize-error";
import type { Merge, RequiredKeys } from "ts-essentials";
import * as z from "zod";
import { maybeNumberFromString } from "./ZodUtils.ts";
import {
    creditSchema,
    parsedFromSchema,
    parseRecordSchema,
    type DateLike,
    type LifecycleInput,
    type LifecycleStep,
    type PlayObjectIncludeTypes,
    type ScrobblePayload,
    type ScrobbleResponse,
    type ScrobbleTsSOC,
    type TrackMeta,
} from "./Atomic.ts";

/**
 * ISO8601 string <-> Dayjs
 *
 * An invalid Dayjs serializes to null (same as Dayjs.toJSON) so null is accepted and decoded to undefined.
 * Stored plays may already contain these nulls.
 * */
export const zDayjs = z.codec(
    z.iso.datetime({offset: true, local: true}).meta({format: 'date-time'}).nullable().meta({description: 'ISO8601 timestamp', examples: ['2026-11-13T14:05:00.000Z']}),
    // meta makes the output side describable as JSON Schema (OpenAPI responses are generated from the output side)
    z.custom<Dayjs>((v) => v === undefined || dayjs.isDayjs(v)).meta({type: 'string', format: 'date-time'}),
    {
        // ponytail: null decodes to undefined even for required dates (listen range timestamps) so the type lies for broken data only
        decode: (s) => (s === null ? undefined : dayjs(s)) as Dayjs,
        encode: (d) => d === undefined || !d.isValid() ? null : d.toISOString(),
    }
);

/** Like zDayjs but without null tolerance, for request input rather than stored data */
export const zDayjsStrict = z.codec(
    z.iso.datetime({offset: true, local: true}).meta({format: 'date-time', description: 'ISO8601 timestamp', examples: ['2026-11-13T14:05:00.000Z']}),
    z.custom<Dayjs>(dayjs.isDayjs).meta({type: 'string', format: 'date-time'}),
    {
        decode: (s) => dayjs(s),
        encode: (d) => d.toISOString(),
    }
);

/** ISO8601 timestamp that is a string in both JSON and backend shapes */
const isoString = z.string().meta({format: 'date-time', examples: ['2026-11-13T14:05:00.000Z']});

export const playProgressSchema = z.object({
    timestamp: zDayjs,
    position: z.number().optional().meta({description: 'Position in the track, in seconds'}),
    positionPercent: z.number().optional().meta({description: 'Position in the track, as a percentage of duration'}),
});

export const listenRangeSchema = z.object({
    start: playProgressSchema,
    end: playProgressSchema,
});

export const playDataSchema = z.object({
    track: creditSchema.optional(),
    artists: creditSchema.array().optional(),
    albumArtists: creditSchema.array().optional(),
    album: creditSchema.optional(),
    /**
     * The length of the track, in seconds
     * */
    duration: maybeNumberFromString.pipe(z.number().nonnegative().optional()).optional().meta({description: 'The length of the track, in seconds'}),
    // free-form, can be large
    meta: z.custom<TrackMeta>().optional(),
    /**
     * The date the track was played at
     * */
    playDate: zDayjs.optional().meta({description: 'The date the track was played at'}),
    playDateCompleted: zDayjs.optional().meta({description: 'When the track finished playing'}),
    /** Number of seconds the track was listened to */
    listenedFor: z.number().nonnegative().optional().meta({description: 'Number of seconds the track was listened to'}),
    listenRanges: listenRangeSchema.array().optional().meta({description: 'Ranges of the track that were listened to'}),
    repeat: z.boolean().optional().meta({description: 'Play was detected as a repeat of the previous play'}),
}).meta({id: 'PlayData'});

export const playMetaUrlStrictSchema = z.object({
    /**
     * The URL where this track can be found for the serice it was created from
     *
     * IE
     *
     * * Spotify Source <-- url to spotify track
     * * Maloja Client <--- url to specific scrobble
     */
    web: z.string().optional().meta({description: 'The URL where this track can be found for the service it was created from. IE Spotify Source = url to spotify track, Maloja Client = url to specific scrobble'}),
    /**
     * The URL where this play was originally played
     *
     * IE Frank Sinatra - My way FROM youtube.com <-- URL pointing to specific video
     */
    origin: z.string().optional().meta({description: 'The URL where this play was originally played. IE Frank Sinatra - My way FROM youtube.com = URL pointing to specific video'}),
});

export const playMetaSchema = z.object({
    source: z.string().optional().meta({description: 'Type of Source that discovered this play'}),
    sourceSOT: z.enum(['player', 'history', 'ingress']).optional(),
    seenAt: zDayjs.optional().meta({description: 'When Multi-Scrobbler first saw this play'}),
    /*
    * If applicable, the name of the Service providing the track (Spotify, Tidal, etc...)
    */
    musicService: z.string().optional().meta({description: 'If applicable, the name of the Service providing the track (Spotify, Tidal, etc...)'}),
    /**
     * Specifies from what facet/data from the source this play was parsed from IE player, backlog, now playing, etc...
     * */
    parsedFrom: parsedFromSchema.optional().meta({description: 'Specifies from what facet/data from the source this play was parsed from IE player, backlog, now playing, etc...'}),
    /**
     * Unique ID for this track, given by the Source
     * */
    trackId: z.string().optional().meta({description: 'Unique ID for this track, given by the Source'}),
    /**
     * Atomic ID for this instance of played tracked IE a unique ID for "this track played at this time"
     * */
    playId: z.string().optional().meta({description: 'Atomic ID for this instance of played tracked IE a unique ID for "this track played at this time"'}),
    newFromSource: z.boolean().optional(),
    jobId: z.int().optional().meta({description: 'Import job that exported this play to a Client'}),
    mirrorPlayId: z.int().optional().meta({description: 'Mirror row a job exported this play from'}),
    url: playMetaUrlStrictSchema.optional(),
    user: z.string().optional(),
    mediaType: z.string().optional(),
    server: z.string().optional(),
    library: z.string().optional(),
    /**
     * The position the "player" is at in the track at the time the play was reported, in seconds
     * */
    trackProgressPosition: z.number().optional().meta({description: 'The position the "player" is at in the track at the time the play was reported, in seconds'}),
    /*
    * Name of the media player (program)
    */
    mediaPlayerName: z.string().optional().meta({description: 'Name of the media player (program)'}),
    /*
    * Version of the media player (program)
    */
    mediaPlayerVersion: z.string().optional().meta({description: 'Version of the media player (program)'}),
    /**
     * A unique identifier for the device playing this track
     * */
    deviceId: z.string().optional().meta({description: 'A unique identifier for the device playing this track'}),
    /** The ID/Key for individual sessions on a device/platform */
    sessionId: z.string().optional().meta({description: 'The ID/Key for individual sessions on a device/platform'}),
    nowPlaying: z.boolean().optional(),
    scrobbleTsSOC: z.union([z.literal(1), z.literal(2)]).optional().meta({description: 'Whether the play timestamp marks the start (1) or end (2) of the play'}),
    comment: z.string().optional(),
    /** Was the component activitely monitoring when this Play was created? */
    wasMonitored: z.boolean().optional().meta({description: 'Was the component activitely monitoring when this Play was created?'}),
    lifecycleInputs: z.custom<LifecycleInput>().array().optional(),
    /** Set by a transformer to override the flow/action of its Stage. Moved onto the step, then removed */
    stageOutcome: z.custom<Pick<LifecycleStep, 'flowResult' | 'flowReason' | 'actionResult' | 'actionReason'>>().optional(),
    /** Carries parse decisions until the play is persisted, then moved to a 'parse' PlayEvent */
    parseRecord: parseRecordSchema.optional(),
    playlistId: z.string().optional().meta({description: 'ID of the playlist the track was played from'}),
    playlistName: z.string().optional().meta({description: 'Name of the playlist the track was played from'}),
    /**
     * The listen tracker listen this Play was created from (Plays from a Source's player only).
     *
     * Two Plays with the same `tracker` and a different `seq` are always separate listens, so they are never duplicates of each other.
     * See PlayerTrackerSchema.ts
     * */
    listen: z.object({
        /** Unique ID of the tracker (player) instance */
        tracker: z.string(),
        /** Listen number within the tracker */
        seq: z.int(),
        /** Why the listen started (new, loop, replay, restart, seekBack, inferred) */
        startReason: z.string(),
        /** observed = tracked from real progress reports, inferred = created from single events by inferred progress */
        basis: z.string(),
    }).optional().meta({description: 'The player listen this Play was created from'}),
    /**
     * Carries the listen tracker replay (PlayerReplayJson) until the play is persisted, then moved to a 'playerReplay' PlayEvent.
     * Typed loosely because PlayerTrackerSchema is built from this module.
     * */
    playerReplay: z.custom<object>().optional(),
}).meta({id: 'PlayMeta'});

/** Play without original/scrobble. Used for plays nested inside another play's original/scrobble */
export const playObjectMinimalSchema = z.object({
    id: z.int().optional(),
    uid: z.string().optional(),
    data: playDataSchema,
    meta: playMetaSchema,
}).meta({id: 'PlayMinimal'});

export const playOriginalSchema = z.object({
    /** raw data from the Source, passed through untouched */
    data: z.custom<object>().optional().meta({description: 'Original data from the Source the play was created from'}),
    play: playObjectMinimalSchema.optional().meta({description: 'The play before any transforms were applied'}),
});

/** outcome of matching this Play against existing scrobbles */
export const playMatchResultSchema = z.object({
    /** did the play matxh an existing play? */
    match: z.boolean().meta({description: 'did the play matxh an existing play?'}),
    /** confidence of match, out of ~100. 90+ is high confidence */
    score: z.number().meta({description: 'confidence of match, out of ~100. 90+ is high confidence'}),
    /** score calculation summaries for each Play part analyzed */
    breakdowns: z.string().array().meta({description: 'score calculation summaries for each Play part analyzed'}),
    /** why or why not the play matched */
    reason: z.string().optional().meta({description: 'why or why not the play matched'}),
    closestMatchedPlay: playObjectMinimalSchema.optional(),
    transformedPlay: playObjectMinimalSchema.optional(),
    summary: z.string().optional(),
    createdAt: isoString,
}).meta({id: 'PlayMatchResult', description: 'outcome of matching this Play against existing scrobbles'});

/** scrobble action plus the match result before scrobbling */
export const scrobbleResultSchema = z.object({
    match: playMatchResultSchema.optional(),
    /** The raw/json payload sent to the downstream scrobble service */
    payload: z.custom<ScrobblePayload>().optional().meta({description: 'raw/json payload sent to the downstream scrobble service'}),
    /** anomalies returned from the scrobble service, or detected by MS, that did not stop scrobbling but look suspicious */
    warnings: z.string().array().optional().meta({description: 'anomalies returned from the scrobble service, or detected by MS, that did not stop scrobbling but look suspicious'}),
    error: z.custom<Error | ErrorObject>().optional(),
    /** raw/json response from the scrobble service */
    response: z.custom<ScrobbleResponse>().optional().meta({description: 'raw/json response from the scrobble service'}),
    /** if service responded with data, the result of merging this corrected data into MS's play */
    mergedScrobble: playObjectMinimalSchema.optional().meta({description: 'if service responded with data, the result of merging this corrected data into MS\'s play'}),
    createdAt: zDayjs.optional(),
}).meta({id: 'ScrobbleResult', description: 'scrobble action plus the match result before scrobbling'});

export const playObjectSchema = playObjectMinimalSchema.extend({
    original: playOriginalSchema.optional(),
    scrobble: scrobbleResultSchema.optional(),
}).meta({id: 'Play'});

// Loose versions of the schemas above, used for (de)serializing stored/received plays so unknown keys are passed through as-is.
// ponytail: nested plays are loose minimal plays, so original/scrobble on a nested play are passed through without converting dates. Nothing reads them, types don't expose them.
const playMinimalInternalSchema = playObjectMinimalSchema.extend({
    data: playDataSchema.loose(),
    meta: playMetaSchema.extend({url: playMetaUrlStrictSchema.loose().optional()}).loose(),
}).loose();
const playMatchResultInternalSchema = playMatchResultSchema.extend({
    closestMatchedPlay: playMinimalInternalSchema.optional(),
    transformedPlay: playMinimalInternalSchema.optional(),
}).loose();

export const playObjectInternalSchema = playMinimalInternalSchema.extend({
    original: playOriginalSchema.extend({play: playMinimalInternalSchema.optional()}).loose().optional(),
    scrobble: scrobbleResultSchema.extend({
        match: playMatchResultInternalSchema.optional(),
        mergedScrobble: playMinimalInternalSchema.optional(),
    }).loose().optional(),
}).loose().meta({id: 'PlayLoose'});

export const sourcePlayerSchema = z.object({
    /** unique tuple identifying user and device */
    platformId: z.string().meta({description: 'unique tuple identifying user and device'}),
    /** full play/scrobble object information */
    play: playObjectSchema.optional().meta({description: 'full play/scrobble object information'}),
    playFirstSeenAt: isoString.optional().meta({description: 'ISO8601 timestamp'}),
    /** last time play was updated in MS */
    playLastUpdatedAt: isoString.optional().meta({description: 'last time play was updated in MS'}),
    /** last time player self-reported it was updated at */
    playerLastUpdatedAt: isoString.meta({description: 'last time player self-reported it was updated at'}),
    /** when this specific play/player was created */
    createdAt: z.number().optional().meta({description: 'when this specific play/player was created'}),
    /** player poisition */
    position: z.number().optional().meta({description: 'player position, in seconds'}),
    listenedDuration: z.number().meta({description: 'Seconds the current track has been listened to'}),
    /** if player is mirroring generic now-playing (from upstream LZ/LFM client) */
    nowPlayingMode: z.boolean().optional().meta({description: 'if player is mirroring generic now-playing (from upstream LZ/LFM client)'}),
    /** status of player */
    status: z.object({
        /** what player reported: paused, playing, stopped, unknown  */
        reported: z.string().meta({description: 'what player reported: paused, playing, stopped, unknown'}),
        /** what MS has derived from watching player behavior: paused, playing, stopped, unknown  */
        calculated: z.string().meta({description: 'what MS has derived from watching player behavior: paused, playing, stopped, unknown'}),
        /** When player has not reported any new updates for N seconds */
        stale: z.boolean().meta({description: 'When player has not reported any new updates for N seconds'}),
        /** When player has not reported any new updates for N * 2 seconds */
        orphaned: z.boolean().meta({description: 'When player has not reported any new updates for N * 2 seconds'}),
    }).meta({description: 'status of player'}),
}).meta({id: 'Player'});

// Types
//
// Play types are derived from the schemas above.

/** Selects the JSON (`z.input`, string dates) or backend (`z.output`, Dayjs dates) side of a codec schema. Distributes over DateLike. */
export type DateSide<D extends DateLike, S extends z.ZodType> = D extends string ? z.input<S> : z.output<S>;

export interface TrackStringOptions<T = string> {
    include?: PlayObjectIncludeTypes[]
    transformers?: {
        artists?: (a: string[]) => T | string
        album?: (t: string | undefined, data: AmbPlayObject, hasExistingParts?: boolean) => T | string | undefined
        track?: (t: string | undefined, data: AmbPlayObject, hasExistingParts?: boolean) => T | string
        time?: (t: Dayjs | undefined, i?: ScrobbleTsSOC) => T | string
        timeFromNow?: (t: Dayjs | undefined) => T | string | undefined
        comment?: (c: string | undefined) => T | string | undefined
        platform?: (d: string | undefined, u: string | undefined, s: string | undefined) => T | string | undefined
        reducer?: (arr: (T | string | undefined)[]) => T //(acc: T, curr: T | string) => T
    }
}

export type PlayProgressAmb<D extends DateLike = Dayjs> = DateSide<D, typeof playProgressSchema>;

export interface PlayProgress extends z.output<typeof playProgressSchema> {
    timestamp: Dayjs
}

export interface PlayProgressPositional extends PlayProgress {
    position: number
}

export type ListenRangeDataAmb<D extends DateLike = Dayjs> = DateSide<D, typeof listenRangeSchema>;

export interface ListenRangeData extends z.output<typeof listenRangeSchema> {
    start: PlayProgress
    end: PlayProgress
}

export type PlayData<D extends DateLike = Dayjs> = DateSide<D, typeof playDataSchema>;

export type PlayMeta<D extends DateLike = Dayjs, T = {}> = Merge<PlayMetaBase<D>, T>;

export type PlayMetaBase<D extends DateLike = Dayjs> = DateSide<D, typeof playMetaSchema>;

/** scrobble action plus the match result before scrobbling */
export type ScrobbleResult<D extends DateLike = Dayjs> = DateSide<D, typeof scrobbleResultSchema>;

export interface PlayLifecycle<D extends DateLike = Dayjs> {
    input?: object
    original?: PlayObjectMinimal<D>
    steps: LifecycleStep[]
    scrobble?: ScrobbleResult<D>
}

export interface ScrobbleActionResult<D extends DateLike = Dayjs> {
    payload: ScrobblePayload, 
    response?: ScrobbleResponse, 
    mergedScrobble?: AmbPlayObject<D>
    warnings?: string[]
    createdAt: string
}

export type PlayMatchResult<D extends DateLike = Dayjs> = DateSide<D, typeof playMatchResultSchema>;

export type PlayOriginal<D extends DateLike = Dayjs> = DateSide<D, typeof playOriginalSchema>;

export type AmbPlayObject<D extends DateLike = Dayjs, T = {}> = D extends string
    ? Merge<z.input<typeof playObjectSchema>, {meta: PlayMeta<string, T>}>
    : Merge<z.output<typeof playObjectSchema>, {meta: PlayMeta<Dayjs, T>}>;

export type AmbPlayObjectMinimal<D extends DateLike = Dayjs, T = {}> = Pick<AmbPlayObject<D,T>, RequiredKeys<AmbPlayObject<D>>> & Pick<AmbPlayObject<D,T>, 'id' | 'uid'>;

export const isPlayObject = (obj: object): obj is PlayObject => {
   return obj !== undefined && obj !== null &&  'data' in obj && typeof obj.data === 'object' && 'meta' in obj && typeof obj.meta === 'object';
}

export type PlayObject<T = {}> = AmbPlayObject<Dayjs,T>;

/** PlayObject that is known to have a playDate */
export type DatedPlayObject<T = {}> = PlayObject<T> & { data: { playDate: Dayjs } };

export type PlayObjectMinimal<D extends DateLike = Dayjs, T = {}> = AmbPlayObjectMinimal<D,T>;

export type JsonPlayObject = AmbPlayObject<string>;

export interface ObjectPlayData extends PlayData {
    playDate?: Dayjs
    playDateCompleted?: Dayjs
}

export type SourcePlayerObj<D extends DateLike = Dayjs> = Merge<DateSide<D, typeof sourcePlayerSchema>, {
    /** full play/scrobble object information */
    play?: AmbPlayObject<D>
}>;

export type SourcePlayerJson = SourcePlayerObj<string>;

export type NowPlayingUpdateThreshold = (play?: PlayObject) => number;

// Public subsets
//
// Built with pick (allowlist) so new schema keys are never public by default.
// Every schema key must be listed as either public (picked) or internal (*InternalKeys) or the key checks below fail.
//
// Must NOT contain looseObject, catchall, record, custom, or any -- encoding with these schemas is how objects are redacted and those pass through unknown keys.

type PlayDataInternalKeys = 'meta';
export const publicPlayDataSchema = playDataSchema.pick({
    track: true, artists: true, albumArtists: true, album: true, duration: true,
    playDate: true, playDateCompleted: true, listenedFor: true, listenRanges: true, repeat: true,
});

type PlayMetaInternalKeys = 'sourceSOT' | 'scrobbleTsSOC' | 'comment' | 'wasMonitored' | 'lifecycleInputs' | 'parseRecord' | 'jobId' | 'mirrorPlayId' | 'listen' | 'playerReplay' | 'stageOutcome';
export const publicPlayMetaSchema = playMetaSchema.pick({
    source: true, seenAt: true, musicService: true, parsedFrom: true, trackId: true, playId: true, newFromSource: true,
    user: true, mediaType: true, server: true, library: true, trackProgressPosition: true, mediaPlayerName: true,
    mediaPlayerVersion: true, deviceId: true, sessionId: true, nowPlaying: true, url: true, playlistId: true, playlistName: true,
});

type PlayInternalKeys = 'id' | 'original' | 'scrobble';
export const publicPlaySchema = z.object({
    uid: playObjectSchema.shape.uid,
    data: publicPlayDataSchema,
    meta: publicPlayMetaSchema,
}).meta({title: 'Play'});

type PlayerInternalKeys = 'nowPlayingMode';
export const publicPlayerSchema = sourcePlayerSchema.omit({play: true, nowPlayingMode: true}).extend({
    play: publicPlaySchema.optional(),
}).meta({title: 'Player'});

/** JSON shape of a public Play */
export type PublicPlay = z.input<typeof publicPlaySchema>;
/** JSON shape of a public Player */
export type PublicPlayer = z.input<typeof publicPlayerSchema>;

/** Redact a Play to only its public shape, as JSON. Throws if the Play does not validate. */
export const toPublicPlay = (play: PlayObject): PublicPlay => publicPlaySchema.encode(play);

/** Redact a Player (and its Play) to only its public shape, as JSON. Throws if the Player does not validate. */
export const toPublicPlayer = (player: SourcePlayerObj): PublicPlayer => publicPlayerSchema.encode(player);

// every schema key is classified as public or internal. A compile error here means a public schema needs updating.
type KeyDiff<A, B> = [Exclude<keyof A, keyof B>, Exclude<keyof B, keyof A>] extends [never, never] ? true : {missingFromPublic: Exclude<keyof A, keyof B>, notInSchema: Exclude<keyof B, keyof A>};
const keyChecks: [
    KeyDiff<z.output<typeof playDataSchema>, z.output<typeof publicPlayDataSchema> & Record<PlayDataInternalKeys, unknown>>,
    KeyDiff<z.output<typeof playMetaSchema>, z.output<typeof publicPlayMetaSchema> & Record<PlayMetaInternalKeys, unknown>>,
    KeyDiff<z.output<typeof playObjectSchema>, z.output<typeof publicPlaySchema> & Record<PlayInternalKeys, unknown>>,
    KeyDiff<z.output<typeof sourcePlayerSchema>, z.output<typeof publicPlayerSchema> & Record<PlayerInternalKeys, unknown>>,
] = [true, true, true, true];
void keyChecks;
