import { writeFileSync, mkdirSync } from "node:fs";
import { resolve } from "path";
import * as z from 'zod';
import { clientConfigSchemaMapAsync } from '../common/infrastructure/config/client/clientsMap.ts';
import { projectRootDir } from "../common/infrastructure/Atomic.ts";
import { aioConfigSchema } from "../common/infrastructure/config/aioConfig.ts";
import { generateCommonComponentEnvConfigSchema } from "../common/infrastructure/config/common.ts";
import { zodObjectToTableColumns, type TableColumn } from "./ZodUtils.ts";
import {markdownTable} from 'markdown-table'
import { sourceAIOConfigSchema } from "../common/infrastructure/config/source/sources.ts";
import { sourceConfigSchemaMapAsync } from "../common/infrastructure/config/source/sourcesMap.ts";
import { clientAIOConfigSchema } from "../common/infrastructure/config/client/clients.ts";
import { jsonExtErrorSchema, jsonExtRequestSchema, jsonExtResponseSchema } from "../common/transforms/jsonext/JsonExtTransformerUtil.ts";
import { blackboxNowPlayingPayloadSchema, blackboxScrobblePayloadSchema } from "../common/infrastructure/config/client/blackbox.ts";

mkdirSync(resolve(projectRootDir, 'docsite/public/schemas'), {recursive: true});

const mdCols =  (cols: TableColumn[]): string[][] => cols.map((x) => {
    const name = `\`${x.title}\``;
    return [
        x.required ? `_**${name}**_` : name,
        Array.isArray(x.type) ? x.type.join(' OR ') : x.type,
        (x.default ?? '').toString(),
        x.description ?? ''
    ]
})

/** Rename `__schemaN` defs to their (unique) title, e.g. `#/$defs/WhenCondition`, so the output is readable */
const nameDefs = (js: Record<string, any>) => {
    const defs: Record<string, {title?: string}> | undefined = js.$defs;
    if(defs === undefined) {
        return js;
    }
    const titleCounts = new Map<string, number>();
    for(const d of Object.values(defs)) {
        if(d.title !== undefined) {
            titleCounts.set(d.title, (titleCounts.get(d.title) ?? 0) + 1);
        }
    }
    const renames = new Map<string, string>();
    for(const [k, d] of Object.entries(defs)) {
        if(d.title === undefined || titleCounts.get(d.title) !== 1) {
            continue;
        }
        const name = d.title.replace(/[^a-zA-Z0-9]+(.)?/g, (_, c: string | undefined) => (c ?? '').toUpperCase());
        if(!(name in defs) && !renames.has(name)) {
            renames.set(k, name);
        }
    }
    let str = JSON.stringify(js);
    for(const [k, name] of renames) {
        str = str.replaceAll(`"#/$defs/${k}"`, `"#/$defs/${name}"`);
    }
    const out = JSON.parse(str);
    out.$defs = Object.fromEntries(Object.entries(out.$defs).map(([k, v]) => [renames.get(k) ?? k, v]));
    return out;
}

// 'ref' extracts every reused sub-schema into $defs instead of repeating it inline (e.g. playTransform is 2.5MB inlined, ~40KB with refs)
const generateSchema = (schema: z.ZodType, reused: z.core.ToJSONSchemaParams['reused'] = 'ref') => nameDefs(z.toJSONSchema(schema, { 
    io: "input",
    reused,
    target: "draft-2020-12",
    unrepresentable: "any",
    override: (ctx) => {
        if(ctx.jsonSchema.anyOf !== undefined && Array.isArray(ctx.jsonSchema.anyOf)) {
            for(const a of ctx.jsonSchema.anyOf) {
                if(a.const !== undefined) {
                    a.enum = [a.const];
                    delete a.const;
                }
            }
            //return;
        }
        if(ctx.jsonSchema.oneOf !== undefined) {
            for(const a of ctx.jsonSchema.oneOf) {
                if(a.const !== undefined) {
                    a.enum = [a.const];
                    delete a.const;
                }
            }
            //return;
        }
        if(ctx.jsonSchema.const !== undefined) {
            ctx.jsonSchema.enum = [ctx.jsonSchema.const];
            delete ctx.jsonSchema.const;
            return
        }
    }
 }))

