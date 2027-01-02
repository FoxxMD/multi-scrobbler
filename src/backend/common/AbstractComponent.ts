import { playStageSeconds, timed } from "./playMetrics.ts";
import { childLogger, type Logger } from "@foxxmd/logging";
import { randomBytes } from "node:crypto";
import {
    cacheFunctions,
} from "@foxxmd/regex-buddy-core";
import type EventEmitter from "events";
import { COMPONENT_TYPE_CLIENT, DEAD_LETTER_RETRIES_DEFAULT, DEAD_QUEUE, INGRESS_QUEUE, MONITORING_ORIGIN_SYSTEM, MONITORING_ORIGIN_USER, QUEUE_STATUS_COMPLETED, type ComponentType, type LifecycleInput, type LifecycleStep, type TransformPlayResult } from "../../core/Atomic.ts";
import { isPlayObject, type PlayData, type PlayObject } from "../../core/PlaySchema.ts";
import { capitalize } from "../../core/StringUtils.ts";
import { buildTrackString } from "../../core/MusicMetadata.ts";
import { getLastLifecycleStepWithAction } from "../utils/PlayTransformUtils.ts";
import type {CommonClientConfig} from "./infrastructure/config/client/index.ts";
import type {CommonSourceConfig} from "./infrastructure/config/source/index.ts";
import { generateLoggableAbortReason, mergeSimpleError, PlayParkedError, SimpleError, SkipTransformStageError, StageChangeError, StagePrerequisiteError, StageTransformError, TransformRulesError } from "./errors/MSErrors.ts";
import {
    actionTermPlayState,
    actionTermSchema,
    flowControlTermSchema,
    type PlayTransformRules,
    type StageCommon,
    TRANSFORM_HOOK,
    type TransformHook
} from "../../core/Transform.ts";
import AbstractInitializable from "./AbstractInitializable.ts";
import { ToadScheduler } from "toad-scheduler";
import type TransformerManager from "./transforms/TransformerManager.ts";
import { getRoot } from "../ioc.ts";
import { nanoid } from "nanoid";
import { isDebugMode, sleep } from "../utils.ts";
import { findCauseByFunc, findCauseByReference } from "../utils/ErrorUtils.ts";
import { hashObject, parseArrayFromMaybeString } from "../utils/StringUtils.ts";
import { normalizeStr } from "../../core/StringUtils.ts";
import { playContentCacheHash } from "../utils/PlayComparisonUtils.ts";
import type { MSCache } from "./Cache.ts";
import { diffObjects, diffObjectsConsoleOutput, patchObject, removeUndefinedKeys } from "../../core/DataUtils.ts";
import clone from "clone";
import { loggerNoop } from "./MaybeLogger.ts";
import { objectsEqual } from "../utils/DataUtils.ts";
import type {RetentionOptions} from "./infrastructure/config/database.ts";
import { getRetentionCompactAfterFromEnv, getRetentionDeleteAfterFromEnv, getRetentionPlayerReplayAfterFromEnv, isCompactableProperty, parseRetentionOptions, parseRetentionOptionsDurations, parseRetentionValue } from "./database/Database.ts";
import type {DbConcrete} from "./database/drizzle/drizzleUtils.ts";
import type {ComponentSelect, PlayEventNew, PlayEventSelect, PlaySelect, PlaySelectWithQueueStates, PlayWith, QueueStateSelect} from "./database/drizzle/drizzleTypes.ts";
import { DrizzlePlayRepository, playToRepositoryCreatePlayOpts, type QueryPlaysOpts } from "./database/drizzle/repositories/PlayRepository.ts";
import { componentCacheId, type StageComponent } from "./transforms/AbstractTransformer.ts";
import type { ClientType, MonitoringStatus, OptionalCacheUsage, QueueContext } from "../../core/Atomic.ts";
import type { PlayMatchResult } from "../../core/PlaySchema.ts";
import type {SourceType} from "../../core/Atomic.ts";
import { DrizzleComponentRepository } from "./database/drizzle/repositories/ComponentRepository.ts";
import dayjs, { type Dayjs } from "dayjs";
import { COMPONENT_STATE, type ComponentCommonApiJson, type ComponentState, type DequeuedPlayState, type PaginatedResponse, type PlayApiCommonDetailed } from "../../core/Api.ts";
import type {WebhookPayload} from "./infrastructure/config/health/webhooks.ts";
import type { ElementOf, MarkRequired } from "ts-essentials";
import { serializeError } from "serialize-error";
import { DrizzleQueueRepository } from "./database/drizzle/repositories/QueueRepository.ts";
import { DrizzlePlayEventsRepository } from "./database/drizzle/repositories/PlayEventsRepository.ts";
import type { PlayerReplayJson } from "../../core/PlayerTrackerSchema.ts";
import { asPlayEvents, entityIsPlayEntity, parseToPlayEvent, playerReplayToPlayEvent, playUpdateToEvent, queueCompletionStateToPlayEvent, queueStateToPlayEvent, stateChangeToPlayEvent, transformToPlayEvent } from "./database/drizzle/entityUtils.ts";
import pMap from "p-map";
import { prettifyError } from "zod";
import { playTransformSchema } from "./transforms/stageSchemas.ts";
import type { Gauge } from 'prom-client';
import type { PlayProcessingResult } from "./infrastructure/PlayProcessing.ts";
import { isAbortError } from "abort-controller-x";
import { PlayProcessingError } from "./errors/PlayProcessingError.ts";
import type { PlayEventPlayStateChange } from "../../core/PlayEvent.ts";

export type AbstractComponentConfig = (CommonClientConfig | CommonSourceConfig) & { transformManager?: TransformerManager };

const noopTransform = async (x: any) => x;

export default abstract class AbstractComponent extends AbstractInitializable {

    declare config: CommonClientConfig | CommonSourceConfig;

    scheduler: ToadScheduler = new ToadScheduler();
    /** delays adding the Dead task to the scheduler, see initTasks() */
    protected initDeadTimeout: NodeJS.Timeout | undefined;

    transformRules: PlayTransformRules = {};
    regexCache!: ReturnType<typeof cacheFunctions>;
    protected transformManager: TransformerManager;
    protected cache: MSCache;
    protected db!: DbConcrete;
    protected componentRepo!: DrizzleComponentRepository;
    protected dbComponent!: ComponentSelect;
    public playRepo!: DrizzlePlayRepository;
    protected queueRepo!: DrizzleQueueRepository;
    protected playEventsRepo!: DrizzlePlayEventsRepository;
    /** ids of queued plays the queue skips for now, see parkPlay */
    protected parkedPlays = new Set<number>();
    componentId!: number;

    /**
     * Stop and remove all scheduled tasks, including the pending delayed Dead task
     * (otherwise it adds itself to the scheduler after the component is stopped/disposed)
     * */
    protected stopTasks() {
        clearTimeout(this.initDeadTimeout);
        this.initDeadTimeout = undefined;
        this.scheduler.stop();
        for (const job of this.scheduler.getAllJobs()) {
            job.stop();
            if (job.id !== undefined) {
                this.scheduler.removeById(job.id);
            }
        }
    }

