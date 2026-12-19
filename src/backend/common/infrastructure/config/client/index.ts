import * as z from "zod";
import {type PlayTransformConfig, playTransformSchema} from "../../../transforms/stageSchemas.ts";
import {commonConfigSchema, requestRetryOptionsSchema, monitorOptionsSchema, deadLetterOptionsSchema} from "../common.ts";
import {retentionConfigDurationValueSchema} from "../database.ts";
import type { PipeUnwrapDirection } from "../../../../utils/ZodUtils.ts";

/**
 * Scrobble matching (between new source track and existing client scrobbles) logging options. Used for debugging.
 * */
export const matchLoggingOptionsSchema = z.object({
    /**
     * Log to DEBUG when a new track does NOT match an existing scrobble
     *
     * @default false
     * @examples [false]
     * */
    onNoMatch: z.boolean().optional().meta({
        description: "Log to DEBUG when a new track does NOT match an existing scrobble",
        default: false,
        examples: [false]
    }),
    /**
     * Log to DEBUG when a new track DOES match an existing scrobble
     *
     * @default false
     * @examples [false]
     * */
    onMatch: z.boolean().optional().meta({
        description: "Log to DEBUG when a new track DOES match an existing scrobble",
        default: false,
        examples: [false]
    }),
    /**
     * Include confidence breakdowns in track match logging, if applicable
     *
     * @default false
     * @examples [false]
     * */
    confidenceBreakdown: z.boolean().optional().meta({
        description: "Include confidence breakdowns in track match logging, if applicable",
        default: false,
        examples: [false]
    }),
});

export type MatchLoggingOptions = z.infer<typeof matchLoggingOptionsSchema>;

export const commonClientDataSchema = z.looseObject({});

export type CommonClientData = {};

export const upstreamRefreshOptionsSchema = z.object({
    /**
     * Try to get fresh scrobble history from client when tracks to be scrobbled are newer than the last scrobble found in client history
     * @default true
     * @examples [true]
     * */
    refreshEnabled: z.boolean().optional().meta({
        description: "Try to get fresh scrobble history from client when tracks to be scrobbled are newer than the last scrobble found in client history",
        default: true,
        examples: [true]
    }),
    /**
     * Refresh scrobbled plays from upstream service if last refresh was at least X seconds ago
     *
     * **In most case this setting does NOT need to be changed.** The default value is sufficient for the majority of use-cases. Increasing this setting may increase upstream service load and slow down scrobbles.
     *
     * This setting should only be changed in specific scenarios where MS is handling multiple "relaying" client-services (IE lfm -> lz -> lfm) and there is the potential for a client to be out of sync after more than a few seconds.
     *
     * @examples [60]
     * @default 60
     * */
    refreshStaleAfter: z.number().optional().meta({
        description: "Refresh scrobbled plays from upstream service if last refresh was at least X seconds ago",
        default: 60,
        examples: [60]
    }),

    /**
     * Minimum time (milliseconds) required to pass before upstream scrobbles can be refreshed.
     *
     * **In most case this setting does NOT need to be changed.** This will always be equal to or smaller than `refreshStaleAfter`.
     *
     * @default 5000
     * @examples [5000]
     * */
    refreshMinInterval: z.number().optional().meta({
        description: "Minimum time (milliseconds) required to pass before upstream scrobbles can be refreshed.",
        default: 5000,
        examples: [5000]
    }),

    /**
     * The number of tracks to retrieve on initial refresh (related to scrobbleBacklogCount). If not specified this is the maximum supported by the client in 1 API call.
     * */
    refreshInitialCount: z.number().optional().meta({
        description: "The number of tracks to retrieve on initial refresh (related to scrobbleBacklogCount)."
    }),
});

export type UpstreamRefreshOptions = z.infer<typeof upstreamRefreshOptionsSchema>;

