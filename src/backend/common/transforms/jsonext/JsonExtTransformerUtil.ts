import * as z from "zod";
import { componentTypeSchema, musicServicesSchema } from "../../../../core/Atomic.ts";
import { publicPlaySchema } from "../../../../core/PlaySchema.ts";
import { actionTermSchema, applyTermSchema, buildRulesSchema, buildStageSchema, flowControlTermSchema, type TransformerCommon } from "../../../../core/Transform.ts";
import { httpUrl } from "../../../utils/ZodUtils.ts";

/** http(s) URL, http+unix URL, or absolute socket path (normalized to http+unix://<encoded path>/) */
// httpUrl throws (instead of failing) on strings that are not a web address, so it must be tried last
const endpointSchema = z.union([
    z.string().regex(/^https?\+unix:\/\//),
    z.string().startsWith('/').transform(p => `http+unix://${encodeURIComponent(p)}/`),
    httpUrl,
])
    // superagent only decodes %2F in a socket path, so anything else that needs encoding cannot connect
    .refine(url => !/^https?\+unix:\/\/[^/]*%(?!2F)/i.test(url), {error: 'Unix socket paths cannot contain spaces or other characters that need URL encoding'})
    .meta({description: 'URL, or unix socket path, of your program', examples: ['http://192.168.1.100:6006/ms', '/run/ms/ms.sock']});

/** Transformer `data` */
export const jsonExtDataSchema = z.object({
    endpoint: endpointSchema,
    headers: z.object({}).catchall(z.string()).optional().meta({description: 'Additional headers to send with each request', examples: [{Authorization: 'Bearer mytoken'}]}),
    endpointHealth: endpointSchema.optional().meta({description: 'URL to test that your program is reachable and ready. Any 2xx response is treated as success'}),
    timeout: z.int().positive().optional().meta({description: 'Milliseconds to wait for a response, per attempt', default: 2000}),
    retries: z.int().min(0).optional().meta({description: 'How many times to retry a failed request before the Stage fails', default: 0}),
    onEndpointHealthFail: z.enum(['ignore', 'skip', 'fail']).optional().meta({default: 'ignore', description: 'What to do with Stages when endpointHealth does not return a good response'}),
});

export type JsonExtData = z.output<typeof jsonExtDataSchema>;

/** Stage options. Also used as transformer `defaults`. The Stage wins */
export const jsonExtStageOptionsSchema = z.object({
    responseType: z.enum(['partial', 'full']).optional().meta({default: 'partial', description: 'partial: only parts present in the response change. full: parts missing from the response are removed'}),
    cacheComponentId: z.boolean().optional().meta({default: false, description: 'Cache endpoint responses per component'}),
    config: z.record(z.string(), z.unknown()).optional().meta({description: 'Sent to your program as requestMeta.config'}),
});

export const jsonExtStageSchema = buildStageSchema(
    'json-ext',
    buildRulesSchema(applyTermSchema, {title: true, artists: true, albumArtists: true, album: true, duration: true, meta: true, art: true}),
    jsonExtStageOptionsSchema
).meta({title: 'JSON External Stage'});

export type JsonExtStage = z.output<typeof jsonExtStageSchema>;

export type JsonExtTransformerConfig = TransformerCommon & { data: z.input<typeof jsonExtDataSchema>, defaults?: z.input<typeof jsonExtStageOptionsSchema> };

export const jsonExtRequestSchema = publicPlaySchema.extend({
    requestMeta: z.object({
        stageName: z.string(),
        componentId: z.string().optional().meta({description: 'Config id (uid) of the Source/Client. Unique only per type + mode'}),
        componentType: z.string().optional().meta({description: 'Source/Client type, EX lastfm, jellyfin'}),
        componentMode: componentTypeSchema.optional().meta({description: 'source or client'}),
        config: z.record(z.string(), z.unknown()).optional(),
    }),
}).meta({title: 'JSON External Request'});

export type JsonExtRequest = z.input<typeof jsonExtRequestSchema>;

const nullish = <T extends z.ZodType>(s: T) => s.nullable().optional();

const responseCreditSchema = z.object({
    name: nullish(z.string()),
    image: nullish(z.string()),
    metadata: nullish(musicServicesSchema.array()),
}).meta({title: 'Response Credit'});

export const jsonExtResponseSchema = z.object({
    uid: z.unknown().optional(),
    // optional, NOT nullable: a null `data` would wipe the Play
    data: z.object({
        track: nullish(responseCreditSchema),
        album: nullish(responseCreditSchema),
        artists: nullish(responseCreditSchema.array()),
        albumArtists: nullish(responseCreditSchema.array()),
        duration: nullish(z.number().nonnegative()),
        // other public play data keys are not listed: zod strips them so they are ignored
    }).optional(),
    meta: z.unknown().optional(),
    stage: z.object({
        actionResult: actionTermSchema.optional(),
        actionReason: z.string().optional(),
        flowResult: flowControlTermSchema.optional(),
        flowReason: z.string().optional(),
    }).optional().meta({description: 'Override the outcome of this Stage'}),
}).meta({title: 'JSON External Response'});

export type JsonExtResponse = z.output<typeof jsonExtResponseSchema>;
export type JsonExtResponseCredit = z.output<typeof responseCreditSchema>;

export const jsonExtMessageErrorSchema = z.object({
    error: z.object({
        message: z.string(),
        reason: z.string().optional()
    })
}).meta({title: 'Message Error'});

const errorLikeSchema = z.object({
    name: z.string().optional(),
    message: z.string(),
    stack: z.string().optional(),
    get cause() {
        return errorLikeSchema.optional();
    }
}).meta({title: 'JavaScript Error'});

/** Bodies of a non-2xx response that are understood, anything else is shown as text */
export const jsonExtErrorSchema = z.union([jsonExtMessageErrorSchema, errorLikeSchema]).meta({title: 'JSON External Error'});
