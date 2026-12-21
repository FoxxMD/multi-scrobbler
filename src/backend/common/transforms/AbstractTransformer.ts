import { childLogger, type Logger } from "@foxxmd/logging";
import type { ComponentType, OptionalCacheUsage } from "../../../core/Atomic.ts";
import type { PlayObject } from "../../../core/PlaySchema.ts";
import { testWhenConditions } from "../../utils/PlayTransformUtils.ts";
import AbstractInitializable from "../AbstractInitializable.ts";
import { normalizeStageType, type StageCommon, type TransformerCommon, type TransformerCommonConfig } from "../../../core/Transform.ts";
import type * as z from "zod";
import type { cacheFunctions} from "@foxxmd/regex-buddy-core";
import {  parseToRegexOrLiteralSearch, testMaybeRegex, searchAndReplace} from "@foxxmd/regex-buddy-core";
import type { Cacheable } from "cacheable";
import { hashObject } from "../../utils/StringUtils.ts";
import { playContentCacheHash } from "../../utils/PlayComparisonUtils.ts";
import { SkipTransformStageError, StagePrerequisiteError } from "../errors/MSErrors.ts";
import { capitalize } from "../../../core/StringUtils.ts";
import type { StaggerOptions } from "../../utils/AsyncUtils.ts";

export interface TransformerOptions {
        logger: Logger
        regexCache?: ReturnType<typeof cacheFunctions>
        cache: Cacheable
}

export interface RegexObject {
    parseToRegexOrLiteralSearch: typeof parseToRegexOrLiteralSearch
    testMaybeRegex: typeof testMaybeRegex,
    searchAndReplace: typeof searchAndReplace
}

/** The Source/Client that is running a Stage */
export interface StageComponent {
    /** config id. Unique only per type + mode */
    uid: string
    type: string
    mode: ComponentType
    /** database id. Unique across all components */
    dbId?: number
}

export type StageHandleOptions = OptionalCacheUsage & {component?: StageComponent};

/** Identifies a component in cache keys */
export const componentCacheId = (c: StageComponent): string => c.dbId !== undefined ? String(c.dbId) : `${c.mode}-${c.type}-${c.uid}`;

/** Cached in place of transform data when a stage was skipped, or could not run, for a play */
interface CachedStageOutcome {
    stageOutcome: 'skip' | 'prereq'
    message: string
}

const isCachedStageOutcome = (val: unknown): val is CachedStageOutcome => val !== null && typeof val === 'object' && 'stageOutcome' in val;

export default abstract class AbstractTransformer<T = any, Y extends StageCommon = StageCommon> extends AbstractInitializable {

    declare config: TransformerCommonConfig;
    configHash: string;

    transformType: string

    regex: RegexObject
    cache: Cacheable;

    name: string;

    public staggerOpts: Partial<StaggerOptions> = { initialInterval: 0, maxRandomStagger: 0};

    /** Schema for this Transformer's Stage, as used in a Hook. Validates and normalizes raw Stage config */
    protected abstract readonly stageSchema: z.ZodType;

    public constructor(config: TransformerCommon, options: TransformerOptions) {
        super(config);
        this.name = config.name;
        this.transformType = config.type;
        this.regex = options.regexCache ?? { searchAndReplace, testMaybeRegex, parseToRegexOrLiteralSearch };
        this.cache = options.cache;
        this.configHash = hashObject(this.config);
        this.logger = childLogger(options.logger, [this.getIdentifier()]);
    }

    protected getIdentifier() {
        return `${capitalize(this.transformType)} - ${this.name}`
    }

    /** Validate and normalize raw Stage config (from a Hook) then merge it with this Transformer's config */
    public parseConfig(data: unknown): Y {
        return this.doParseConfig(this.stageSchema.parse(normalizeStageType(data)) as Y);
    }

    /** When true, caches for this Stage are scoped to the component running it */
    public cacheByComponent(stage: Y): boolean {
        return false;
    }