    /**
     * For [Symbol.dispose] only: signal running processing (polling, queues) to stop **without waiting** for it to stop.
     *
     * Best-effort and never throws (dispose must not). Work in progress keeps running until it reaches an abort check,
     * so after this returns a play may still be mid-processing (DB writes, network calls) and the component may still emit events.
     * Use [Symbol.asyncDispose] (`await using`) or stop() whenever possible, they wait for processing to actually stop.
     * */
    protected abortProcessingWithoutWaiting(processes: Record<string, AbortController | undefined>) {
        const aborted: string[] = [];
        for (const [name, controller] of Object.entries(processes)) {
            if (controller === undefined || controller.signal.aborted) {
                continue;
            }
            try {
                controller.abort('Instance is being disposed');
                aborted.push(name);
            } catch (e) {
                try {
                    this.logger.warn(new Error(`Could not signal ${name} to stop while disposing`, {cause: e}));
                } catch {
                    // dispose must never throw
                }
            }
        }
        if (aborted.length > 0) {
            this.logger.debug(`Disposed synchronously while running ${aborted.join(', ')}: signalled to stop but did not wait for it. Use [Symbol.asyncDispose] (await using) or stop() to wait for processing to stop.`);
        }
    }

    protected retentionOpts: RetentionOptions;
    status: string = 'Waiting to initialize...';
    emitter!: EventEmitter;

    protected ingressQueueAbortController: AbortController | undefined;
    protected ingressQueuePromise: Promise<void> | undefined;

    monitoringActivity?: boolean | undefined;
    monitoringActivityDefault: boolean = true;

    protected componentType!: ComponentType;
    type!: ClientType | SourceType;
    name!: string;

    /**
     * Secret sent through third-party auth flows (OAuth `state`, or in the callback URL) and checked when the callback returns.
     * Ties a callback to an auth flow started from this instance, so a link carrying someone else's authorization code
     * can't connect this component to their account. Rotated after each successful authorization.
     * */
    oauthState: string = randomBytes(16).toString('base64url');

    rotateOAuthState() {
        this.oauthState = randomBytes(16).toString('base64url');
    }

    lastActiveAt?: Dayjs;
    lastReadyAt?: Dayjs;
    protected lastUpdatedComponentDatesAt?: Dayjs

    queuedLength: number = 0;
    deadLetterLength: number = 0;
    deadLetterQueued: number  = 0;

    dupeLogger!: Logger;
    deadLogger!: Logger;
    

    protected queuedGauge!: Gauge;
    protected deadLetterGauge!: Gauge;

    abstract existingPlay(playObjPre: PlayObject, existingScrobbles: PlayObject[], log?: boolean): Promise<PlayMatchResult>

    protected constructor(config: AbstractComponentConfig) {
        super(config);
        this.transformManager = config.transformManager ?? getRoot().items.transformerManager;
        this.cache = getRoot().items.cache();
        const cProps = config.options?.retention?.compact ?? parseArrayFromMaybeString(process.env.COMPACT_PROPERTIES ?? 'input,transform', {lower: true});
        if(!cProps.every(isCompactableProperty)) {
            throw new SimpleError(`Compactable properties must be one of 'transform' or 'input'. Given: ${cProps.join(',')}`);
        }
        this.retentionOpts = {
            deleteAfter: parseRetentionOptionsDurations(config.options?.retention?.deleteAfter, getRetentionDeleteAfterFromEnv()),
            compactAfter: parseRetentionOptions(config.options?.retention?.compactAfter, getRetentionCompactAfterFromEnv()),
            compact: cProps,
            playerReplayAfter: config.options?.retention?.playerReplayAfter === undefined ? getRetentionPlayerReplayAfterFromEnv() : parseRetentionValue(config.options.retention.playerReplayAfter),
        };
    }

    protected getStageComponent(): StageComponent {
        return {uid: this.getUid(), type: this.type, mode: this.componentType, dbId: this.componentId};
    }

    public getUid() {
        return this.config?.id ?? this.config?.name ?? this.name;
    }

    protected getIdentifier() {
        return `${capitalize(this.type)} - ${this.name}`
    }
    protected getMachineId() {
        return `${this.type}-${this.name}`;
    }
    public getSafeExternalName() {
        return normalizeStr(this.name, {keepSingleWhitespace: false});
    }
    public getSafeExternalId() {
        return `${this.type}-${normalizeStr(this.name, {keepSingleWhitespace: false})}`;
    }

    /** Labels for playStageSeconds. `job` is empty for live plays */
    protected playStageLabels(play: PlayObject, stage: string) {
        return {mode: this.componentType, name: this.getSafeExternalName(), job: play.meta?.jobId !== undefined ? String(play.meta.jobId) : '', stage};
    }

    protected getPrometheusLabels() {
        return {name: this.getSafeExternalName(), type: this.type};
    }

    protected async postCache(): Promise<void> {
        try {
            await this.buildTransformRules();
            return;
        } catch (e) {
            throw e;
        }
    }

    protected async postInitialize(): Promise<void> {
        await super.postInitialize();
        this.componentRepo.updateById(this.dbComponent.id, {lastReadyAt: dayjs()});
    }

    protected async getDatabase(): Promise<DbConcrete> {
        return getRoot().items.db();
    }

    /**
     * Add to this component's lifetime Discovered/Scrobbled total, in the database and on
     * the in-memory row, and return the new total. `listened` (seconds) is added to listenedLive.
     */
    protected async incrementCountLive(by: number = 1, listened: number = 0): Promise<number> {
        this.dbComponent.countLive = await this.componentRepo.incrementCountLive(this.dbComponent.id, by, listened);
        this.dbComponent.listenedLive += listened;
        return this.dbComponent.countLive;
    }

    /** Add to this component's lifetime backlog/job total, in the database and on the in-memory row */
    protected async incrementCountNonLive(by: number = 1): Promise<number> {
        this.dbComponent.countNonLive = await this.componentRepo.incrementCountNonLive(this.dbComponent.id, by);
        return this.dbComponent.countNonLive;
    }

    protected async doBuildDatabase(): Promise<true | string | undefined> {
        await super.doBuildDatabase();

        this.db = await this.getDatabase();
        this.componentRepo = new DrizzleComponentRepository(this.db, {logger: this.logger});
        this.dbComponent = await this.componentRepo.findOrInsert({
            mode: this.componentType,
            type: this.type,
            uid: this.getUid(),
            name: this.config?.name ?? this.name
        });
        this.componentId = this.dbComponent.id;
        // update name on startup in case user has changed it
        if(this.dbComponent.name !== (this.config?.name ?? this.name)) {
            await this.componentRepo.updateById(this.componentId, {name: this.config?.name ?? this.name});
            this.dbComponent.name = (this.config?.name ?? this.name);
        }
        this.playRepo = new DrizzlePlayRepository(this.db, {logger: this.logger});
        this.queueRepo = new DrizzleQueueRepository(this.db, {logger: this.logger});
        this.playEventsRepo = new DrizzlePlayEventsRepository(this.db, {logger: this.logger});
        this.playRepo.componentId = this.dbComponent.id;
        this.queueRepo.componentId = this.dbComponent.id;
        this.lastActiveAt = this.dbComponent.lastActiveAt ?? undefined;
        this.lastReadyAt = this.dbComponent.lastReadyAt ?? undefined;
        return true;
    }

    public async buildTransformRules() {
        this.logger.debug('Building transformer rules...');
        try {
            await this.doBuildTransformRules();
        } catch (e) {
            this.buildOK = false;
            throw new TransformRulesError('Could not build playTransform rules. Check your configuration is valid.', {cause: e});
        }
        try {
            //const ruleCount = countRegexes(this.transformRules);
            this.regexCache = cacheFunctions(200);
        } catch (e) {
            this.logger.warn(new TransformRulesError('Failed to count number of rule regexes for caching but will continue will fallback to 100', {cause: e}));
        }
    }

