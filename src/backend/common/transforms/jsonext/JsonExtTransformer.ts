import { redactString } from "@foxxmd/redact-string";
import pRetry from "p-retry";
import request from "superagent";
import type { Credit } from "../../../../core/Atomic.ts";
import type { CreditRules } from "../../../../core/MusicMetadata.ts";
import { toPublicPlay, type PlayObject } from "../../../../core/PlaySchema.ts";
import type { ApplyTerm } from "../../../../core/Transform.ts";
import { findCauseByFunc } from "../../../utils/ErrorUtils.ts";
import { isSuperAgentResponseError } from "../../errors/ErrorUtils.ts";
import { SimpleError, SkipTransformStageError, StageTransformError } from "../../errors/MSErrors.ts";
import { retryTiming } from "../../infrastructure/Atomic.ts";
import type { WebhookPayload } from "../../infrastructure/config/health/webhooks.ts";
import type { StageHandleOptions } from "../AbstractTransformer.ts";
import AtomicPartsTransformer from "../AtomicPartsTransformer.ts";
import { toEndpointError } from "./endpointError.ts";
import {
    jsonExtDataSchema, jsonExtResponseSchema, jsonExtStageOptionsSchema, jsonExtStageSchema,
    type JsonExtData, type JsonExtRequest, type JsonExtResponse, type JsonExtResponseCredit, type JsonExtStage, type JsonExtTransformerConfig
} from "./JsonExtTransformerUtil.ts";

type ResponseType = NonNullable<JsonExtStage['responseType']>;

/** Transform data when the endpoint asked for no changes. A sentinel because `undefined` is never cached */
interface NoChange { noChange: true }

/** What the credit handlers receive: the response and how to apply it */
type ApplyData = JsonExtResponse & { responseType: ResponseType };

type TransformData = JsonExtResponse | NoChange | ApplyData;

export type Resolved<T> = { op: 'set', value: T } | { op: 'delete' } | { op: 'keep' };

/** null always removes. A missing value removes in `full` and is ignored in `partial` */
export const resolveField = <T>(v: T | null | undefined, type: ResponseType): Resolved<T> =>
    v === null ? { op: 'delete' } : v === undefined ? (type === 'full' ? { op: 'delete' } : { op: 'keep' }) : { op: 'set', value: v };

const apply = <T>(res: Resolved<T>, existing: T | undefined): T | undefined =>
    res.op === 'set' ? res.value : res.op === 'delete' ? undefined : existing;

/** A null parent makes every child null, a missing parent makes every child missing */
const child = <K extends keyof JsonExtResponseCredit>(r: JsonExtResponseCredit | null | undefined, key: K): JsonExtResponseCredit[K] =>
    r === null ? null : r?.[key];

/** Apply the response credit to an existing credit, for the parts the rules allow */
export const applyCredit = (existing: Credit | undefined, r: JsonExtResponseCredit | null | undefined, rules: CreditRules, type: ResponseType): Credit | undefined => {
    if (rules.name && r?.name?.trim() === '') {
        throw new Error('A name in the response cannot be blank');
    }
    const name = rules.name ? apply(resolveField(child(r, 'name'), type), existing?.name) : existing?.name;
    if (name === undefined) {
        // removed, or nothing to attach metadata and art to
        return undefined;
    }
    const renamed = existing !== undefined && existing.name !== name;
    // ids of the old name do not identify the new one, so a rename without new metadata drops them
    const metaRes: Resolved<NonNullable<Credit['metadata']>> = rules.meta ? resolveField(child(r, 'metadata'), type) : { op: 'keep' };
    const metadata = metaRes.op === 'keep' && renamed ? undefined : apply(metaRes, existing?.metadata);
    const image = rules.art ? apply(resolveField(child(r, 'image'), type), existing?.image) : existing?.image;

    const credit: Credit = { name };
    if (image !== undefined) {
        credit.image = image;
    }
    if (metadata !== undefined) {
        credit.metadata = metadata;
    }
    return credit;
}

/** Apply a response credit list to existing credits, for the parts the rules allow */
export const applyCredits = (existing: Credit[] | undefined, r: JsonExtResponseCredit[] | null | undefined, rules: CreditRules, type: ResponseType): Credit[] | undefined => {
    if (rules.name) {
        const res = resolveField(r, type);
        if (res.op === 'delete') {
            return undefined;
        }
        if (res.op === 'set') {
            return res.value.map((el) => {
                if (el.name === undefined || el.name === null || el.name.trim() === '') {
                    throw new Error('Every credit in the response list must have a name');
                }
                const base = existing?.find(x => x.name === el.name);
                if (base !== undefined) {
                    return applyCredit(base, el, rules, type) as Credit;
                }
                // new credit, only the allowed parts of the response are used
                const credit: Credit = { name: el.name };
                if (rules.art && el.image) {
                    credit.image = el.image;
                }
                if (rules.meta && el.metadata) {
                    credit.metadata = el.metadata;
                }
                return credit;
            });
        }
        // keep: names and metadata are untouched
        return existing;
    }
    if (existing === undefined) {
        return undefined;
    }
    // names and list length never change, apply by position
    return existing.map((c, i) => applyCredit(c, r === null ? null : r?.[i], { ...rules, name: false }, type) as Credit);
}

