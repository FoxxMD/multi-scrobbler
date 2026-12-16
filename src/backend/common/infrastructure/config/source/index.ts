import * as z from "zod";
import { BYTE_SIZE_REGEX } from "../../../../../core/Atomic.ts";
import {requestRetryOptionsSchema, commonConfigSchema, monitorOptionsSchema, deadLetterOptionsSchema} from "../common.ts";
import {retentionConfigDurationValueSchema} from "../database.ts";
import {type PlayTransformConfig, playTransformSchema} from "../../../transforms/stageSchemas.ts";
import type { PipeUnwrapDirection } from "../../../../utils/ZodUtils.ts";

export const sourceRetryOptionsSchema = z.object({
    ...requestRetryOptionsSchema.shape,
    /**
     * default # of automatic polling restarts on error
     *
     * @default 5
     * @examples [5]
     * */
    maxPollRetries: z.number().optional().meta({
        description: "default # of automatic polling restarts on error",
        default: 5,
        examples: [5]
    }),
});

export type SourceRetryOptions = z.infer<typeof sourceRetryOptionsSchema>;

export const scrobbleThresholdsSchema = z.object({
    /**
     * The number of seconds a track has been listened to before it should be considered scrobbled.
     *
     * Set to null to disable.
     *
     * @see https://www.last.fm/api/scrobbling (When is a scrobble a scrobble?)
     * @seehttps://github.com/krateng/maloja/blob/master/API.md#scrobbling-guideline
     *
     * @default 240
     * @examples [240]
     * */
    duration: z.union([z.number(), z.null()]).optional().meta({
        description: "The number of seconds a track has been listened to before it should be considered scrobbled.",
        default: 240,
        examples: [240]
    }),
    /**
     * The percentage (as an integer) of a track that should have been seen played before it should be scrobbled. Only used if the Source provides information about how long the track is.
     *
     * Set to null to disable.
     *
     * NOTE: This should be used with care when the Source is a "polling" type (has an 'interval' property). If the track is short and the interval is too high MS may ignore the track if percentage is high because it had not "seen" the track for long enough from first discovery, even if you have been playing the track for longer.
     *
     * @see https://www.last.fm/api/scrobbling (When is a scrobble a scrobble?)
     * @see https://github.com/krateng/maloja/blob/master/API.md#scrobbling-guideline
     *
     * @default 50
     * @examples [50]
     * */
    percent: z.union([z.number(), z.null()]).optional().meta({
        description: "The percentage (as an integer) of a track that should have been seen played before it should be scrobbled.",
        default: 50,
        examples: [50]
    }),
});

export type ScrobbleThresholds = z.infer<typeof scrobbleThresholdsSchema>;

export const logLevelSchema = z.enum(["silent", "fatal", "error", "warn", "info", "log", "verbose", "debug", "trace"]);

export const fileLogOptionsSchema = z.object({
    size: z.union([z.number(), z.string()]).optional(),
    frequency: z.union([z.literal('daily'), z.literal('hourly'), z.number()]).optional(),
    timestamp: z.union([z.literal('unix'), z.literal('iso'), z.literal('auto')]).optional(),
    path: z.union([z.string(), z.custom<() => string>((val) => typeof val === 'function')]).optional(),
    level: z.union([logLevelSchema, z.literal(false)]).optional(),
});

/** For ingress Sources that accept a request body */
export const maxBodySizeSchema = z.string()
    .regex(BYTE_SIZE_REGEX, {message: "Must be a number followed by a unit (B, KB, MB, GB), EX '2MB'"})
    .optional()
    .meta({
        description: "The largest request body this Source accepts, as a number and a unit (B, KB, MB, GB, case-insensitive). If not set, the limit is 100KB.",
        examples: ['2MB']
    });

export const commonSourceOptionsSchema = z.object({
    ...monitorOptionsSchema.shape,
    ...sourceRetryOptionsSchema.shape,
    ...deadLetterOptionsSchema.shape,
    /**
     * * If this source has INGRESS to MS (sends a payload, rather than MS GETTING requesting a payload) then setting this option to true will make MS log the payload JSON to DEBUG output
     * * If this source is POLLING then it will log the raw data for each unique track/response the first time it is seen
     *
     * @default false
     * @examples [false]
     * */
    logPayload: z.boolean().optional().meta({
        description: "If this source has INGRESS to MS (sends a payload, rather than MS GETTING requesting a payload) then setting this option to true will make MS log the payload JSON to DEBUG output",
        default: false,
        examples: [false]
    }),

    /**
     * If this source has INGRESS to MS and has filters this determines how MS logs when a payload (event) fails a defined filter (IE users/servers/library filters)
     *
     * * `false` => do not log
     * * `debug` => log to DEBUG level
     * * `warn` => log to WARN level (default)
     *
     * Hint: This is useful if you are sure this source is setup correctly and you have multiple other sources. Set to `debug` or `false` to reduce log noise.
     *
     * @default warn
     * @examples ["warn"]
     * */
    logFilterFailure: z.union([z.literal(false), z.literal('debug'), z.literal('warn')]).optional().meta({
        description: "If this source has INGRESS to MS and has filters this determines how MS logs when a payload (event) fails a defined filter (IE users/servers/library filters)",
        default: "warn",
        examples: ["warn"]
    }),

    /**
     * For Sources that track Player State (currently playing) this logs a simple player state/summary to DEBUG output
     *
     * @default false
     * @examples [false]
     * */
    logPlayerState: z.boolean().optional().meta({
        description: "For Sources that track Player State (currently playing) this logs a simple player state/summary to DEBUG output",
        default: false,
        examples: [false]
    }),

    /**
     * **Exprimental:** Log to a separate file for this Source.
     *
     * Useful for debugging long-running Sources
     */
    logToFile: z.union([z.literal(true), logLevelSchema, fileLogOptionsSchema]).optional().meta({
        description: "**Exprimental:** Log to a separate file for this Source."
    }),

    /**
     * If this source
     *
     * * supports fetching a listen history
     * * and this option is enabled
     *
     * then on startup MS will attempt to scrobble the recent listens from that history
     *
     * @default true
     * @examples [true, false]
     * */
    scrobbleBacklog: z.boolean().optional().meta({
        description: "If this source supports fetching listen history and this option is enabled then on startup MS will attempt to scrobble the recent listens from that history",
        default: true,
        examples: [true, false]
    }),

    /**
     * Set thresholds for when multi-scrobbler should consider a tracked play to be "scrobbable". If both duration and percent are defined then if either condition is met the track is scrobbled.
     * */
    scrobbleThresholds: scrobbleThresholdsSchema.optional().meta({
        description: "Set thresholds for when multi-scrobbler should consider a tracked play to be \"scrobbable\"."
    }),

    /**
     * The number of listens to fetch when scrobbling from backlog
     *
     * * Only applies if this source supports fetching a listen history
     * * If not specified it defaults to the maximum number of listens the source API supports
     * */
    scrobbleBacklogCount: z.number().optional().meta({
        description: "The number of listens to fetch when scrobbling from backlog"
    }),

    // component configs are not parsed by this schema, playTransform is parsed by the component, so type it as raw user input
    playTransform: (playTransformSchema as z.ZodType<PlayTransformConfig>).optional().meta({description: 'Enhance/correct Play data by applying a transform pipeline'}),

    retention: retentionConfigDurationValueSchema.optional(),
});

