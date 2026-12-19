import * as z from "zod";
import {commonSourceConfigSchema, commonSourceDataSchema, inferredProgressDataSchema, type EnvSourceSchema} from "./index.ts";
import { envMetaNormalize, transformSplitMaybeString } from "../../../../utils/ZodUtils.ts";

export const webScrobblerDataSchema = z.object({
    /**
     * The URL ending that should be used to identify scrobbles for this source
     *
     * In WebScrobbler's Webhook you must set an 'API URL'. All MS WebScrobbler sources must start like:
     *
     * http://localhost:9078/api/webscrobbler
     *
     * If you are using multiple WebScrobbler sources (scrobbles for many users) you must use a slug to match Sources with each users extension.
     *
     * Example:
     *
     * * slug: 'usera' => API URL: http://localhost:9078/api/webscrobbler/usera
     * * slug: 'userb' => API URL: http://localhost:9078/api/webscrobbler/userb
     *
     * If no slug is found from an extension's incoming webhook event the first WebScrobbler source without a slug will be used
     * */
    slug: z.union([z.string(), z.null()]).optional().meta({
        description: "The URL ending that should be used to identify scrobbles for this source"
    }),

    /**
     * Block scrobbling from specific WebScrobbler Connectors
     *
     * @examples ["youtube"]
     * */
    blacklist: z.union([z.string(), z.array(z.string())]).optional().meta({
        description: "Block scrobbling from specific WebScrobbler Connectors",
        examples: ["youtube"]
    }),

    /**
     * Only allow scrobbling from specific WebScrobbler Connectors
     *
     * @examples ["mixcloud","soundcloud","bandcamp"]
     * */
    whitelist: z.union([z.string(), z.array(z.string())]).optional().meta({
        description: "Only allow scrobbling from specific WebScrobbler Connectors",
        examples: ["mixcloud", "soundcloud", "bandcamp"]
    }),
    ...inferredProgressDataSchema.shape,
    ...commonSourceDataSchema.shape,
});

export type WebScrobblerData = z.infer<typeof webScrobblerDataSchema>;

const envDataSchema = z.object({
    WS_BLACKLIST: z.string().optional().pipe(transformSplitMaybeString).default([]).meta(envMetaNormalize(webScrobblerDataSchema.shape.blacklist.meta())),
    WS_WHITELIST: z.string().optional().pipe(transformSplitMaybeString).default([]).meta(envMetaNormalize(webScrobblerDataSchema.shape.whitelist.meta()))
});

export const envSchemas: EnvSourceSchema<typeof envDataSchema, WebScrobblerSourceConfig> = {
    env: envDataSchema,
    prefix: 'WS',
    toConfig: (partial) => ({
            data: {
                blacklist: partial.WS_BLACKLIST,
                whitelist: partial.WS_WHITELIST
            }
    })
};

export const webScrobblerSourceConfigSchema = z.object({
    ...commonSourceConfigSchema.shape,
    data: webScrobblerDataSchema.optional(),
});

export type WebScrobblerSourceConfig = z.infer<typeof webScrobblerSourceConfigSchema>;

export const webScrobblerSourceAIOConfigSchema = z.object({
    type: z.literal('webscrobbler'),
    ...webScrobblerSourceConfigSchema.shape,
}).meta({title: 'Webscrobbler'});

export type WebScrobblerSourceAIOConfig = z.infer<typeof webScrobblerSourceAIOConfigSchema>;
