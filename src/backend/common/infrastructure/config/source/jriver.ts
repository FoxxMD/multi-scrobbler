import * as z from "zod";
import {pollingOptionsSchema, requestRetryOptionsSchema} from "../common.ts";
import {commonSourceConfigSchema, commonSourceDataSchema, type EnvSourceSchema} from "./index.ts";
import { httpUrl } from "../../../../utils/ZodUtils.ts";

const fieldNamesSchema = z.union([z.string(), z.array(z.string())]);

export const jRiverFieldsSchema = z.object({
    recordingMbid: fieldNamesSchema.optional().meta({
        description: "Library field holding the MusicBrainz Recording ID",
        examples: ["MUSICBRAINZ_TRACKID"]
    }),
    releaseMbid: fieldNamesSchema.optional().meta({
        description: "Library field holding the MusicBrainz Release ID",
        examples: ["MUSICBRAINZ_ALBUMID"]
    }),
    artistMbids: fieldNamesSchema.optional().meta({
        description: "Library field holding the MusicBrainz Artist IDs, in the same order as the artists",
        examples: ["MUSICBRAINZ_ARTISTID"]
    }),
    artists: fieldNamesSchema.optional().meta({
        description: "Library field holding a list of artists, used instead of `Artist`",
        examples: ["ARTISTS"]
    }),
    isrc: fieldNamesSchema.optional().meta({
        description: "Library field holding the ISRC",
        examples: ["ISRC"]
    }),
});

export type JRiverFields = z.infer<typeof jRiverFieldsSchema>;

export const FIELDS_PRESETS = {
    picard: {
        recordingMbid: ['MUSICBRAINZ_TRACKID', 'MusicBrainz Track Id'],
        releaseMbid: ['MUSICBRAINZ_ALBUMID', 'MusicBrainz Album Id'],
        artistMbids: ['MUSICBRAINZ_ARTISTID', 'MusicBrainz Artist Id'],
        artists: 'ARTISTS',
        isrc: 'ISRC',
    },
} satisfies Record<string, JRiverFields>;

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
     * Names of the JRiver library fields to read IDs and artists from. If a list, the first non-empty field is used. Overrides `fieldsPreset`
     * */
    fields: jRiverFieldsSchema.optional().meta({
        description: "Names of the JRiver library fields to read IDs and artists from. If a list, the first non-empty field is used. Overrides `fieldsPreset`"
    }),

    /**
     * Preset of library field names to read. `picard` uses the tags MusicBrainz Picard writes
     * */
    fieldsPreset: z.enum(['picard']).optional().meta({
        description: "Preset of library field names to read. `picard` uses the tags MusicBrainz Picard writes",
        examples: ["picard"]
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
    JRIVER_FIELDS_PRESET: jRiverDataSchema.shape.fieldsPreset,
});

export const envSchemas: EnvSourceSchema<typeof envDataSchema, JRiverSourceConfig> = {
    env: envDataSchema,
    prefix: 'JRIVER',
    toConfig: (partial) => ({
            data: {
                url: partial.JRIVER_URL,
                username: partial.JRIVER_USER,
                password: partial.JRIVER_PASSWORD,
                fieldsPreset: partial.JRIVER_FIELDS_PRESET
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
