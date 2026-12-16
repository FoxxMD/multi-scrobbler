import * as z from "zod";
import {pollingOptionsSchema} from "../common.ts";
import {commonSourceConfigSchema, commonSourceDataSchema, commonSourceOptionsSchema, type EnvSourceSchema} from "./index.ts";
import { envMetaNormalize, transformSplitMaybeString } from "../../../../utils/ZodUtils.ts";

/**
 * All keys must match for the rule to match. `prefix` is tested against CurrentURI, every other key is tested against the same-named parameter in TrackMetaData.TrackUri.
 * Values are strings or regex strings (/.../)
 * */
export const sonosActivityRuleSchema = z.object({
    prefix: z.string().optional(),
}).catchall(z.string()).refine(x => Object.keys(x).length > 0, {message: 'Rule must have at least one key'});

export type SonosActivityRule = z.infer<typeof sonosActivityRuleSchema>;

export const sonosDataSchema = z.object({
    /**
     * IP address of any connected Sonos speaker or device
     *
     * @examples ["192.168.0.170"]
     * */
    host: z.ipv4().meta({
        description: "IP address of any connected Sonos speaker or device",
        examples: ["192.168.0.170"]
    }),

    /**
     * Only scrobble if device name contains strings from this list
     * */
    devicesAllow: z.union([z.string(), z.array(z.string())]).optional().meta({
        description: "Only scrobble if device name contains strings from this list"
    }),
    /**
     * Do not scrobble if device name contains strings from this list
     * */
    devicesBlock: z.union([z.string(), z.array(z.string())]).optional().meta({
        description: "Do not scrobble if device name contains strings from this list"
    }),

    /**
     * Only scrobble if the name of a group the playing device belongs to contains strings from this list
     * */
    groupsAllow: z.union([z.string(), z.array(z.string())]).optional().meta({
        description: "Only scrobble if the name of a group the playing device belongs to contains strings from this list"
    }),
    /**
     * Do not scrobble if the name of a group the playing device belongs to contains strings from this list
     * */
    groupsBlock: z.union([z.string(), z.array(z.string())]).optional().meta({
        description: "Do not scrobble if the name of a group the playing device belongs to contains strings from this list"
    }),
    /**
     * Only scrobble if the current activity matches *any* of these rules. Not available as ENV config.
     * */
    activityAllow: z.array(sonosActivityRuleSchema).optional().meta({
        description: "Only scrobble if the current activity matches any of these rules. `prefix` is tested against the CurrentURI, all other keys are tested against parameters of TrackMetaData.TrackUri. Values may be regex."
    }),
    /**
     * Do not scrobble if the current activity matches *any* of these rules. Not available as ENV config.
     * */
    activityBlock: z.array(sonosActivityRuleSchema).optional().meta({
        description: "Do not scrobble if the current activity matches any of these rules. `prefix` is tested against the CurrentURI, all other keys are tested against parameters of TrackMetaData.TrackUri. Values may be regex."
    }),
    ...pollingOptionsSchema.shape,
    ...commonSourceDataSchema.shape,
});

export type SonosData = z.infer<typeof sonosDataSchema>;

const envDataSchema = z.object({
    SONOS_HOST: sonosDataSchema.shape.host,
    SONOS_DEVICES_ALLOW: z.string().optional().pipe(transformSplitMaybeString).meta(envMetaNormalize(sonosDataSchema.shape.devicesAllow.meta())),
    SONOS_DEVICES_BLOCK: z.string().optional().pipe(transformSplitMaybeString).meta(envMetaNormalize(sonosDataSchema.shape.devicesBlock.meta())),
    SONOS_GROUPS_ALLOW: z.string().optional().pipe(transformSplitMaybeString).meta(envMetaNormalize(sonosDataSchema.shape.groupsAllow.meta())),
    SONOS_GROUPS_BLOCK: z.string().optional().pipe(transformSplitMaybeString).meta(envMetaNormalize(sonosDataSchema.shape.groupsBlock.meta())),
});

export const envSchemas: EnvSourceSchema<typeof envDataSchema, SonosSourceConfig> = {
    env: envDataSchema,
    prefix: 'SONOS',
    pipe: 'in',
    toConfig: (partial) => ({
            data: {
                host: partial.SONOS_HOST,
                devicesAllow: partial.SONOS_DEVICES_ALLOW,
                devicesBlock: partial.SONOS_DEVICES_BLOCK,
                groupsAllow: partial.SONOS_GROUPS_ALLOW,
                groupsBlock: partial.SONOS_GROUPS_BLOCK
            }
    })
};

export const sonosSourceOptionsSchema = z.object({
    ...commonSourceOptionsSchema.shape,
    logEmptyPlayer: z.boolean().optional(),
});

export type SonosSourceOptions = z.infer<typeof sonosSourceOptionsSchema>;

export const sonosSourceConfigSchema = z.object({
    ...commonSourceConfigSchema.shape,
    data: sonosDataSchema,
    options: sonosSourceOptionsSchema.optional(),
});

export type SonosSourceConfig = z.infer<typeof sonosSourceConfigSchema>;

export const sonosSourceAIOConfigSchema = z.object({
    type: z.literal('sonos'),
    ...sonosSourceConfigSchema.shape,
}).meta({title: 'Sonos'});

export type SonosSourceAIOConfig = z.infer<typeof sonosSourceAIOConfigSchema>;