    protected async doBuildTransformRules() {
        const {
            options: {
                playTransform
            } = {}
        } = this.config;

        if (playTransform === undefined) {
            this.logger.debug(`No rules found under property 'playTransform'`);
            return;
        }

        const res = playTransformSchema.safeParse(playTransform);
        if(!res.success) {
            throw new SimpleError(`playTransform is not valid:\n${prettifyError(res.error)}`, {cause: res.error});
        }
        const {
            preCompare,
            compare: {
                candidate,
                existing,
            } = {},
            postCompare,
        } = res.data;

        const builtHooks: string[] = [];
        const emptyHooks: string[] = [];
        const built: Record<'preCompare' | 'candidate' | 'existing' | 'postCompare', StageCommon[] | undefined> = {
            preCompare: undefined,
            candidate: undefined,
            existing: undefined,
            postCompare: undefined,
        };

        for(const [hook, stages] of Object.entries({preCompare, candidate, existing, postCompare}) as [keyof typeof built, unknown[] | undefined][]) {
            if(stages === undefined) {
                emptyHooks.push(hook);
                continue;
            }
            try {
                const parsed = await pMap(stages, async (x) => this.transformManager.parseTransformerConfig(x));
                if(hook === 'candidate' || hook === 'existing') {
                    for(const stage of parsed) {
                        if(stage.onSuccessAction !== undefined || stage.onFailureAction !== undefined || stage.onSkipAction !== undefined) {
                            this.logger.warn(`Stage ${stage.type}${stage.name !== undefined ? `-${stage.name}` : ''} in compare.${hook} has an action (onSuccessAction/onFailureAction/onSkipAction) but actions are ignored in compare hooks`);
                        }
                    }
                }
                built[hook] = parsed;
                builtHooks.push(`${hook} => ${parsed.map(x => `${x.type}${x.name !== undefined ? `-${x.name}` : ''}`)}`);
            } catch (e) {
                throw new Error(`${hook} was not valid`, {cause: e});
            }
        }

        this.logger.debug(`Hooks built! Empty: ${emptyHooks.join(', ')} | Configured: ${builtHooks.length === 0 ? 'None' : `\n${builtHooks.join('\n')}`}`);

        this.transformRules = {
            preCompare: built.preCompare,
            compare: {
                candidate: built.candidate,
                existing: built.existing,
            },
            postCompare: built.postCompare,
        }
    }

    protected async updateQueueStats(queueNames: string[]) {
        if(queueNames.includes(INGRESS_QUEUE)) {
            this.queuedLength = await this.queueRepo.getQueueCount(this.dbComponent.id, [INGRESS_QUEUE], {queueStatus: ['queued'], retries: 0});
            this.queuedGauge.labels(this.getPrometheusLabels()).set(this.queuedLength);
        }
        if(queueNames.includes(DEAD_QUEUE)) {
            this.deadLetterQueued = await this.queueRepo.getQueueCount(this.dbComponent.id, [INGRESS_QUEUE], {queueStatus: ['failed','queued'], retries: 1, retryEq: 'gte'});
            this.deadLetterLength = await this.playRepo.getComponentFailedNoRetryCount() + this.deadLetterQueued;
            // TODO
            this.deadLetterGauge.labels(this.getPrometheusLabels()).set(this.deadLetterLength);
        }
    }

    /** Recount queue stats from the db (IE after plays were cancelled or deleted in bulk) and send them to the UI */
    public refreshQueueStats = async () => {
        await this.updateQueueStats([INGRESS_QUEUE, DEAD_QUEUE]);
        this.emitEvent('componentUpdate', {queued: this.queuedLength, deadLetterPlays: this.deadLetterQueued, deadLetterPlaysTotal: this.deadLetterLength});
    }

    public abstract stop(opts?: {reason?: string | Error}):  Promise<void>
    public abstract start(opts?: {forceInit?: boolean}):  Promise<boolean>

    public async restart(opts: { reason?: string | Error, forceInit?: boolean } = {}): Promise<void> {
        try {
            await this.stop(opts);
            await this.start(opts);
        } catch (e) {
            const err = new StageChangeError('Failed to restart', { cause: e });
            this.replaceErrors(err);
            throw err;
        }
    }

    public retentionCleanup = async () => {
        if(this.databaseOK !== true) {
            this.logger.warn(`Cannot run retention cleanup because ${this.componentType} database state is not OK`);
            return;
        }
        this.setStatus('Running retention cleanup');
        try {
            // playRepo is scoped to this component, an unscoped repo would apply these settings to every component's plays
            await this.playRepo.retentionCleanup(this.componentType, this.retentionOpts);
            this.setStatus('Retention cleanup finished');
        } catch (e) {
            const retentionErr = new Error('Failed to do retention cleanup', {cause: e});
            this.warnings.push(retentionErr);
            this.logger.warn(retentionErr);
            this.setStatus('Retention cleanup failed');
        }
    }