    /** Combine the parsed Stage with this Transformer's config (`defaults`) */
    protected doParseConfig(data: Y): Y {
        return data;
    }

    public async handle(data: Y, play: PlayObject, opts?: StageHandleOptions): Promise<PlayObject> {
        const {
            useCachedResult = true,
        } = (opts ?? {});
        let cacheKey = `transformResult-${this.configHash}-${hashObject(data)}-${playContentCacheHash(play)}`;
        if(data.cacheByComponent && opts?.component !== undefined) {
            cacheKey += `-${componentCacheId(opts.component)}`;
        }
        let cachedOutcome: CachedStageOutcome | undefined;
        try {
            const cachedTransformData = useCachedResult ? await this.cache.get<T | CachedStageOutcome>(cacheKey) : undefined;
            if(isCachedStageOutcome(cachedTransformData)) {
                cachedOutcome = cachedTransformData;
            } else if(cachedTransformData !== undefined) {
                this.logger.debug('Transform cache hit');
                const transformed = await this.doHandle(data, play, cachedTransformData, opts);
                return transformed;
            }
        } catch (e) {
            this.logger.warn(new Error(`Could not fetch cache key ${cacheKey}`, {cause: e}));
        }

        if(cachedOutcome !== undefined) {
            // stage did not produce data for this play last time, repeat that outcome instead of doing the work again
            this.logger.debug('Transform cache hit');
            if(cachedOutcome.stageOutcome === 'skip') {
                throw new SkipTransformStageError(cachedOutcome.message, {shortStack: true});
            }
            throw new Error('postFetch did not pass', { cause: new StagePrerequisiteError(cachedOutcome.message, {shortStack: true}) });
        }

        if (data.when !== undefined) {
            if (!testWhenConditions(data.when, play, { testMaybeRegex: this.regex.testMaybeRegex })) {
                await this.cacheOutcome(cacheKey, 'skip', 'When condition not met');
                throw new SkipTransformStageError('When condition not met', {shortStack: true});
            }
        }

        try {
            await this.handlePreFetch(play, data, opts);
        } catch (e) {
            if(e instanceof SkipTransformStageError) {
                await this.cacheOutcome(cacheKey, 'skip', e.message);
            }
            throw new Error('preFetch check did not pass', { cause: e });
        }

        let transformData: T;
        let fetchedTransformData: any;
        try {
            fetchedTransformData = await this.getTransformerData(play, data, opts);
        } catch (e) {
            throw new Error(`Could not fetch transformer data`, { cause: e });
        }

        try {
            transformData = await this.handlePostFetch(play, fetchedTransformData, data, opts);
        } catch (e) {
            if(e instanceof StagePrerequisiteError) {
                await this.cacheOutcome(cacheKey, 'prereq', e.message);
            }
            throw new Error('postFetch did not pass', { cause: e });
        }

        const transformed = await this.doHandle(data, play, transformData, opts);
        await this.cache.set(cacheKey, transformData, this.config.options?.ttl ?? '15s');
        return transformed;
    }

    protected async cacheOutcome(cacheKey: string, stageOutcome: CachedStageOutcome['stageOutcome'], message: string): Promise<void> {
        const outcome: CachedStageOutcome = { stageOutcome, message };
        await this.cache.set(cacheKey, outcome, this.config.options?.ttl ?? '15s');
    }

    protected abstract doHandle(data: Y, play: PlayObject, transformData: T, opts?: StageHandleOptions): Promise<PlayObject>;

    public async getTransformerData(play: PlayObject, stageConfig: Y, opts?: StageHandleOptions): Promise<any> {
        return undefined;
    }

    public async handlePostFetch(play: PlayObject, transformData: any, stageConfig: Y, opts?: StageHandleOptions): Promise<T> {
        return transformData;
    }

    public async handlePreFetch(play: PlayObject, stageConfig: Y, opts?: StageHandleOptions): Promise<void> {
        return
    }
}