export const nowPlayingOptionsSchema = z.object({

    /**
     * Configure if this Client should report Now Playing from Sources that can scrobble to it
     *
     * * `true` (default) => Report Now Playing from any eligible Source.
     *   * If multiple Sources are Playing then reported Play is based on alphabetical order of Source names
     * * `false` => Do not report Now Playing
     * * `string` list => list of Source `names` that should be allowed to report Now Playing. Order of list determine priority of Play to Report.
     *
     * @default true
     * */
    nowPlaying: z.union([z.boolean(), z.array(z.string())]).optional().meta({
        description: "Configure if this Client should report Now Playing from Sources that can scrobble to it",
        default: true
    }),
});

export type NowPlayingOptions = z.infer<typeof nowPlayingOptionsSchema>;

export const commonClientOptionsSchema = z.object({
    ...monitorOptionsSchema.shape,
    ...requestRetryOptionsSchema.shape,
    ...upstreamRefreshOptionsSchema.shape,
    ...deadLetterOptionsSchema.shape,

    /**
     * Check client for an existing scrobble at the same recorded time as the "new" track to be scrobbled. If an existing scrobble is found this track is not track scrobbled.
     * @default true
     * @examples [true]
     * */
    checkExistingScrobbles: z.boolean().optional().meta({
        description: "Check client for an existing scrobble at the same recorded time as the \"new\" track to be scrobbled.",
        default: true,
        examples: [true]
    }),
    /**
     * When checking for an existing scrobble, the most seconds apart two plays of the same track can be and still be the same listen.
     *
     * By default this depends on the Source a play came from: 10 seconds, or 60 seconds for Sources that do not know exactly when a track started (subsonic, ytmusic, applemusic).
     *
     * Raise it when the same listen reaches this Client from two Sources whose timestamps differ by more than that,
     * IE Apple Music history (timestamped when MS notices the track) and a desktop scrobbler that reports to Listenbrainz.
     *
     * @examples [60]
     * */
    duplicateTimeThreshold: z.number().nonnegative().optional().meta({
        description: "When checking for an existing scrobble, the most seconds apart two plays of the same track can be and still be the same listen. Defaults to 10, or 60 for Sources that do not know exactly when a track started.",
        examples: [60]
    }),
    /**
     * Minimum time (milliseconds) to wait between scrobbles sent to this Client
     *
     * Some Clients have a minimum interval to respect the service's rate limits. A lower value is raised to that minimum.
     *
     * @examples [1000]
     * */
    scrobbleInterval: z.number().int().nonnegative().optional().meta({
        description: "Minimum time (milliseconds) to wait between scrobbles sent to this Client",
        examples: [1000]
    }),
    /**
     * Options used for increasing verbosity of logging in MS (used for debugging)
     * */
    verbose: z.object({
        match: matchLoggingOptionsSchema.optional()
    }).optional().meta({
        description: "Options used for increasing verbosity of logging in MS (used for debugging)"
    }),

    /** Enhance/correct Play data by applying a transform pipeline */
    // component configs are not parsed by this schema, playTransform is parsed by the component, so type it as raw user input
    playTransform: (playTransformSchema as z.ZodType<PlayTransformConfig>).optional().meta({description: 'Enhance/correct Play data by applying a transform pipeline'}),

    /** Retention policy for Plays stored in the database */
    retention: retentionConfigDurationValueSchema.optional().meta({description: 'Retention policy for Plays stored in the database'}),
});

export type CommonClientOptions = z.infer<typeof commonClientOptionsSchema>;

export const commonClientConfigSchema = z.object({
    ...commonConfigSchema.shape,
    /**
     * Specific data required to configure this client
     * */
    data: commonClientDataSchema.optional().meta({
        description: "Specific data required to configure this client"
    }),
    options: commonClientOptionsSchema.optional(),
});

export type CommonClientConfig = Omit<z.infer<typeof commonClientConfigSchema>, 'data'> & { data?: CommonClientData };

export interface EnvClientSchema<Y extends z.ZodObject, T extends CommonClientConfig> {
    env: Y
    pipe?: PipeUnwrapDirection
    prefix: string
    toConfig: (parsed: z.output<Y>) => Partial<Pick<T, 'data' | 'options'>>
}