    /**
     * @param transformOpts.stages Run these stages instead of this component's own rules for the hook (IE an import job's transforms)
     * */
    public transformPlay = async (play: PlayObject, hookType: TransformHook, transformOpts: {log?: boolean | 'all', stages?: StageCommon[]} & OptionalCacheUsage = {}): Promise<TransformPlayResult> => {

        const {
            log,
            stages,
            useCachedResult = true
        } = transformOpts;

        let logger!: Logger;

        try {
            let hook: StageCommon[] | undefined = stages;

            switch (stages === undefined ? hookType : undefined) {
                case TRANSFORM_HOOK.preCompare:
                    hook = this.transformRules.preCompare;
                    break;
                case TRANSFORM_HOOK.candidate:
                    hook = this.transformRules.compare?.candidate;
                    break;
                case TRANSFORM_HOOK.existing:
                    hook = this.transformRules.compare?.existing;
                    break;
                case TRANSFORM_HOOK.postCompare:
                    hook = this.transformRules.postCompare;
                    break;
            }

            if (hook === undefined) {
                return {play, steps: []};
            }

            const asyncId = nanoid(6);
            logger = childLogger(this.logger, ['Play Transform', hookType, asyncId]);

            const shouldLog = log ?? this.config.options?.playTransform?.log ?? isDebugMode();

            // hookType is part of the key so cached steps from the same stages run on another hook keep their own hook in the lifecycle
            let transformHash = `playTransform-${hookType}-${hashObject(hook)}-${playContentCacheHash(play)}`;
            if(hook.some(x => x.cacheByComponent)) {
                transformHash += `-${componentCacheId(this.getStageComponent())}`;
            }
            const cachedSteps = useCachedResult ?  await this.cache.cacheTransform.get<LifecycleStep[]>(transformHash) : undefined;
            if(cachedSteps !== undefined) {
                logger.trace(`Cache hit for Steps => ${transformHash}`);
                //return cachedTransformPlay;
            }

            logger.debug(`Transform start for => ${buildTrackString(play)}`);
            let transformedPlay: PlayObject = clone(play);
            let cacheOk: boolean = true,
            generateSteps = true;
            const steps: LifecycleStep[] = [];

            const opts = {
                logger,
                asyncId,
                useCachedResult
            }

            if(cachedSteps !== undefined) {
                generateSteps = false;
                // don't re-cache cached steps
                cacheOk = false;
                try {
                    // only patch play if steps didn't end in a failure that we are okay with returning partial from
                    let shouldTransform = true;
                    const lastCachedStep = cachedSteps[cachedSteps.length - 1];
                    if(lastCachedStep.error !== undefined && lastCachedStep.flowKnownState !== 'skip' && !lastCachedStep.returnPartial) {
                        shouldTransform = false;
                    }

                    for(const s of cachedSteps) {
                        steps.push({...s, cached: true, createdAt: dayjs().toISOString()});
                        if(shouldTransform && s.patch !== undefined) {
                            transformedPlay.data = patchObject(transformedPlay.data, s.patch); // jdiff.patch(clone(transformedPlay.data),s.patch);
                        }
                    } 
                } catch (e) {
                    logger.warn(new Error('Error occurred while trying to use cached steps. Falling back to generating fresh transform steps', {cause: e}));
                    generateSteps = true;
                }
            }
            if(generateSteps) {
                for(const hookItem of hook) {
                    const [step, stepPlay] = await this.generateStepFromStage(transformedPlay, hookItem, hookType, opts);
                    steps.push(step);
                    cacheOk = step.error === undefined || (step.error !== undefined && step.flowKnownState !== undefined);
                    if(step.flowResult === flowControlTermSchema.enum.stop) {
                        if(step.error !== undefined && step.flowKnownState !== 'skip' && !step.returnPartial) {
                            // revert to original play but keep steps for paper trail
                            transformedPlay = play;
                        } else {
                            transformedPlay = stepPlay;
                        }
                        break;
                    } else {
                        transformedPlay = stepPlay;
                    }
                }
            }

            const historyToDiff: {name: string, data?: PlayData}[] = [
                {name: 'Pre Transform', data: play.data}
            ];
            let diffFailure = false;
            steps.forEach((s, index) => {
                if(diffFailure) {
                    return;
                }
                const stepIdHint = `${s.source}-${s.hook}-${s.stageType}-${s.stageName}`;
                try {
                if(shouldLog === 'all') {
                    if(s.patch === undefined) {
                        historyToDiff.push({name: `${stepIdHint}`});
                    } else {
                        const lastTransformedData = historyToDiff[historyToDiff.findLastIndex(x => x.data !== undefined)].data;
                        const patched = patchObject(lastTransformedData, s.patch);
                        historyToDiff.push({name: `${stepIdHint} ${s.cached ? ' (Cached)' : ''}`, data: patched});
                    }
                }
                } catch (e) {
                    if(`patch` in s) {
                        this.logger.debug({
                            patch: s.patch,
                            playData: historyToDiff[historyToDiff.findLastIndex(x => x.data !== undefined)].data,
                            cached: s.cached
                        }, 'Patch and Play data context');
                    }
                    this.logger.warn(new SimpleError(`Error occurred while trying to generate diffed Plays for console logging on step ${stepIdHint} but will continue`, {cause: e}));
                    diffFailure = true;
                }
            });
            if(shouldLog !== false) {
                if(steps.filter(x => x.patch !== undefined).length === 0) {
                    logger.debug('Transform Diff: No Change');
                } else {
                    const diffs: string[] = [];

                    try {
                    let lastTransformed: ElementOf<typeof historyToDiff>;
                    historyToDiff.forEach((curr, index) => {
                        if(index === 0) {
                            lastTransformed = curr;
                            return;
                        }
                        const last = historyToDiff[index - 1];
                        if(curr.data === undefined) {
                            diffs.push(`${last.name} => ${curr.name} -- No Change`);
                        } else {
                            try {
                                const formattedDiff = diffObjectsConsoleOutput(lastTransformed.data ?? {}, curr.data);
                                diffs.push(`${last.name} => ${curr.name}\n${formattedDiff}`);
                                lastTransformed = curr;
                            } catch(e) {
                                this.logger.debug({pre: lastTransformed.data, post: curr.data}, 'Compared Pre and Post play data');
                                throw e;
                            }
                        }
                    });
                    } catch (e) {
                         this.logger.warn(new SimpleError('Error occurred while trying to generate Play diffs for console but will continue', {cause: e}));
                         diffFailure = true;
                    }

                    if(shouldLog === true || steps.filter(x => x.patch !== undefined).length > 2) {
                        const finalData = transformedPlay.data;
                        try {
                            const formattedDiff = diffObjectsConsoleOutput(play.data, finalData, true);
                            diffs.push(`Original => Final\n${formattedDiff}`);
                        } catch (e) {
                            this.logger.warn(new SimpleError('Error occurred while trying to generate Play diffs for console but will continue', {cause: e}));
                            diffFailure = true;
                        }
                    }
                    if(diffFailure) {
                        diffs.push('A failure during diff generation occurred but the transform was successful.');
                    }
                    logger.debug(`Transform Diff\n${diffs.join('\n')}`);
                }
            }

            if(cacheOk) {
                await this.cache.cacheTransform.set<LifecycleStep[]>(transformHash, steps, '2m');
            }

            return {play: transformedPlay, steps};
        } catch (e) {
            const err = new Error(`Unexpected error occurred, returning original play.`, {cause: e});
            if(logger === undefined) {
                this.logger.warn(err);
            } else {
                logger.warn(err);
            }
            return {play, steps: []};
        }
    }

    protected generateStepFromStage = async (playTruth: PlayObject, hookItem: StageCommon, hookType: TransformHook, opts: { logger?: Logger, asyncId?: string } & OptionalCacheUsage = {}): Promise<[LifecycleStep, PlayObject]> => {
        const {
            onSuccess = 'continue',
            onSuccessAction,
            onFailure = 'stop',
            onFailureAction,
            onSkip = 'continue',
            onSkipAction,
            failureReturnPartial = false,
        } = hookItem;

        const {
            logger = loggerNoop,
            asyncId = nanoid(6),
            useCachedResult
        } = opts;

        const step: LifecycleStep = {
            // overwritten below with resolved stage name
            stageName: hookItem.name ?? 'Unnamed',
            hook: hookType,
            stageType: hookItem.type,
            source: this.getIdentifier(),
            createdAt: dayjs().toString()
        }

        let newTransformedPlay!: PlayObject,
            stageName: string = 'Unnamed',
            err: Error | undefined;
        try {
            [newTransformedPlay, stageName] = await this.transformManager.handleStage(hookItem, playTruth, {asyncId, useCachedResult, component: this.getStageComponent()});
            newTransformedPlay = clone(newTransformedPlay);
        } catch (e) {
            err = e as Error;
            if (e instanceof StageTransformError) {
                stageName = e.stageName;
            }
        }

        step.stageName = stageName;

        if (err !== undefined) {
            const lifecycleErrorContext = findCauseByFunc(err, (e) => 'lifecycleInputs' in e && e.lifecycleInputs !== undefined);
            if (lifecycleErrorContext !== undefined) {
                // @ts-expect-error it does exist
                step.inputs = clone(lifecycleErrorContext.lifecycleInputs) as LifecycleInput[];
                // @ts-expect-error it does exist
                delete lifecycleErrorContext.lifecycleInputs;
            }
            const merged = mergeSimpleError(err);
            step.error = merged;

            const skipError = findCauseByReference(err, SkipTransformStageError);
            if (skipError !== undefined) {
                let skipMsg = `Stage '${stageName}' was skipped`;
                step.flowResult = onSkip;
                step.flowKnownState = 'skip';
                step.actionResult = onSkipAction;

                if (onSkip === 'stop') {
                    skipMsg += ' and will stop transform due to onSkip: stop';
                }
                step.flowReason = skipMsg;

                logger.debug(merged, skipMsg);
                return [step, playTruth];
            } else {
                step.flowResult = onFailure;
                let reason: string;

                const reqError = findCauseByReference(err, StagePrerequisiteError);
                if (reqError !== undefined) {
                    reason = 'Transform could not be completed due to prerequisite failure';
                    step.flowKnownState = 'prereq';
                    if(reqError.logLevel === 'debug') {
                        step.flowExpected = true;
                    }
                } else {
                    reason = 'Transform encountered an error';
                }

                if (onFailure === 'continue') {
                    reason += ' but will continue due to onFailure: continue';
                    logger[reqError?.logLevel ?? 'warn'](merged, reason);
                } else {
                    if (failureReturnPartial) {
                        reason += ' | Preserving play transformations up to this point due to failureReturnPartial=true';
                        step.returnPartial = true;
                    }

                    logger[reqError !== undefined ? reqError.logLevel : 'error'](merged, reason);
                }
                step.flowReason = reason;
                step.actionResult = onFailureAction;

                return [step, playTruth];
            }
        } else {
            step.flowResult = onSuccess;
            step.actionResult = onSuccessAction;

            // the response of a Stage can override its own outcome
            const {stageOutcome} = newTransformedPlay.meta;
            if (stageOutcome !== undefined) {
                for (const [k, v] of Object.entries(stageOutcome)) {
                    if (v !== undefined) {
                        // @ts-expect-error keys are shared with step
                        step[k] = v;
                    }
                }
            }
            delete newTransformedPlay.meta.stageOutcome;

            if (!objectsEqual(playTruth.data, newTransformedPlay.data)) {
                const o = JSON.parse(JSON.stringify(playTruth.data));
                const t = JSON.parse(JSON.stringify(newTransformedPlay.data));
                const patch = diffObjects(o, t); // jdiff.diff(o, t);
                step.patch = patch;
            }

            if ((newTransformedPlay.meta.lifecycleInputs?.length ?? 0) > 0) {
                step.inputs = clone(newTransformedPlay.meta.lifecycleInputs)
            } else if ((playTruth.meta.lifecycleInputs?.length ?? 0) > 0) {
                logger.warn({ label: `${hookItem.type} - ${hookItem.name}` }, `Should only be adding inputs to transformed play!`);
                step.inputs = clone(playTruth.meta.lifecycleInputs)
            }

            delete newTransformedPlay.meta.lifecycleInputs;
        }

        return [step, newTransformedPlay ?? playTruth];
    }