/** How long a failed health check is trusted before Stages check again, when onEndpointHealthFail is skip/fail */
const HEALTH_RECHECK_MS = 30000;

export default class JsonExtTransformer extends AtomicPartsTransformer<ApplyTerm, TransformData, JsonExtStage> {

    declare config: JsonExtTransformerConfig;

    protected readonly stageSchema = jsonExtStageSchema;

    protected override readonly hydratesCredits = true;

    protected data!: JsonExtData;
    protected defaults!: ReturnType<typeof jsonExtStageOptionsSchema.parse>;

    protected healthFailure?: Error;
    protected healthCheckedAt?: number;
    protected healthCheckInFlight?: Promise<void>;
    protected healthRecheckMs = HEALTH_RECHECK_MS;

    protected async doBuildInitData(): Promise<true | string | undefined> {
        this.data = jsonExtDataSchema.parse(this.config.data);
        this.defaults = jsonExtStageOptionsSchema.parse(this.config.defaults ?? {});
        this.logger.verbose(`Endpoint: ${this.data.endpoint} | Timeout: ${this.data.timeout ?? 2000}ms | Retries: ${this.data.retries ?? 0}`);
        if (this.data.headers === undefined) {
            this.logger.info('No Headers provided.');
        } else {
            this.logger.info(`Will send these Headers with every request:\n${Object.entries(this.data.headers).map(([key, val]) => `${key}: ${redactString(val, 6, { replaceFrom: 'end' })}`).join('\n')}`);
        }
        return true;
    }

    /** GET endpointHealth. Resolves when it is good, throws otherwise. Records the result */
    protected async checkHealth(): Promise<void> {
        if (this.data.endpointHealth === undefined) {
            return;
        }
        try {
            // superagent rejects non-2xx. Text is read for any content type so an error body can be reported
            await request
                .get(this.data.endpointHealth)
                .set(this.data.headers ?? {})
                .timeout(this.data.timeout ?? 2000)
                .buffer(true).parse(request.parse.text);
            this.healthFailure = undefined;
        } catch (e) {
            this.healthFailure = toEndpointError(e, this.logger);
            throw this.healthFailure;
        } finally {
            this.healthCheckedAt = Date.now();
        }
    }

    protected async doCheckConnection(): Promise<true | string | undefined> {
        if (this.data.endpointHealth === undefined) {
            return undefined;
        }
        try {
            await this.checkHealth();
            return true;
        } catch (e) {
            if ((this.data.onEndpointHealthFail ?? 'ignore') === 'ignore') {
                this.logger.warn(new SimpleError('Endpoint health check failed. Stages will still call the endpoint.', { cause: e, shortStack: true, simple: false }));
                return undefined;
            }
            throw new SimpleError('Endpoint health check failed', { cause: e, simple: false });
        }
    }

    public cacheByComponent(stage: JsonExtStage): boolean {
        return stage.cacheComponentId === true;
    }

    protected doParseConfig(stage: JsonExtStage): JsonExtStage {
        // validated here too since parseConfig can run before initialize(), and so bad data fails the hook build with a clear error
        jsonExtDataSchema.parse(this.config.data);
        const defaults = jsonExtStageOptionsSchema.parse(this.config.defaults ?? {});
        const config = defaults.config === undefined && stage.config === undefined ? undefined : { ...defaults.config, ...stage.config };
        return {
            ...stage,
            responseType: stage.responseType ?? defaults.responseType ?? 'partial',
            cacheComponentId: stage.cacheComponentId ?? defaults.cacheComponentId ?? false,
            config,
        };
    }

    public async handlePreFetch(play: PlayObject, stage: JsonExtStage, opts?: StageHandleOptions): Promise<void> {
        const mode = this.data.onEndpointHealthFail ?? 'ignore';
        if (mode === 'ignore' || this.healthFailure === undefined) {
            return;
        }
        if (Date.now() - (this.healthCheckedAt ?? 0) >= this.healthRecheckMs) {
            // one GET no matter how many Plays are waiting
            this.healthCheckInFlight ??= this.checkHealth().catch(() => undefined).finally(() => { this.healthCheckInFlight = undefined; });
            await this.healthCheckInFlight;
        }
        if (this.healthFailure === undefined) {
            return;
        }
        if (mode === 'skip') {
            throw new SkipTransformStageError('Endpoint health check failed', { shortStack: true });
        }
        throw new StageTransformError(this.name, 'Endpoint health check failed', { cause: this.healthFailure });
    }