const clientEntries = Object.entries(clientConfigSchemaMapAsync);
for(const [k,v] of clientEntries) {
    const [fileSchema, aioSchema, envSchemas] = await v();
    writeFileSync(resolve(projectRootDir, `docsite/public/schemas/${k}-client.json`), JSON.stringify(generateSchema(z.array(fileSchema))));

    const envSchema = envSchemas;
    const common = generateCommonComponentEnvConfigSchema(envSchema.prefix.toUpperCase(), 'client');
    // scrobble interval is listed after the client-specific vars
    const intervalKey = `${envSchema.prefix.toUpperCase()}_SCROBBLE_INTERVAL` as const;
    const {[intervalKey]: scrobbleInterval, ...commonShape} = common.shape;
    const commonCol = zodObjectToTableColumns(z.object(commonShape), 'out');
    const col = [
        ...commonCol,
        ...zodObjectToTableColumns(z.object(envSchema.env.shape), envSchemas.pipe ?? 'out'),
        ...zodObjectToTableColumns(z.object({[intervalKey]: scrobbleInterval}), 'out'),
    ]
    const tableContent = markdownTable([
        ['Environmental Variable', 'Type', 'Default', 'Description'],
        ...mdCols(col)
    ]);
    writeFileSync(resolve(projectRootDir, `docsite/src/content/docs/configuration/clients/_env_configs/_${k}.md`), tableContent);
}

const sourcesEntries = Object.entries(sourceConfigSchemaMapAsync);
for(const [k,v] of sourcesEntries) {
    const [fileSchema, aioSchema, envSchemas] = await v();
    writeFileSync(resolve(projectRootDir, `docsite/public/schemas/${k}-source.json`), JSON.stringify(generateSchema(z.array(fileSchema))));

    const envSchema = envSchemas;
    const common = generateCommonComponentEnvConfigSchema(envSchema.prefix.toUpperCase());
    const commonCol = zodObjectToTableColumns(z.object(common.shape), 'out');
    const col = [...commonCol,...zodObjectToTableColumns(z.object(envSchema.env.shape), envSchemas.pipe ?? 'out')]
    const tableContent = markdownTable([
        ['Environmental Variable', 'Type', 'Default', 'Description'],
        ...mdCols(col)
    ]);
    writeFileSync(resolve(projectRootDir, `docsite/src/content/docs/configuration/sources/_env_configs/_${k}.md`), tableContent);
}

const aioStrongConfigSchema = aioConfigSchema.extend({
    sources: z.array(sourceAIOConfigSchema).optional(),
    clients: z.array(clientAIOConfigSchema).optional()
})

writeFileSync(resolve(projectRootDir, 'docsite/public/schemas/aio.json'), JSON.stringify(generateSchema(aioStrongConfigSchema)));

writeFileSync(resolve(projectRootDir, 'docsite/public/schemas/blackbox-payload-scrobble.json'), JSON.stringify(generateSchema(blackboxScrobblePayloadSchema)));
writeFileSync(resolve(projectRootDir, 'docsite/public/schemas/blackbox-payload-nowPlaying.json'), JSON.stringify(generateSchema(blackboxNowPlayingPayloadSchema)));

writeFileSync(resolve(projectRootDir, 'docsite/public/schemas/json-ext-request.json'), JSON.stringify(generateSchema(jsonExtRequestSchema)));
writeFileSync(resolve(projectRootDir, 'docsite/public/schemas/json-ext-response.json'), JSON.stringify(generateSchema(jsonExtResponseSchema)));
writeFileSync(resolve(projectRootDir, 'docsite/public/schemas/json-ext-error.json'), JSON.stringify(generateSchema(jsonExtErrorSchema)));