    public abstract getRunningState(): ComponentState

    public getApiData(): Omit<ComponentCommonApiJson, 'type' | 'countLive' | 'players' | 'deadLetterPlays' | 'deadLetterPlaysTotal' | 'queued'> {
        let state: ComponentState;
        if(!this.initializedOnce || this.initializing) {
            state = COMPONENT_STATE.INITIALIZING;
        } else if(!this.isReady()) {
            state = COMPONENT_STATE.NOT_READY;
        } else {
            state = this.getRunningState()
        }
        return {
            id: this.dbComponent.id,
            uid: this.dbComponent.uid,
            name: this.dbComponent.name,
            state,
            mode: this.dbComponent.mode,
            monitoringStatus: this.getMonitoringStatus(),
            countNonLive: this.dbComponent.countNonLive,
            listenedLive: this.dbComponent.listenedLive,
            createdAt: this.dbComponent.createdAt?.toISOString(),
            lastReadyAt: this.lastReadyAt?.toISOString(),
            lastActiveAt: this.lastActiveAt?.toISOString(),
            errors: this.errors.map(x => x instanceof Error ? serializeError(x) : x),
            warnings: this.warnings.map(x => x instanceof Error ? serializeError(x) : x),
            ...this.additionalApiData()
        }
    }

    public emitEvent = (eventName: string, payload: Record<string, any> = {}) => {
        this.emitter.emit(eventName, {
            type: this.type,
            name: this.name,
            componentId: this.dbComponent?.id,
            from: this.componentType,
            data: payload,
        });
    }

    public emitComponentUpdate = <T extends Partial<ReturnType<typeof this.getApiData>>>(payload: T) => {
        if('errors' in payload) {
            if(payload.errors !== undefined && payload.errors.length > 0) {
                payload.errors = payload.errors.map(x => x instanceof Error ? serializeError(x) : x);
            } else {
                payload.errors = [];
            }
        }
        if('warnings' in payload) {
            if(payload.warnings !== undefined && payload.warnings.length > 0) {
               payload.warnings = payload.warnings.map(x => x instanceof Error ? serializeError(x) : x); 
            } else {
                payload.warnings = [];
            }
        }
        this.emitEvent('componentUpdate', payload);
    }
    protected emitPlayUpdate = (payload: MarkRequired<Partial<PlayApiCommonDetailed<Dayjs>>, 'uid'>) => {
        this.emitEvent('playUpdate', payload);
    }
    protected emitPlayInsert = (payload: PlayApiCommonDetailed<Dayjs>) => {
        this.emitEvent('playInsert', payload);
    }

    async notify(payload: Omit<WebhookPayload, 'identifier'>) {
        this.emitEvent('notify', {...payload, identifier: this.getIdentifier()});
        this.setStatus(payload.title ?? payload.message);
    }

    public setStatus = (status: string) => {
        this.status = status;
        this.emitComponentUpdate({status});
    }

    public getSystemMonitoring = (): boolean => this.config.options?.autoMonitor ?? this.getSystemDefaultMonitoring();

    protected getSystemDefaultMonitoring = (): boolean => this.monitoringActivityDefault;

    public isMonitoring = (): boolean => this.monitoringActivity ?? this.getSystemMonitoring();

    public getMonitoringStatus = (): MonitoringStatus => ({
        monitoring: this.isMonitoring(),
        origin: this.monitoringActivity !== undefined ? MONITORING_ORIGIN_USER : MONITORING_ORIGIN_SYSTEM
    });

    protected async updateDates(data: {lastActiveAt?: Dayjs, lastReadyAt?: Dayjs, force?: boolean}) {
        const {
            lastActiveAt,
            lastReadyAt,
            force = false
        } = data;
        let updated = false;
        if(lastActiveAt !== undefined && lastActiveAt !== this.lastActiveAt) {
            this.lastActiveAt = lastActiveAt;
            updated = true;
        }
        if(lastReadyAt !== undefined && lastReadyAt !== this.lastReadyAt) {
            this.lastReadyAt = lastReadyAt;
            updated = true;
        }
        if(updated && (
            force 
            || this.lastUpdatedComponentDatesAt === undefined 
            || Math.abs(this.lastUpdatedComponentDatesAt.diff(dayjs(), 's')) >= 60
            )
        ) {
            await this.componentRepo.updateById(this.dbComponent.id, {
                lastActiveAt: this.lastActiveAt,
                lastReadyAt: this.lastReadyAt
            });
            this.lastUpdatedComponentDatesAt = dayjs();
        }
    }

    protected getDefaultDeadLetterRetries() {
        return this.config.options?.deadLetterRetries ?? DEAD_LETTER_RETRIES_DEFAULT;
    }