export type CommonSourceOptions = z.infer<typeof commonSourceOptionsSchema>;

export const manualListeningOptionsSchema = z.object({
    /**
     * For Sources that support manual listening, should MS default to scrobbling when no user interaction has occurred?
     *
     * If not specified MS will use a Source's specific behavior, see Source's documentation.
     */
    systemScrobble: z.boolean().optional().meta({
        description: "For Sources that support manual listening, should MS default to scrobbling when no user interaction has occurred?"
    }),
});

export type ManualListeningOptions = z.infer<typeof manualListeningOptionsSchema>;

export const commonSourceDataSchema = z.looseObject({});

/** For Sources that receive "now playing"/"scrobble" events but never report playback progress (WebScrobbler, Listenbrainz and Last.fm endpoints) */
export const inferredProgressDataSchema = z.object({
    /**
     * Infer playback progress from "now playing" and "scrobble" events
     *
     * Each event is assumed to start a playthrough that plays to the end of the track unless another event replaces it.
     * Multi-scrobbler then decides when the track is scrobbled, using this Source's scrobbleThresholds, instead of scrobbling every event it receives.
     * Pauses are only known if the Source sends them.
     *
     * @default false
     * */
    inferProgress: z.boolean().optional().meta({
        description: 'Infer playback progress from "now playing" and "scrobble" events and decide when to scrobble using scrobbleThresholds, instead of scrobbling every received scrobble event',
        default: false,
    }),
    /**
     * How far into a track (0 to 1) the upstream player sends its scrobble, used to estimate when the track started when a scrobble has no start time of its own.
     * IE 0.5 = scrobbles are sent halfway through the track. "Now playing" events are always assumed to be sent when a track starts.
     *
     * @default 0.5
     * */
    inferProgressOffset: z.number().min(0).max(1).optional().meta({
        description: 'How far into a track (0 to 1) the upstream player sends its scrobble, used when a scrobble has no start time. Only used with inferProgress',
        default: 0.5,
    }),
});

/** For Sources that only have a history of plays: a play appearing in history is assumed to have just started */
export const inferredHistoryProgressDataSchema = z.object({
    /**
     * Infer playback progress from history
     *
     * A play that appears in history is assumed to have just started and to play to the end of the track, unless another play appears after it.
     * Multi-scrobbler then decides when the track is scrobbled, using this Source's scrobbleThresholds, so tracks that are skipped quickly are not scrobbled,
     * and plays start when they were first seen in history instead of when they were last polled.
     * Pauses are not known, and a track repeated with nothing played in between is not counted again.
     *
     * @default false
     * */
    inferProgress: inferredProgressDataSchema.shape.inferProgress.meta({
        description: 'Infer playback progress from history and decide when to scrobble using scrobbleThresholds, instead of scrobbling every play that appears in history',
        default: false,
    }),
});

export type CommonSourceData = {};

export const commonSourceConfigSchema = z.object({
    ...commonConfigSchema.shape,
    /**
     * Restrict scrobbling tracks played from this source to Clients with IDs from this list. If list is empty is not present Source scrobbles to all configured Clients.
     *
     * @examples [["MyMalojaConfigName","MyLastFMConfigName"]]
     * */
    clients: z.array(z.string()).optional().meta({
        description: "Restrict scrobbling tracks played from this Source to Clients with IDs from this list.",
        examples: [["MyMalojaConfigId","MyLastFMConfigId"]]
    }),
    data: commonSourceDataSchema.optional(),
    options: commonSourceOptionsSchema.optional(),
});

export type CommonSourceConfig = Omit<z.infer<typeof commonSourceConfigSchema>, 'data'> & { data?: CommonSourceData };

export interface EnvSourceSchema<Y extends z.ZodObject, T extends CommonSourceConfig> {
    env: Y
    pipe?: PipeUnwrapDirection
    prefix: string,
    toConfig: (parsed: z.output<Y>) => Partial<Pick<T, 'data' | 'options'>>
}