    public async getTransformerData(play: PlayObject, stage: JsonExtStage, opts?: StageHandleOptions): Promise<unknown> {
        const { endpoint, headers, timeout = 2000, retries = 0 } = this.data;
        const c = opts?.component;
        const body: JsonExtRequest = {
            ...toPublicPlay(play),
            requestMeta: { stageName: this.name, componentId: c?.uid, componentType: c?.type, componentMode: c?.mode, config: stage.config }
        };
        const res = await pRetry(() => request.post(endpoint).set(headers ?? {}).type('json').timeout(timeout)
            // always read text: superagent does not for some content types, and its JSON parse errors would be retried
            .buffer(true).parse(request.parse.text)
            .send(body), {
            retries,
            minTimeout: 1000 * retryTiming.scale,
            maxTimeout: 5000 * retryTiming.scale,
            onFailedAttempt: (ctx) => {
                if (retries > 0) {
                    this.logger.warn(new SimpleError(`Request attempt ${ctx.attemptNumber} failed. ${ctx.retriesLeft} retries left`, { cause: ctx.error, shortStack: true }));
                }
            },
            shouldRetry: (ctx) => {
                // a 4xx means the endpoint rejected the request and retrying will not change that. 408 and 429 are temporary
                const status = findCauseByFunc<request.ResponseError>(ctx.error, (e) => isSuperAgentResponseError(e))?.status;
                return status === undefined || status >= 500 || status === 408 || status === 429;
            }
        }).catch((e) => { throw toEndpointError(e, this.logger); });
        if (res.status === 204 || (res.text ?? '').trim() === '') {
            return undefined;
        }
        // do not trust content-type, superagent gives {} for anything that is not json
        return JSON.parse(res.text);
    }

    public async handlePostFetch(play: PlayObject, raw: unknown): Promise<TransformData> {
        if (raw === undefined) {
            return { noChange: true };
        }
        if (raw !== null && typeof raw === 'object' && !Array.isArray(raw) && Object.keys(raw).length === 0) {
            this.logger.warn("Endpoint returned an empty object {}. The Play was not changed. Return 204 or an empty body for no change, or use stage.actionResult 'discard' to drop a Play.");
            return { noChange: true };
        }
        return jsonExtResponseSchema.parse(raw);
    }

    protected async doHandle(stage: JsonExtStage, play: PlayObject, response: TransformData): Promise<PlayObject> {
        if ('noChange' in response) {
            return play;
        }
        const type = stage.responseType ?? 'partial';
        // a missing or empty `data` never changes the Play, even in full mode
        const hasData = response.data !== undefined && Object.keys(response.data).length > 0;
        const transformed = hasData ? await super.doHandle(stage, play, { ...response, responseType: type }) : { ...play };
        // do not write into the meta of the original Play
        transformed.meta = { ...transformed.meta, lifecycleInputs: [...(transformed.meta.lifecycleInputs ?? []), { type: 'jsonExtResponse', input: response }] };

        if (response.stage !== undefined) {
            const outcome = Object.fromEntries(Object.entries(response.stage).filter(([, v]) => v !== undefined));
            if (Object.keys(outcome).length > 0) {
                transformed.meta.stageOutcome = outcome;
            }
        }
        return transformed;
    }

    protected async handleTitle(play: PlayObject, parts: ApplyTerm, response: TransformData, rules: CreditRules): Promise<Credit | undefined> {
        return applyCredit(play.data.track, (response as ApplyData).data?.track, rules, (response as ApplyData).responseType);
    }
    protected async handleArtists(play: PlayObject, parts: ApplyTerm, response: TransformData, rules: CreditRules): Promise<Credit[] | undefined> {
        return applyCredits(play.data.artists, (response as ApplyData).data?.artists, rules, (response as ApplyData).responseType);
    }
    protected async handleAlbumArtists(play: PlayObject, parts: ApplyTerm, response: TransformData, rules: CreditRules): Promise<Credit[] | undefined> {
        return applyCredits(play.data.albumArtists, (response as ApplyData).data?.albumArtists, rules, (response as ApplyData).responseType);
    }
    protected async handleAlbum(play: PlayObject, parts: ApplyTerm, response: TransformData, rules: CreditRules): Promise<Credit | undefined> {
        return applyCredit(play.data.album, (response as ApplyData).data?.album, rules, (response as ApplyData).responseType);
    }
    protected override async handleDuration(play: PlayObject, parts: ApplyTerm, response: TransformData): Promise<number | undefined> {
        return apply(resolveField((response as ApplyData).data?.duration, (response as ApplyData).responseType), play.data.duration);
    }

    public async notify(payload: WebhookPayload): Promise<void> {
        return;
    }
}