    /**
     * @param opts.jobId plays are exported by this import job. They are linked to the job (not a parent Source play) and marked as job plays in meta
     * */
    /**
     * @param opts.steps Transform steps already run on new plays (IE by an import job), saved as a transform event. A play whose last Stage action is discard or review is created in that state instead of queued
     * */
    queuePlay = async (data: (PlayObject | PlayObject[]) | (PlaySelectWithQueueStates | PlaySelectWithQueueStates[]), context?: QueueContext, opts: {jobId?: number, steps?: Map<PlayObject, LifecycleStep[]>} = {}) => {
        const {jobId, steps} = opts;
        if ((jobId !== undefined || steps !== undefined) && (Array.isArray(data) ? data : [data]).some(x => entityIsPlayEntity(x))) {
            throw new Error('jobId and steps can only be given for new plays, existing plays keep their job and state');
        }
        const createdQueuedPlays: PlaySelect[] = [];

        const dataArray = Array.isArray(data) ? data : [data];
        if (dataArray.every(x => entityIsPlayEntity(x))) {
            /**
             * If the incoming objects are already all play entities (from db)
             * then it is being requeued by the user or re-run by dead letter functionality
             * and it has already passed checkExisting so just queue it up
             */
            for (const playSelect of dataArray) {
                let queue = playSelect.queueStates.find(x => x.queueName === INGRESS_QUEUE);
                // a retry (user or dead letter) keeps how the play was queued to be dupe checked (IE an export without one), unless it asks otherwise
                const {dupeCheck, upstreamCheck} = queue?.context ?? {};
                const queueContext: QueueContext = {...removeUndefinedKeys({dupeCheck, upstreamCheck}, false), ...removeUndefinedKeys({...context}, false)};
                if (queue === undefined) {
                    queue = await this.queueRepo.create({ componentId: this.dbComponent.id, playId: playSelect.id, queueName: INGRESS_QUEUE, context: queueContext }) as QueueStateSelect;
                } else {
                    this.queueRepo.updateById(queue.id, { queueStatus: 'queued', context: queueContext, error: undefined });
                }
                const events = await this.playEventsRepo.createMany([
                    { playId: playSelect.id, ...stateChangeToPlayEvent({ state: 'queued' }) },
                    { playId: playSelect.id, ...queueStateToPlayEvent({ ...queue, queueStatus: 'queued', error: undefined, context: queueContext }) }
                ]) as PlayEventSelect[];
                playSelect.state = 'queued';
                await this.playRepo.updateById(playSelect.id, {state: 'queued'});
                if (`events` in playSelect) {
                    (playSelect as PlayWith<'events'>).events = (playSelect as PlayWith<'events'>).events.concat(events);
                } else {
                    (playSelect as unknown as PlayWith<'events'>).events = events;
                }
                this.emitPlayUpdate({ ...playSelect, events: asPlayEvents((playSelect as unknown as PlayWith<'events'>).events) });
                this.emitEvent('playQueued', {queuedPlay: playSelect});
                createdQueuedPlays.push(playSelect);
                this.queuedLength += 1;
                this.queuedGauge.labels(this.getPrometheusLabels()).inc();
                if(queue.retries > 0) {
                    // was previously in 'failed' with retries
                    // dequeue from failed-queue
                    this.deadLetterQueued -= 1;
                    this.emitEvent('deadLetterDequeued', playSelect);
                }
            }
        } else if (dataArray.every(x => isPlayObject(x))) {
            /**
             * If all incoming objects are only PlayObjects they are new to the component:
             * for source => found from polling or through ingress request
             * for client => passed by Source discovery mechanism or play migration (future functionality)
             * 
             * so we need to do first-pass of dupe checking to identify obvious copies and reduce noise in the queue
             */

            // instead of dropping plays that were queued when monitoring was disabled
            // we add this state signal to the play meta data and queue it
            // this way we persist the play and dupe it in queue processing so the user has an audit trail
            const monitoring = this.getMonitoringStatus();
            const jobMeta = jobId !== undefined ? {jobId, parsedFrom: 'job' as const, newFromSource: false} : {};
            const playDatas = dataArray.map(x => ({ ...x, meta: { ...x.meta, ...jobMeta, wasMonitored: monitoring.monitoring, seenAt: dayjs() } }));

            await pMap(playDatas, async (queueablePlay, index) => {
                try {
                    const existing = await timed(playStageSeconds, this.playStageLabels(queueablePlay, 'pre_queue_check'), () => this.findPreQueueExistingPlay(queueablePlay, context));
                    if(existing !== undefined) {
                        return;
                    }
                } catch (e) {
                    // if something went wrong we don't want to lose the input so fallback to persisting regardless of outcome
                    this.logger.warn(new SimpleError('Failed to check queued scrobble for existing before adding, will continue with adding anyway', { cause: e }));
                }

                // not in queue, doesn't exist elsewhere, or existing queued check failed for some reason and we don't want to lose Play
                const priorSteps = steps?.get(dataArray[index] as PlayObject) ?? [];
                const actionStep = getLastLifecycleStepWithAction(priorSteps);
                const actionState = actionStep === undefined || actionStep.actionResult === actionTermSchema.enum.approve ? undefined : actionTermPlayState[actionStep.actionResult];
                const {
                    data,
                    // parse decisions and the player replay only ride on the play until persisted, then they are PlayEvents
                    meta: {parseRecord, playerReplay, ...meta},
                    original
                } = queueablePlay
                const createPlayData = playToRepositoryCreatePlayOpts({
                    play: {
                        data,
                        meta,
                        // only exists on plays from Source
                        original
                    },
                    componentId: this.dbComponent.id,
                    state: actionState ?? 'queued',
                    // only exists on plays from Source. A job play's id (if any) is a mirror row, not a play
                    parentId: jobId === undefined ? queueablePlay.id : undefined,
                    jobId,
                });

                const playRow = await this.playRepo.createPlays([createPlayData]);
                // parsing happened at the source, before any transforms
                const parseEvents = parseRecord !== undefined ? [{ playId: playRow[0].id, ...parseToPlayEvent(parseRecord, (priorSteps.length > 0 ? dayjs(priorSteps[0].createdAt) : (playRow[0].seenAt ?? dayjs())).subtract(1, 'ms')) }] : [];
                // the player replay describes what happened before the play was discovered
                const replayEvents = playerReplay !== undefined ? [{ playId: playRow[0].id, ...playerReplayToPlayEvent(playerReplay as PlayerReplayJson, (playRow[0].seenAt ?? dayjs()).subtract(2, 'ms')) }] : [];
                const transformEvents = [...replayEvents, ...parseEvents, ...(priorSteps.length > 0 ? [{ playId: playRow[0].id, ...transformToPlayEvent(priorSteps) }] : [])];
                if (actionState !== undefined) {
                    const actionEvents = await this.playEventsRepo.createMany([
                        ...transformEvents,
                        { playId: playRow[0].id, ...stateChangeToPlayEvent({ state: actionState, reason: actionStep?.actionReason ?? 'Triggered by a Stage' }), createdAt: (playRow[0].seenAt ?? dayjs()).add(1, 'ms') },
                    ]) as PlayEventSelect[];
                    createdQueuedPlays.push(playRow[0]);
                    this.logger.debug(`Added ${buildTrackString(queueablePlay)} as ${actionState} because of Stage ${actionStep?.stageName}`);
                    this.emitPlayInsert({ ...playRow[0], queueStates: [], events: asPlayEvents(actionEvents) });
                    return;
                }
                const queueState = await this.queueRepo.create({ componentId: this.dbComponent.id, playId: playRow[0].id, queueName: INGRESS_QUEUE, context }) as QueueStateSelect;
                const createdEvents = await this.playEventsRepo.createMany([
                    ...transformEvents,
                    { playId: playRow[0].id, ...stateChangeToPlayEvent({ state: 'queued' }), createdAt: (playRow[0].seenAt ?? dayjs()).add(1, 'ms') },
                    { playId: playRow[0].id, ...queueStateToPlayEvent(queueState), createdAt: queueState.createdAt }
                ]) as PlayEventSelect[];
                createdQueuedPlays.push(playRow[0]);
                this.logger.debug(`Added ${buildTrackString(queueablePlay)} to the queue`);
                if(this.componentType === COMPONENT_TYPE_CLIENT) {
                    this.setStatus(`Added Play from parent ${queueablePlay.uid} to queue`);
                }
                this.emitEvent('playQueued', {queuedPlay: queueablePlay});
                this.emitPlayInsert({ ...playRow[0], queueStates: [queueState], events: asPlayEvents(createdEvents) });
                this.queuedLength += 1;
                this.queuedGauge.labels(this.getPrometheusLabels()).inc();
                // nothing to do with failed/deadletter since these are brand-new plays
            });
        } else {
            throw new Error('Data passed to queuePlay must be either all be PlayObject or all PlaySelect objects');
        }
        return createdQueuedPlays;
    }

