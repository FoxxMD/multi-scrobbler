import * as z from "zod";
import {pollingOptionsSchema, requestRetryOptionsSchema} from "../common.ts";
import {commonSourceConfigSchema, commonSourceDataSchema, type EnvSourceSchema} from "./index.ts";
import { httpUrl } from "../../../../utils/ZodUtils.ts";

/**
 * JRiver has no built-in MusicBrainz or ISRC fields. Users create custom fields (usually named like Picard's tags)
 * and this maps those field names to the credit metadata multi-scrobbler knows how to use.
 * */
export const jRiverFieldsSchema = z.object({
    recordingMbid: z.string().optional().meta({
        description: "JRiver field name to read the MusicBrainz recording (track) id from",
        examples: ["MUSICBRAINZ_TRACKID"]
    }),
    releaseMbid: z.string().optional().meta({
        description: "JRiver field name to read the MusicBrainz release (album) id from",
        examples: ["MUSICBRAINZ_ALBUMID"]
    }),
    artistMbids: z.string().optional().meta({
        description: "JRiver field name to read MusicBrainz artist ids from. Semi-colon separated ids are only attached to artists when there are the same number of ids as artists.",
        examples: ["MUSICBRAINZ_ARTISTID"]
    }),
    artists: z.string().optional().meta({
        description: "JRiver field name to read the artist list from (instead of the standard `Artist` field)",
        examples: ["ARTISTS"]
    }),
    isrc: z.string().optional().meta({
        description: "JRiver field name to read the ISRC from",
        examples: ["ISRC"]
    }),
});

export type JRiverFields = z.infer<typeof jRiverFieldsSchema>;

export const jRiverDataSchema = z.object({
    /**
     * URL of the JRiver HTTP server to connect to
     *
     * multi-scrobbler connects to the Web Service Interface endpoint that ultimately looks like this => `http://yourDomain:52199/MCWS/v1/`
     *
     * The URL you provide here will have all parts not explicitly defined filled in for you so if these are not the default you must define them.
     *
     * Parts => [default value]
     *
     * * Protocol => `http://`
     * * Hostname => `localhost`
     * * Port => `52199`
     * * Path => `/MCWS/v1/`
     *
     *
     * @examples ["http://localhost:52199/MCWS/v1/"]
     * @default "http://localhost:52199/MCWS/v1/"
     * */
    url: z.union([
        httpUrl,
        z.ipv4()
        ]).meta({
        description: "URL of the JRiver HTTP server to connect to",
        default: "http://localhost:52199/MCWS/v1/",
        examples: ["http://localhost:52199/MCWS/v1/"]
    }),

    /**
     * If you have enabled authentication, the username you set
     * */
    username: z.string().optional().meta({
        description: "If you have enabled authentication, the username you set"
    }),

    /**
     * If you have enabled authentication, the password you set
     * */
    password: z.string().optional().meta({
        description: "If you have enabled authentication, the password you set"
    }),

    /**
     * Map credit metadata (MusicBrainz ids, ISRC, artist list) to custom JRiver fields
     *
     * Only field names you set here are requested from JRiver. Missing fields come back empty so this changes nothing if you have not set them up.
     * */
    fields: jRiverFieldsSchema.optional().meta({
        description: "Map credit metadata (MusicBrainz ids, ISRC, artist list) to custom JRiver fields. Only field names set here are requested from JRiver."
    }),

    /**
     * Apply a preset of field names to `fields` before your own values
     * */
    fieldsPreset: z.enum(['picard']).optional().meta({
        description: "Apply a preset of field names to `fields` before your own values. `picard` uses MUSICBRAINZ_TRACKID, MUSICBRAINZ_ALBUMID, MUSICBRAINZ_ARTISTID, ARTISTS, and ISRC."
    }),

    /**
     * If true, do not split the artist field on semi-colons
     * */
    ignoreSemicolonDelimiter: z.boolean().optional().meta({
        description: "If true, do not split the artist field on semi-colons. By default a JRiver artist list (`A;B`) is parsed into multiple artists.",
        default: false
    }),
    ...pollingOptionsSchema.shape,
    ...requestRetryOptionsSchema.shape,
    ...commonSourceDataSchema.shape,
});

export type JRiverData = z.infer<typeof jRiverDataSchema>;

const envDataSchema = z.object({
    JRIVER_URL: jRiverDataSchema.shape.url,
    JRIVER_USER: jRiverDataSchema.shape.username,
    JRIVER_PASSWORD: jRiverDataSchema.shape.password,
});

export const envSchemas: EnvSourceSchema<typeof envDataSchema, JRiverSourceConfig> = {
    env: envDataSchema,
    prefix: 'JRIVER',
    toConfig: (partial) => ({
            data: {
                url: partial.JRIVER_URL,
                username: partial.JRIVER_USER,
                password: partial.JRIVER_PASSWORD
            }
    })
};

export const jRiverSourceConfigSchema = z.object({
    ...commonSourceConfigSchema.shape,
    data: jRiverDataSchema,
});

export type JRiverSourceConfig = z.infer<typeof jRiverSourceConfigSchema>;

export const jRiverSourceAIOConfigSchema = z.object({
    type: z.literal('jriver'),
    ...jRiverSourceConfigSchema.shape,
}).meta({title: 'JRiver'});

export type JRiverSourceAIOConfig = z.infer<typeof jRiverSourceAIOConfigSchema>;