    abstract findPreQueueExistingPlay(queueablePlay: PlayObject, context?: QueueContext & {isRetry?: boolean}): Promise<PlayWith<'parent' | 'queueStates'> | undefined>

    protected handlePlayProcessing = async (playEntity: PlayWith<'queueStates'|'events'>, signal?: AbortSignal) => {
        
        let res: PlayProcessingResult | undefined = undefined;
        let err: Error | undefined;
        let parked: PlayParkedError | undefined;
        const queuedAt = playEntity.queueStates.find(x => x.queueName === INGRESS_QUEUE)?.updatedAt;
        if(queuedAt !== undefined) {
            playStageSeconds.observe(this.playStageLabels(playEntity.play, 'queue_wait'), Math.max(dayjs().diff(queuedAt), 0) / 1000);
        }
        try {
            res = await timed(playStageSeconds, this.playStageLabels(playEntity.play, 'process_total'), () => this.processPlay(playEntity, signal)).catch((e) => {
                if(e instanceof PlayParkedError) {
                    parked = e;
                    return undefined;
                }
                throw e;
            });
        } catch (e: unknown | Error | PlayProcessingError) {
            if(isAbortError(e)) {
                const abortSignal = signal ?? this.ingressQueueAbortController?.signal;
                err = abortSignal !== undefined ? generateLoggableAbortReason('Interrupted by abort signal', abortSignal) : e as Error;
                throw e;
            }
            if(e instanceof PlayProcessingError) {
                err = e.cause as Error;
                res = e.result;
                if(e.showStopping) {
                    throw e.cause;
                }
            } else {
                const unhandledError = new Error('Unhandled error type while processing Play', {cause: e});
                if(e instanceof Error) {
                    err = e;
                } else {
                    err = unhandledError;
                }
                throw e;
            }
        } finally {
            // every play handled by this function was previously added to queuedLength and emitted a 'playQueued' event
            // it also already emitted 'deadLetterDequeued' when it was queued
            // a parked play is still queued
            if(parked === undefined) {
                this.queuedGauge.labels(this.getPrometheusLabels()).dec();
                this.queuedLength -= 1;
                this.emitEvent('playDequeued', { queuedScrobble: playEntity });
            }

            if(res !== undefined) {
                const endPersist = playStageSeconds.startTimer(this.playStageLabels(playEntity.play, 'persist'));
                try {

                    let queueStates: QueueStateSelect[];
                    const initialRetries = res.queue?.retries ?? 0;
                    const last = res.playEntity.events.findLast(x => x.eventName === 'playStateChange' && (x as PlayEventPlayStateChange).data.state !== 'queued');
                    const lastWasNonFailureState = last === undefined || (last as PlayEventPlayStateChange).data.state !== 'failed';
                    if(err !== undefined) {
                        res.queue.retries = (initialRetries + 1);
                        res.queue.updatedAt = dayjs();
                        if(lastWasNonFailureState) {
                            // play moved from non-failure state to failure
                            // so we should increment total failed
                            this.emitEvent('deadLetter', res.playEntity);
                            this.deadLetterGauge.labels(this.getPrometheusLabels()).inc();
                            this.deadLetterLength += 1;
                        }
                        let shouldDeleteQueue = false;
                        if(res.queue.retries > this.getDefaultDeadLetterRetries()) {
                            shouldDeleteQueue = true;
                        } else if((res.queue.context ?? {}).isRetry === true) {
                            // isRetry is initiated by the user
                            // so we only want this play to be processed once
                            shouldDeleteQueue = true;
                        }
                        if(shouldDeleteQueue) {
                            queueStates = res.playEntity.queueStates.filter(x => x.queueName !== res?.queue.queueName)
                            await this.queueRepo.deleteByIds([res.queue.id]);
                        } else {
                            await this.queueRepo.updateById(res.queue.id, {
                                ...res.queue,
                            });
                            // play may have already have been in failure state
                            // but failed this queue run so is back to fail queued
                            this.deadLetterQueued += 1;
                            this.emitEvent('deadQueued', res.playEntity);
                            queueStates = res.playEntity.queueStates.filter(x => x.queueName !== res?.queue.queueName).concat([res.queue]);
                        }
                    } else {
                        await this.queueRepo.deleteByIds([res.queue.id]);
                        if(res.queue.retries > 0 || !lastWasNonFailureState) {
                            // play had retries or last non-queue state was failure, so it was counted in failure count
                            // now we remove it
                            this.deadLetterGauge.labels(this.getPrometheusLabels()).dec();
                            this.deadLetterLength -= 1;
                            this.emitEvent('deadLetterRemoved', { dead: { id: res.playEntity.uid } });
                        }
                        queueStates = res.playEntity.queueStates.filter(x => x.queueName !== res?.queue.queueName)
                    }
                    this.playRepo.updateById(playEntity.id, {play: res.playEntity.play, state: res.playEntity.state, error: res.playEntity.error});
                    const createdEvents = await this.playEventsRepo.createMany(res.events.map(x => ({...x, playId: playEntity.id}))) as PlayEventSelect[];
                    this.emitPlayUpdate({
                        ...res.playEntity, 
                        events: asPlayEvents(((res.playEntity as unknown as PlayWith<'events'>).events ?? []).concat(createdEvents)),
                        queueStates
                    });
                } finally {
                    endPersist();
                }
            }
        }
        if(parked !== undefined) {
            await this.parkPlay(playEntity, parked);
            return true;
        }
        return false;
    }

    /** Skip a play in the queue until parked.until settles, it stays queued. Records why */
    protected parkPlay = async (playEntity: PlayWith<'queueStates'|'events'>, parked: PlayParkedError) => {
        this.parkedPlays.add(playEntity.id);
        const unpark = () => {
            this.parkedPlays.delete(playEntity.id);
        };
        parked.until.then(unpark, unpark);
        this.logger.verbose(`Play ${playEntity.uid} skipped for now: ${parked.message}`);
        const last = playEntity.events.findLast(x => x.eventName === 'playStateChange') as PlayEventPlayStateChange | undefined;
        if(last?.data.state === 'queued' && last.data.reason === parked.message) {
            // parked again for the same reason, IE every backoff while the PDS is down
            return;
        }
        const createdEvents = await this.playEventsRepo.createMany([{playId: playEntity.id, ...stateChangeToPlayEvent({state: 'queued', reason: parked.message})}]) as PlayEventSelect[];
        this.emitPlayUpdate({...playEntity, events: asPlayEvents(playEntity.events.concat(createdEvents))});
    }

    /**
     * Remove a Play from the ingress queue (if queued) and set it to a user-chosen state (discarded, review...)
     *
     * Updates queue/dead letter stats based on the state the Play was in before
     * */
    dequeuePlayWithState = async (dead: PlayWith<'events' | 'queueStates'>, state: DequeuedPlayState, reason: string = `Play marked as ${state} by user`) => {

        const queueState = dead.queueStates.find(x => x.queueName === INGRESS_QUEUE);
        const last = dead.events.findLast(x => x.eventName === 'playStateChange' && (x as PlayEventPlayStateChange).data.state !== 'queued');
        const lastWasNonFailureState = last === undefined || (last as PlayEventPlayStateChange).data.state !== 'failed';

        this.setStatus(`Marking Play ${dead.uid} as ${state}`);

        const lastState = dead.state;
        const events: PlayEventNew[] = [];

        if(dead.state !== state) {
            dead.state = state;
            await this.playRepo.updateById(dead.id, {state});
            events.push(
                { playId: dead.id, ...stateChangeToPlayEvent({ state, reason }) }
            )
        }
        
        if(queueState !== undefined) {
            events.push(
                { playId: dead.id, ...queueCompletionStateToPlayEvent({...queueState, error: undefined, queueStatus: QUEUE_STATUS_COMPLETED, context: {reason}}) }
            );
            await this.queueRepo.deleteByIds([queueState.id]);
        }
        
        let createdEvents: PlayEventSelect[] = [];
        if(events.length > 0) {
            createdEvents = await this.playEventsRepo.createMany(events) as PlayEventSelect[];
        }
        this.emitPlayUpdate({uid: dead.uid,
                state: dead.state,
                queueStates: dead.queueStates.filter(x => x.queueName !== INGRESS_QUEUE),
                events: asPlayEvents(createdEvents)
        });

        if(!lastWasNonFailureState) {
            // play was in failure state
            this.deadLetterLength -= 1;
            this.deadLetterGauge.labels(this.getPrometheusLabels()).dec();
            this.emitEvent('deadLetterRemoved', dead);
            if(queueState !== undefined && queueState.retries > 0) {
                // and was queued
                this.deadLetterQueued -= 1;
                // give sse time to catch up
                await sleep(20);
                this.emitEvent('deadLetterDequeued', dead);
            }
        } else if(lastState === 'queued') {
            this.queuedLength -= 1;
            this.queuedGauge.labels(this.getPrometheusLabels()).dec();
            this.emitEvent('playDequeued', dead);
        }
    }

    markPlaysDiscarded = async () => {
        const ids = await this.playRepo.findPlayIdentifiers({
            queues: [
                {
                    queueName: INGRESS_QUEUE,
                    queueStatus: 'failed'
                }
            ]
        }, 'id');
        this.deadLogger.info(`Marking ${ids.length} as discarded...`);
        await pMap(ids, async (id) => {
            const entity = await this.playRepo.findByIdWith<'queueStates' | 'events'>(id, ['queues','events']);
            if(entity !== undefined) {
                await this.dequeuePlayWithState(entity, 'discarded');
            }
        }, {concurrency: 10});
        this.deadLogger.info('Finished processing failed scrobbles.');
        await this.updateQueueStats([INGRESS_QUEUE]);
    }

    public cancelQueuedPlay = async (playEntity: PlayWith<'queueStates' | 'events'>) => {
        const queueState = playEntity.queueStates.find(x => x.queueName === INGRESS_QUEUE);
        if(queueState === undefined) {
            throw new SimpleError('Play does not have an associated queued');
        }
        const last = playEntity.events.findLast(x => x.eventName === 'playStateChange' && (x as PlayEventPlayStateChange).data.state !== 'queued');
        const lastWasNonFailureState = last === undefined || (last as PlayEventPlayStateChange).data.state !== 'failed';

        const playState = playEntity.state;
        if(last === undefined) {
            // if play has only ever been queued then it has failed the initial lifecycle
            playEntity.state = 'failed';
            if(lastWasNonFailureState) {
                this.deadLetterLength += 1;
                this.deadLetterGauge.labels(this.getPrometheusLabels()).inc();
                this.emitEvent('deadLetter', playEntity);
            }
        } else {
            //if it had a previous, completed state then use that instead
            playEntity.state = (last as PlayEventPlayStateChange).data.state;
        }
        const eventsToCreate: PlayEventNew[] = [];
        if(playEntity.state !== playState) {
            eventsToCreate.push({playId: playEntity.id, ...stateChangeToPlayEvent({state: playEntity.state})});
        }
        eventsToCreate.push({playId: playEntity.id, ...queueStateToPlayEvent({...queueState, queueStatus: QUEUE_STATUS_COMPLETED, context: {reason: 'Cancelled by user'}})});
        const createdEvents = await this.playEventsRepo.createMany(eventsToCreate) as PlayEventSelect[];
        await this.queueRepo.deleteByIds([queueState.id]);
        await this.playRepo.updateById(playEntity.id, {state: playEntity.state});
        this.emitPlayUpdate({
            ...playEntity,
            queueStates: playEntity.queueStates.filter(x => x.queueName !== INGRESS_QUEUE),
            events: asPlayEvents(((playEntity as unknown as PlayWith<'events'>).events ?? []).concat(createdEvents)),
        });
        if(queueState.queueStatus !== 'queued') {
            // in failure queue state with retries
            this.emitEvent('deadLetterDequeued', { queuedScrobble: playEntity });
            this.deadLetterQueued -= 1;
        } else {
            // in actual queue state (may still be failure)
            this.emitEvent('playDequeued', { queuedScrobble: playEntity });
            this.queuedLength -= 1;
            this.queuedGauge.labels(this.getPrometheusLabels()).dec();
        }
    }

    abstract processPlay(playEntity: PlaySelectWithQueueStates, signal?: AbortSignal): Promise<PlayProcessingResult>

    public async getPlaysPaginated(args: QueryPlaysOpts): Promise<PaginatedResponse<PlayApiCommonDetailed<Dayjs>>> {
        const {with: withQuery = ['input','parent-input','queues'], ...rest} = args;
        return this.playRepo.findPlaysPaginated<'queueStates' | 'input'>({with: withQuery, ...rest});
    }

    public async getPlaysPaginatedInternal(args: QueryPlaysOpts) {
        return this.playRepo.findPlaysPaginated<'queueStates'>({with: ['queues'], ...args});
    }

    public async getPlayApiResponse(uid: string): Promise<PlayApiCommonDetailed<Dayjs> | undefined> {
        const playRow = await this.playRepo.findByUid(uid, { with: ['input','parent-input','queues','events'] }) as PlayWith<'queueStates' | 'input' | 'events'> | undefined;
        return playRow === undefined ? undefined : {...playRow, events: asPlayEvents(playRow.events)};
    }

    public async updatePlay(uid: string, data: Partial<PlayData>): Promise<PlayApiCommonDetailed<Dayjs>> {
        const playRow = await this.playRepo.findByUidWith<'events' | 'queueStates'>(uid, ['events', 'queues']);
        if(playRow === undefined) {
            throw new SimpleError(`No play exists with uid ${uid}`);
        }
        const original = JSON.parse(JSON.stringify(playRow.play));
        const merged: PlayData = {
            ...playRow.play.data,
            ...data,
            repeat: playRow.play.data.repeat
        };
        const samePlayDate = data.playDate?.isSame(playRow.play.data.playDate);

        if(playRow.play.data.listenRanges !== undefined && samePlayDate) {
            merged.listenRanges = playRow.play.data.listenRanges
            merged.playDateCompleted = playRow.play.data.playDateCompleted;
        } else if(data.listenedFor !== undefined) {
            merged.playDateCompleted = data.playDate?.add(data.listenedFor, 's')
        }

        playRow.play.data = merged;
        const modified = JSON.parse(JSON.stringify(playRow.play));
        const patch = diffObjects(original, modified);
        const event = playUpdateToEvent({input: {data}, patch});
        await this.playRepo.updateById(playRow.id, {play: playRow.play});
        const createdEvent = await this.playEventsRepo.create({...event, playId: playRow.id}) as PlayEventSelect;
        playRow.events.push(createdEvent);
        const events = asPlayEvents(playRow.events);
        this.emitPlayUpdate({
            uid,
            events,
            play: playRow.play
        })
        return {...playRow, events};
    }
}
