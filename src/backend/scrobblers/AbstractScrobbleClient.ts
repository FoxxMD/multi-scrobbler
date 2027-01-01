import { playStageSeconds, timed } from "../common/playMetrics.ts";
import type { WebhookPayload } from "../common/infrastructure/config/health/webhooks.ts";
import { asJsonPlayer } from "../../core/PlayMarshalUtils.ts";
import { childLogger, type Logger, type LogLevel } from "@foxxmd/logging";
import dayjs, { type Dayjs } from "dayjs";
import type {Duration} from "dayjs/plugin/duration.js";
import type EventEmitter from "events";
import type { MarkOptional } from "ts-essentials";
import { INGRESS_QUEUE, DEAD_QUEUE, QUEUE_STATUS_COMPLETED, SOURCE_SOT, QUEUE_STATUS_FAILED, PARSED_FROM, PLAY_CLIENT_STATE } from "../../core/Atomic.ts";
import type { NowPlayingUpdateThreshold, PlayObject, ScrobbleActionResult, PlayMatchResult, SourcePlayerObj, SourcePlayerJson } from "../../core/PlaySchema.ts";
import { truncateStringToLength } from "../../core/StringUtils.ts";
import { buildTrackString } from "../../core/MusicMetadata.ts";
import AbstractComponent from "../common/AbstractComponent.ts";
import { hasUpstreamError } from "../common/errors/UpstreamError.ts";
import {
    type Authenticatable,
    DEFAULT_RETRY_MULTIPLIER,
    type FormatPlayObjectOptions,
    type PaginatedTimeRangeOptions,
    REFRESH_STALE_DEFAULT,
    type ScrobbledPlayObject,
    type SourceIdentifier,
    type TimeRangeListensFetcher,
} from "../common/infrastructure/Atomic.ts";
import { CALCULATED_PLAYER_STATUSES } from '../../core/Atomic.ts';
import type { QueueContext, ReportedPlayerStatus } from '../../core/Atomic.ts';
import type { ScrobbleResult } from '../../core/PlaySchema.ts';
import type {ClientType, PlayClientState} from "../../core/Atomic.ts";
import type {CommonClientConfig, NowPlayingOptions, UpstreamRefreshOptions} from "../common/infrastructure/config/client/index.ts";
import { actionTermPlayState, actionTermSchema, TRANSFORM_HOOK } from "../../core/Transform.ts";
import type { Notifiers } from "../notifier/Notifiers.ts";
import {
    isDebugMode,
    parseBool,
    playObjDataMatch,
    pollingBackoff,
    sleep,
    sortByOldestPlayDate,
} from "../utils.ts";
import { findCauseByReference } from "../utils/ErrorUtils.ts";
import { messageWithCausesTruncatedDefault } from "../../core/ErrorUtils.ts";
import {
    comparePlayTemporally,
    getScrobbleTsSOCDate,
    hasAcceptableTemporalAccuracy,
} from "../utils/TimeUtils.ts";
import { todayAwareFormat } from "../../core/TimeUtils.ts";
import { AsyncTask, SimpleIntervalJob } from "toad-scheduler";
import { getRoot } from "../ioc.ts";
import { staggerMapper, type StaggerOptions } from "../utils/AsyncUtils.ts";
import pMap from "p-map";
import { existingScrobble, type ExistingScrobbleOpts } from "../utils/PlayComparisonUtils.ts";
import { statefulInvariantTransform } from "../../core/PlayUtils.ts";
import type { Counter, Gauge } from 'prom-client';
import { CachedFetchError, generateLoggableAbortReason, PlayParkedError, ScrobbleSubmitError, SimpleError, StageChangeError } from "../common/errors/MSErrors.ts";
import { serializeError} from 'serialize-error';
import { DEFAULT_NEW_PADDING, groupPlaysToTimeRanges, HISTORICAL_BUCKET_FETCH_MAX, HISTORICAL_BUCKET_TTL_MS, historicalBucketRange } from "../utils/ListenFetchUtils.ts";
import { spawn, isAbortError, delay, waitForEvent } from 'abort-controller-x';
import type { QueryPlaysOpts } from "../common/database/drizzle/repositories/PlayRepository.ts";
import type {PlayWith } from "../common/database/drizzle/drizzleTypes.ts";
import { GenericRepository } from "../common/database/drizzle/repositories/BaseRepository.ts";
import assert from "node:assert";
import { COMPONENT_STATE, type ComponentClientApiJson } from "../../core/Api.ts";
import type {ComponentState} from "react";
import { PLAY_EVENT_TYPE, type PlayEvent } from "../../core/PlayEvent.ts";
import { dupeCheckToPlayEvent, queueCompletionStateToPlayEvent, scrobbleToPlayEvent, stateChangeToPlayEvent, transformToPlayEvent } from "../common/database/drizzle/entityUtils.ts";
import type { PlayProcessingResult } from "../common/infrastructure/PlayProcessing.ts";
import { PlayProcessingError } from "../common/errors/PlayProcessingError.ts";
import { getActionFromLifecycleSteps, getLastLifecycleStepWithAction } from "../utils/PlayTransformUtils.ts";
import type { WriteBudget } from "../common/vendor/atproto/WriteBudget.ts";
import { policyWindow } from "../../core/RateLimit.ts";

type SourceMappedPlayer = {player: SourcePlayerObj, source: SourceIdentifier};
type PlatformMappedPlays = Map<string, SourceMappedPlayer>;
type NowPlayingQueue = Map<string, PlatformMappedPlays>;

const platformTruncate = truncateStringToLength(10);


const bufferNPUpdateReasonFragments: string[] = [
    'previous update play data does not match current',
    'player in valid update state',
    'less than min threshold'
];

/** Scrobbling stopped because the rate limit reserve is reached */
export class RateLimitPauseError extends Error {
    name = 'RateLimitPauseError';
}

export default abstract class AbstractScrobbleClient extends AbstractComponent implements Authenticatable {

    declare type: ClientType;

    protected MAX_STORED_SCROBBLES = 40;
    protected MAX_INITIAL_SCROBBLES_FETCH = this.MAX_STORED_SCROBBLES;

    preloadScrobbles: boolean = true;
    scrobbleSOTRanges: PaginatedTimeRangeOptions[] = [];
    tracksScrobbled: number = 0;
    tracksScrobbledTotal: number =  0;

    lastScrobbleAttempt: Dayjs = dayjs(0)
    upstreamRefresh: MarkOptional<Required<UpstreamRefreshOptions>, 'refreshInitialCount'>;
    checkExistingScrobbles: boolean;
    verboseOptions;

    /** number of milliseconds Client is required to wait before sending another scrobble request
     * 
     * This is not send X => wait scrobbleDelay ms => send Y...
     * ...It is send X => check if scrobbleDelay ms has already past, if not then wait (scrobbleDelay - hasPast) => send Y 
     */
    scrobbleDelay: number = 1000;
    /** lowest scrobbleDelay (ms) this Client allows, IE to respect a service's rate limit
     *
     * A `scrobbleInterval` from config lower than this is raised to this value
     *
     * Set it in the constructor, or in doBuildInitData() when it depends on config (IE only for a service's official server).
     * Both run before applyScrobbleInterval(), so no super call is needed
     */
    scrobbleDelayFloor?: number;
    /** when processing queue is empty, number of milliseconds to sleep before checking processing queue for more work */
    scrobbleSleep: number = 2000;
    scrobbleWaitStopInterval: number = 2000;
    protected deadQueueAbortController: AbortController | undefined;
    protected deadQueuePromise: Promise<void> | undefined;
    scrobbleRetries: number =  0;
    scrobbling: boolean = false;
    /** set while scrobbling is stopped because the rate limit reserve is reached */
    protected rateLimitPause?: {message: string, timer: ReturnType<typeof setTimeout>};
    deadQueueProcessing: boolean = false;
    //queuedLength: number = 0;
    deadLetterLength: number = 0;
    deadLetterQueued: number  = 0;

    supportsNowPlaying: boolean = false;
    nowPlayingIsRealtime: boolean = false;
    nowPlayingInit: boolean = false;
    nowPlayingEnabled!: boolean;
    nowPlayingFilter!: (queue: NowPlayingQueue) => SourceMappedPlayer | undefined;
    nowPlayingMinThreshold: NowPlayingUpdateThreshold = (_) => 10;
    nowPlayingMaxThreshold: NowPlayingUpdateThreshold = (_) => 30;
    nowPlayingLastUpdated?: Dayjs;
    nowPlayingExpirationDate?: Dayjs;
    nowPlayingLastPlay?: SourcePlayerObj;
    /** Source nowPlayingLastPlay came from */
    nowPlayingLastSource?: SourceIdentifier;
    nowPlayingQueue: NowPlayingQueue = new Map();
    nowPlayingTaskInterval: number = 5000;
    npLogger: Logger;

    declare config: CommonClientConfig;

    notifier!: Notifiers;

    protected scrobbledCounter: Counter;
    protected problemGauge!: Gauge;

    protected staggerOpts!: Partial<StaggerOptions>;
    protected staggerMappers = {
        preCompare: staggerMapper<PlayObject, PlayObject>({concurrency: 2}),
        existing: staggerMapper<PlayObject, PlayObject>({concurrency: 2})
    }

    declare protected componentType: 'client';

    // public playRepo!: DrizzlePlayRepository;
    // protected queueRepo!: DrizzleQueueRepository;
    // protected playEventsRepo!: DrizzlePlayEventsRepository;
    protected migrationRepo!: GenericRepository<'componentMigrations'>;

    protected existingPlayOpts!: ExistingScrobbleOpts;

    constructor(type: any, name: any, config: CommonClientConfig, emitter: EventEmitter, logger: Logger) {
        super(config);
        this.componentType = 'client';
        this.type = type;
        this.name = name;
        this.logger = childLogger(logger, this.getIdentifier());
        this.npLogger = childLogger(this.logger, 'Now Playing');
        this.dupeLogger = childLogger(this.logger, 'Dupe');
        this.deadLogger = childLogger(this.logger, DEAD_QUEUE);
        this.emitter = emitter;

        const {
            options: {
                refreshEnabled = true,
                refreshInitialCount,
                refreshMinInterval = 5,
                refreshStaleAfter = REFRESH_STALE_DEFAULT,
                checkExistingScrobbles = true,
                verbose = {},
            } = {},
        } = this.config
        this.upstreamRefresh = {
            refreshEnabled,
            refreshInitialCount,
            refreshMinInterval,
            refreshStaleAfter
        };
        if(refreshStaleAfter < (refreshMinInterval/1000)) {
            this.logger.warn(`refreshMinInterval (${refreshMinInterval}ms) is longer than refreshStaleAfter (${refreshStaleAfter}s)! This would cause refreshStaleAfter to potentially not trigger a refresh. Setting refreshMinInterval to same interval as refreshStaleAfter`);
            this.upstreamRefresh.refreshMinInterval = refreshStaleAfter * 1000;
        }
        this.checkExistingScrobbles = checkExistingScrobbles;

        const {
            match: {
                onNoMatch = isDebugMode(),
                onMatch = isDebugMode(),
                confidenceBreakdown = isDebugMode(),
            } = {},
            ...vRest
        } = verbose
        if (onMatch || onNoMatch || isDebugMode()) {
            this.logger.warn('Setting verbose matching may produce noisy logs! Use with care.');
        }
        this.verboseOptions = {
            ...vRest,
            match: {
                onNoMatch,
                onMatch,
                confidenceBreakdown
            }
        };

        const clientMetrics = getRoot().items.clientMetrics;
        this.queuedGauge = clientMetrics.queued;
        this.deadLetterGauge = clientMetrics.deadLetter;
        this.scrobbledCounter = clientMetrics.scrobbled;
        this.existingPlayOpts = {
            logger: this.dupeLogger,
            transformRules: this.transformRules,
            transformPlay: this.transformPlay,
            existingSubmitted: this.findExistingSubmittedPlayObj,
            duplicateTimeThreshold: this.config.options?.duplicateTimeThreshold,
        }
        //this.existingPlay = (playObjPre: PlayObject, existingScrobbles: PlayObject[], log?: boolean) => existingScrobble(playObjPre, existingScrobbles, existingScrobbleOpts, log);
    }

    existingPlay(playObjPre: PlayObject, existingScrobbles: PlayObject[], log?: boolean): Promise<PlayMatchResult> {
        return existingScrobble(playObjPre, existingScrobbles,  this.existingPlayOpts, log);
    }

    /**
     * Synchronous, best-effort cleanup for `using`. Stops scheduled tasks and signals running processing to stop but **does not wait** for it,
     * see abortProcessingWithoutWaiting(). Prefer [Symbol.asyncDispose] (`await using`) or stop() whenever possible,
     * only use `using` for components that were never started.
     * */
    [Symbol.dispose]() {
        this.stopTasks();
        this.abortProcessingWithoutWaiting({
            'scrobble processing': this.ingressQueueAbortController,
            'dead queue processing': this.deadQueueAbortController,
        });
    }
    /** Stops the component and waits for all processing to stop. Prefer this (`await using`) over [Symbol.dispose] whenever possible */
    async [Symbol.asyncDispose]() {
        try {
            await this.stop({ reason: 'Instance is being destroyed' });
        } catch (e) {
            this.logger.warn(e);
        }
    }

    public initTasks(opts: {deadDelay?: number, runImmediately?: boolean} = {}) {
        if(this.scheduler.existsById('heartbeat') === false) {
            this.logger.info('Adding Heartbeat Task and running immediately');
            this.scheduler.addSimpleIntervalJob(new SimpleIntervalJob({
                minutes: 20,
                runImmediately: opts.runImmediately ?? true
            }, new AsyncTask(
                'Heartbeat',
                (): Promise<any> => {
                    return this.heartbeatTask().then(() => null).catch((err) => {
                        this.errors.push(err);
                        this.logger.error(err);
                    });
                },
                (err: Error) => {
                    this.errors.push(err);
                    this.logger.error(err);
                }
            ), {id: 'heartbeat'}));
        } else if(opts.runImmediately === false) {
            this.logger.verbose('Heartbeat task is already added to scheduler');
        } else {
            const j = this.scheduler.getById('heartbeat') as SimpleIntervalJob;
            // j.start() bypasses the overrun guard, so do not start a second concurrent heartbeat
            if(j['task']?.isExecuting) {
                this.logger.verbose('Heartbeat task is already added to scheduler and is currently running');
            } else {
                this.logger.verbose('Heartbeat task is already added to scheduler, running immediately instead');
                j.start();
            }
        }

        this.initializeNowPlayingSchedule();

        if(this.scheduler.existsById('dead') === false && this.initDeadTimeout === undefined) {
            const deadDelay = opts.deadDelay ?? 120;
            this.logger.verbose(`Delaying Dead Scrobbler Processing Task by ${deadDelay} seconds`);
            this.initDeadTimeout = setTimeout(() => {
                this.logger.info('Adding Dead Scrobbler Processing Task and running immediately');
                this.initDeadTimeout = undefined;
                this.scheduler.addSimpleIntervalJob(new SimpleIntervalJob({
                    minutes: 20,
                    runImmediately: true
                }, new AsyncTask(
                    'Dead',
                    (): Promise<any> => {
                        if(this.isReady()) {
                            return this.processDeadLetterQueue(undefined, 'Reprocessing bulk dead Plays by system', false, {excludeJobPlays: true}).then(() => null).catch((e) => {
                                this.warnings.push(e);
                                this.logger.error(e);
                            })
                        }
                        return Promise.resolve();
                    },
                    (err: Error) => {
                        this.warnings.push(err);
                        this.logger.error(err);
                    }
                ), {id: 'dead'}));
            }, deadDelay * 1000);

        } else {
            if(this.initDeadTimeout !== undefined) {
                this.logger.verbose('Dead scrobble task timeout is already set');
            } else {
                this.logger.verbose('Dead scrobble task is already added to the scheduler');
            }
        }
    }

    protected async heartbeatTask(): Promise<boolean> {
        if(!this.isReady()) {
            if(!this.canAuthUnattended()) {
                this.logger.warn({labels: 'Heartbeat'}, 'Client is not ready but will not try to initialize because auth state is not good and cannot be corrected unattended.')
                return false;
            }
            try {
                await this.initialize({force: false, notify: true, notifyTitle: 'Could not initialize automatically'});
            } catch (e) {
                this.logger.error(new Error('Could not initialize automatically', {cause: e}));
                return false;
            }

            if(!this.canAuthUnattended()) {
                this.logger.warn({label: 'Heartbeat'}, 'Should be monitoring scrobbles but will not attempt to start because auth state is not good and cannot be correct unattended.');
                return false;
            }
        }
        if(this.isReady() && !this.scrobbling && this.rateLimitPause === undefined) {
            this.logger.info({labels: 'Heartbeat'}, 'Should be processing scrobbles! Attempting to restart scrobbling...');
            this.initScrobbleMonitoring().catch((e) => this.logger.error('Failed to initialize scrobbler monitoring during heartbeat'));
            return true;
        }
        return true;
    }

    public async start(opts: {forceInit?: boolean} = {}) {
        // when start fails we still schedule tasks so the component can recover, but do not retry (and re-notify) right away
        let runImmediately = true;
        try {
            if (opts.forceInit) {
                if (!this.canAuthUnattended()) {
                    this.logger.warn({ labels: 'Heartbeat' }, 'Client is not ready but will not try to initialize because auth state is not good and cannot be corrected unattended.')
                    runImmediately = false;
                    return false;
                }
                try {
                    await this.initialize({ force: true, notify: true, notifyTitle: 'Could not initialize automatically' });
                } catch (e) {
                    this.logger.error(new Error('Could not initialize automatically', { cause: e }));
                    runImmediately = false;
                    return false;
                }

                if (!this.canAuthUnattended()) {
                    this.logger.warn({ label: 'Heartbeat' }, 'Should be monitoring scrobbles but will not attempt to start because auth state is not good and cannot be correct unattended.');
                    runImmediately = false;
                    return false;
                }
            }
            return true;
        } catch (e) {
            throw new StageChangeError('Failed to start', { cause: e });
        } finally {
            try {
                this.initTasks({runImmediately});
            } catch (e) {
                this.logger.error(new Error('Failed to initialize tasks', {cause: e}));
            }
            this.emitComponentUpdate<Partial<ComponentClientApiJson>>({ state: this.getRunningState() });
        }
    }

    public async stop(opts: { reason?: string | Error } = {}) {
        try {
            this.stopTasks();
            this.clearRateLimitPause();
            await this.tryStopScrobbling(opts.reason);
            await this.tryStopDeadProcessing(opts.reason);
            this.nowPlayingLastPlay = undefined;
            this.nowPlayingLastSource = undefined;
            this.nowPlayingLastUpdated = undefined;
            this.setStatus('Stopped');
            this.emitComponentUpdate<Partial<ComponentClientApiJson>>({state: COMPONENT_STATE.STOPPED});
        } catch (e) {
            this.emitComponentUpdate<Partial<ComponentClientApiJson>>({state: this.getRunningState()});
            throw new StageChangeError('Failed to stop Client', { cause: e });
        }
    }

    protected async postCache(): Promise<void> {
        await super.postCache();
        this.applyScrobbleInterval();
        await this.generateStaggerMappers();
    }

    /** Runs in postCache(), after Clients have set scrobbleDelay/scrobbleDelayFloor in their constructor or doBuildInitData() */
    protected applyScrobbleInterval() {
        const scrobbleInterval = this.config.options?.scrobbleInterval;
        if(scrobbleInterval === undefined) {
            return;
        }
        if(this.scrobbleDelayFloor !== undefined && scrobbleInterval < this.scrobbleDelayFloor) {
            this.logger.warn(`scrobbleInterval (${scrobbleInterval}ms) is lower than the minimum scrobbleDelay this Client allows. Using scrobbleDelayFloor value ${this.scrobbleDelayFloor}ms instead.`);
            this.scrobbleDelay = this.scrobbleDelayFloor;
        } else {
            this.scrobbleDelay = scrobbleInterval;
        }
    }

    protected async postDatabase(): Promise<void> {
        // this.playRepo = new DrizzlePlayRepository(this.db, {logger: this.logger});
        // this.queueRepo = new DrizzleQueueRepository(this.db, {logger: this.logger});
        // this.playEventsRepo = new DrizzlePlayEventsRepository(this.db, {logger: this.logger});
        this.migrationRepo = new GenericRepository<'componentMigrations'>(this.db, 'componentMigrations', 'Component Migrations', {logger: this.logger});
        // this.playRepo.componentId = this.dbComponent.id;
        // this.queueRepo.componentId = this.dbComponent.id;
        this.tracksScrobbledTotal = this.dbComponent.countLive ?? 0;
        await this.updateQueueStats([INGRESS_QUEUE, DEAD_QUEUE]);
    }

    protected async generateStaggerMappers() {
        const {
            preCompare = [],
            compare: {
                existing = []
            } = {}
        } = this.transformRules;

        if(preCompare.length > 0) {
            const pcInits: number[] = [0],
            pcMaxStagger: number[] = [];
            for(const hook of preCompare) {
                const t = await this.transformManager.getTransformerByStage({type: hook.type, name: hook.name});
                pcInits.push(t.staggerOpts?.initialInterval ?? 0);
                pcMaxStagger.push(t.staggerOpts?.maxRandomStagger ?? 0)
            }
            this.staggerMappers.preCompare = staggerMapper<PlayObject, PlayObject>({initialInterval: Math.max(...pcInits), maxRandomStagger: Math.max(...pcMaxStagger), concurrency: 3});
        }

        if(existing.length > 0) {
            const eInits: number[] = [0],
            eMaxStagger: number[] = [];
            for(const hook of existing) {
                const t = await this.transformManager.getTransformerByStage({type: hook.type, name: hook.name});
                eInits.push(t.staggerOpts?.initialInterval ?? 0);
                eMaxStagger.push(t.staggerOpts?.maxRandomStagger ?? 0)
            }
            this.staggerMappers.existing = staggerMapper<PlayObject, PlayObject>({initialInterval: Math.max(...eInits), maxRandomStagger: Math.max(...eMaxStagger), concurrency: 3});
        }
    }

    public getRunningState(): ComponentState {
        if(this.ingressQueuePromise === undefined) {
            return COMPONENT_STATE.IDLE;
        }
        if(this.scrobbling && !this.isMonitoring()) {
            return COMPONENT_STATE.IGNORED;
        }
        return COMPONENT_STATE.RUNNING;
    }

    protected getComponentApiData() {
        return {
            authType: this.authType,
            initialized: this.initializedOnce,
            hasAuth: this.requiresAuth,
            hasAuthInteraction: this.requiresAuthInteraction,
            authed: this.authed,
        }
    }

    public getApiData(): ComponentClientApiJson {
        return {
            lastImport: undefined,
            lastImportSuccess: undefined,
            ...super.getApiData(),
            ...this.getComponentApiData(),
            mode: 'client',
            type: this.type,
            status: this.status,
            queued: this.queuedLength,
            tracksScrobbled: this.tracksScrobbled,
            countLive: this.tracksScrobbledTotal,
            deadLetterPlays: this.deadLetterQueued,
            deadLetterPlaysTotal: this.deadLetterLength,
            supportsNowPlaying: this.supportsNowPlaying,
            players: {...this.getNowPlayingPlayers()}
        }
    }

    public getNowPlayingPlayers(): Record<string, SourcePlayerJson & {expiration?: string}> {
        if(this.nowPlayingLastPlay === undefined 
            || (this.nowPlayingIsRealtime && shouldClearNPStatus(this.nowPlayingLastPlay))
            || (!this.nowPlayingIsRealtime && [CALCULATED_PLAYER_STATUSES.stale,CALCULATED_PLAYER_STATUSES.orphaned].includes(this.nowPlayingLastPlay.status.calculated as ReportedPlayerStatus))) {
            return {};
        }
        return {
            [this.nowPlayingLastPlay.platformId]: {...asJsonPlayer(this.nowPlayingLastPlay), expiration: !this.nowPlayingIsRealtime ? this.nowPlayingExpirationDate?.toISOString() : undefined }
        }
    }

    public nowPlayingSourceAllowed(source: string) {
        if(!this.supportsNowPlaying || !this.nowPlayingEnabled) {
            return false;
        }
        const {
            options = {},
        } = this.config;
        if('nowPlaying' in options && Array.isArray(options.nowPlaying)) {
            return options.nowPlaying.map(x => x.toLocaleLowerCase()).includes(source.toLocaleLowerCase());
        }
        return true;
    }

    protected initializeNowPlaying() {

        if (this.supportsNowPlaying) {

            const {
                options = {},
            } = this.config;

            // for future use...if we let user manually toggle now playing off/on
            if(this.nowPlayingEnabled === undefined) {
                const npEnv = process.env.NOW_PLAYING;
                if('nowPlaying' in options) {
                    const nowOpts = options as NowPlayingOptions;
                    this.nowPlayingEnabled = nowOpts.nowPlaying === true || Array.isArray(nowOpts.nowPlaying);
                    this.npLogger.debug(`${this.nowPlayingEnabled ? 'Enabled' : 'Disabled'} by 'nowPlaying' config`);
                } else if (npEnv !== undefined) {
                    this.nowPlayingEnabled = parseBool(npEnv);
                    this.npLogger.debug(`${this.nowPlayingEnabled ? 'Enabled' : 'Disabled'} by global ENV`);
                } else {
                    this.nowPlayingEnabled = true;
                    this.npLogger.debug(`Enabled by default config`);
                }
            }

            this.initializeNowPlayingFilter();
            this.nowPlayingInit = true;
        } else {
            this.npLogger.debug('Unsupported feature, disabled.');
        }
    }

    protected initializeNowPlayingSchedule() {

        if(this.scheduler.existsById('pn_task') === false) {
            const t = new AsyncTask('Playing Now', (): Promise<any> => {
                return this.processingPlayingNow();
            }, (err: Error) => {
                const npErr = new Error('Unexpected error while processing Now Playing queue', {cause: err});
                this.npLogger.error(npErr);
                this.warnings.push(npErr);
                this.emitComponentUpdate<Partial<ComponentClientApiJson>>({warnings: this.warnings});
            });

            // even though we are processing every 5 seconds the interval that Now Playing is updated at, and that the queue is cleared on,
            // is still set by shouldUpdatePlayingNow()
            // 5 seconds makes sure our granularity for updates is decently fast *when* we do need to actually update
            this.scheduler.addSimpleIntervalJob(new SimpleIntervalJob({milliseconds: this.nowPlayingTaskInterval}, t, {id: 'pn_task'}));
        } else {
            this.logger.verbose('Now Playing task already added to scheduler');
        }
    }

    protected initializeNowPlayingFilter() {

        const {
            options = {},
        } = this.config;

        if (this.supportsNowPlaying) {

            let sourceFilter: (queue: NowPlayingQueue) => PlatformMappedPlays | undefined;

            // sources default to being filters by name-type, alphabetically
            sourceFilter = (queue: NowPlayingQueue) => {
                const sorted = Array.from(queue.entries()).sort((a, b) => a[0].localeCompare(b[0]));
                return sorted[0][1];
            }

            if ('nowPlaying' in options) {
                const nowOpts = options as NowPlayingOptions;
                if (this.nowPlayingEnabled === undefined) {
                    this.nowPlayingEnabled = nowOpts.nowPlaying === true || Array.isArray(nowOpts.nowPlaying);
                }
                if (Array.isArray(nowOpts.nowPlaying)) {
                    // if user defined priority list of source names then we use that instead, look for source name in name-type
                    sourceFilter = (queue: NowPlayingQueue) => {
                        const entries = Array.from(queue.entries());
                        for (const s of nowOpts.nowPlaying as string[]) {
                            const sLower = s.toLocaleLowerCase();
                            const validSource = entries.find(x => x[0].toLocaleLowerCase().includes(sLower));
                            if (validSource !== undefined) {
                                return validSource[1];
                            }
                        }
                        return undefined;
                    }
                }
            }

            this.nowPlayingFilter = (queue: NowPlayingQueue): SourceMappedPlayer | undefined => {
                if (queue.size === 0) {
                    return undefined;
                }

                // get list of play(ers) for top-priority Source
                const platformPlays = sourceFilter(queue);
                if (platformPlays === undefined) {
                    return undefined;
                }
                // if only one player then return it
                const plays = Array.from(platformPlays);
                if (plays.length === 1) {
                    return plays[0][1];
                }
                // else we need to sort players to determine which to report

                // if a now playing play already exists use that platform, if any matches...
                // this way we aren't flip-flopping between multiple players for reporting now playing
                // (keeps reporting sticky based on first reported)
                if (this.nowPlayingLastPlay !== undefined) {

                    for (const [platform, data] of plays) {
                        if (platform === this.nowPlayingLastPlay.platformId
                            // only keep using sticky platform if it hasn't gone stale/orphaned
                            && (!(data.player.status?.stale ?? false) && !(data.player.status?.orphaned ?? false))) {
                            return data;
                        }
                    }
                }

                // prefer players that are not stale/orphaned
                let preferredPlays: typeof plays = plays.filter(([platform, data]) => !(data.player.status?.stale ?? false) && !(data.player.status?.orphaned ?? false));
                if(preferredPlays.length === 0) {
                    // but if there are none of these then just use whatever players are on-hand
                    preferredPlays = plays;
                }

                // otherwise sort platform alphabetically and take first
                preferredPlays.sort((a, b) => a[0].localeCompare(b[0]));
                return preferredPlays[0][1];
            }
        }
    }

    protected async postInitialize(): Promise<void> {
        super.postInitialize();
        const {
            options: {
                refreshInitialCount = this.MAX_INITIAL_SCROBBLES_FETCH
            } = {},
            options = {},
        } = this.config;

        this.initializeNowPlaying();

        // only preload if refresh is enabled
        if(this.upstreamRefresh?.refreshEnabled === true && this.preloadScrobbles) {
            let initialLimit = refreshInitialCount;
            if (refreshInitialCount > this.MAX_INITIAL_SCROBBLES_FETCH) {
                this.logger.warn(`Defined initial scrobbles count (${refreshInitialCount}) higher than maximum allowed (${this.MAX_INITIAL_SCROBBLES_FETCH}). Will use max instead.`);
                initialLimit = this.MAX_INITIAL_SCROBBLES_FETCH;
            }

            this.logger.verbose(`Preloading up to ${initialLimit} initial scrobbles...`);
            this.setStatus(`Preloading up to ${initialLimit} initial scrobbles...`);

            try  {
                const preload = await this.getScrobblesForTimeRange({
                    limit: initialLimit,
                    fetchMax: initialLimit
                });
                if(preload === undefined) {
                    this.logger.warn('Preload result was undefined!');
                } else {
                    if(preload.length === 0) {
                        this.logger.verbose(`Preloaded 0 scrobbles.`);
                        this.setStatus(`Preloaded 0 scrobbles.`);
                    } else {
                        preload.sort(sortByOldestPlayDate);
                        // we are assuming that all fetchers return latest scrobbles first (pretty sure this is the case)
                        const to = dayjs();// preload[preload.length - 1].data.playDate;
                        // plays without playDate are sorted last so if oldest has no date then none do
                        const from = preload[0].data.playDate ?? to;
                        await this.cache.cacheClientScrobbles.set<PlayObject[]>(this.getScrobbleCacheKey(from, to), preload, '60s');
                        this.scrobbleSOTRanges.push({from: from.unix(), to: to.unix()});
                        this.logger.verbose(`Preloaded ${preload.length} scrobbles from ${todayAwareFormat(from)} to ${todayAwareFormat(to)}`);
                        this.setStatus(`Preloaded ${preload.length} scrobbles`);
                    }
                }
            } catch (e) {
                const preloadErr = new SimpleError('Could not preload scrobbles', {cause: e, shortStack: true});
                this.warnings.push(preloadErr);
                this.emitComponentUpdate<Partial<ComponentClientApiJson>>({warnings: this.warnings});
                this.logger.warn(preloadErr);
            }
        }
    }

    abstract getScrobblesForTimeRange: TimeRangeListensFetcher;

    protected getScrobbleCacheKey = (from: Dayjs | number, to: Dayjs | number): string => {
        return `${this.name}-scrobbleRange-${typeof from === 'number' ? from : from.unix()}-${typeof to === 'number' ? to :to.unix()}`;
    }

    handleQueuedScrobbleRanges = async (deadRetries: number = 3) => {
            const queued = await this.playRepo.getQueuedScrobbleRange(INGRESS_QUEUE);
            const dead = await this.playRepo.getQueuedScrobbleRange(DEAD_QUEUE, {retries: deadRetries});
            this.scrobbleSOTRanges = groupPlaysToTimeRanges(queued.concat(dead), this.scrobbleSOTRanges, {staleNowBuffer: this.config.options?.refreshStaleAfter});
    }

    async getSOTScrobblesForPlay(play: PlayObject, opts: {useCache?: boolean} = {}): Promise<PlayObject[]> {
        const {useCache = true} = opts;
        const {playDate} = play.data;
        if(playDate === undefined) {
            throw new Error(`Cannot get SOT scrobbles for a play without a playDate => ${buildTrackString(play)}`);
        }
        // old plays use a fixed bucket so its cache key stays the same for every play in it, no matter what else is queued
        const bucket = historicalBucketRange(playDate);
        let range: PaginatedTimeRangeOptions | undefined = bucket ?? this.scrobbleSOTRanges.find(x => x.from <= playDate.unix() && x.to > Math.min(dayjs().subtract(this.config.options?.refreshStaleAfter ?? REFRESH_STALE_DEFAULT, 's').unix(), playDate.unix()));
        if(range === undefined) {
            this.logger.warn(`No Scrobble SOT range found! Should have been handled before this. Creating a new one for ${buildTrackString(play)}`);
            range = {
                from: playDate.subtract(DEFAULT_NEW_PADDING).unix(), 
                to: Math.min(playDate.add(DEFAULT_NEW_PADDING).unix(), dayjs().subtract(this.config.options?.refreshStaleAfter ?? REFRESH_STALE_DEFAULT, 's').unix()) 
            };
            this.scrobbleSOTRanges.push(range);
        }
        if(range.from === range.to) {
            // most apis don't allow same to/from
            // and this *probably* means we only have one play in recent history
            // so expand this with default padding to be safe
            range.from = range.from - DEFAULT_NEW_PADDING.asSeconds();
            range.to = Math.min(dayjs().unix(), range.to + 30) // 30 seconds after "to", or now
        }
        const cachedPlaysRes = useCache ? await this.cache.cacheClientScrobbles.get<PlayObject[] | Error>(this.getScrobbleCacheKey(range.from, range.to)) : undefined;
        if(cachedPlaysRes instanceof Error) {
            throw new CachedFetchError(`Skipped fetching scrobbles between ${todayAwareFormat(dayjs.unix(range.from))} and ${todayAwareFormat(dayjs.unix(range.to))}, the same fetch failed for a previous Play: ${cachedPlaysRes.message}`, {cause: cachedPlaysRes, shortStack: true});
        }
        if(cachedPlaysRes !== undefined) {
            return cachedPlaysRes;
        }
        // a bucket with too many scrobbles fails the same way every time, so its error is cached as long as its scrobbles would be
        let tooMany = false;
        try {
            const fetched = await this.getScrobblesForTimeRange(bucket === undefined ? range : {...range, fetchMax: HISTORICAL_BUCKET_FETCH_MAX});
            if(bucket !== undefined && fetched.length >= HISTORICAL_BUCKET_FETCH_MAX) {
                tooMany = true;
                // a partial list would miss duplicates, so fail like any other fetch error
                throw new Error(`Service returned ${HISTORICAL_BUCKET_FETCH_MAX} or more scrobbles between ${todayAwareFormat(dayjs.unix(range.from))} and ${todayAwareFormat(dayjs.unix(range.to))}, too many to compare against`);
            }
            const plays = fetched.map(x => ({...x, meta: {...x.meta, parsedFrom: PARSED_FROM.history}}));
            plays.sort(sortByOldestPlayDate);
            await this.cache.cacheClientScrobbles.set<PlayObject[] | Error>(this.getScrobbleCacheKey(range.from, range.to), plays, bucket !== undefined ? HISTORICAL_BUCKET_TTL_MS : (this.config.options?.refreshStaleAfter ?? REFRESH_STALE_DEFAULT) * 1000);
            return plays;
        } catch (e: any) {
            await this.cache.cacheClientScrobbles.set<PlayObject[] | Error>(this.getScrobbleCacheKey(range.from, range.to), e, tooMany ? HISTORICAL_BUCKET_TTL_MS : '10s');
            throw new SimpleError('Cannot get historical plays', {cause: e, shortStack: true});
        }
    }
    
    /**
     * Scrobbles on the service played before `ms`, at most `max` (fetching stops there). undefined => this Client can't fetch its service's scrobbles.
     * An export keeping onboarding bursts checks this before sending plays before 2 Jan 1970 without a dupe check.
     * */
    async countScrobblesBefore(ms: number, max: number): Promise<number | undefined> {
        if(!this.upstreamRefresh.refreshEnabled) {
            return undefined;
        }
        // plays before 1970 are not checked, most services reject negative timestamps
        const fetched = await this.getScrobblesForTimeRange({from: 0, to: Math.floor((ms - 1) / 1000), fetchMax: max});
        return Math.min(fetched.length, max);
    }

    public async alreadyScrobbled(playObj: PlayObject, log?: boolean): Promise<[boolean, PlayMatchResult]> {
        const result = await this.existingPlay(playObj, await this.withoutSeparateListens(playObj, await this.getSOTScrobblesForPlay(playObj)));
        return [result.match, result];
    }

    /**
     * Leave out the service's scrobbles that this Client sent for a *different* listen of the same player as `play`.
     *
     * The player already decided they are separate listens (IE a track played again right after itself), but the service's copies
     * carry no listen provenance, so without this the repeat fuzzy-matches the earlier scrobble ("reported at start vs end") and is dropped as a duplicate (#691)
     * */
    protected withoutSeparateListens = async (play: PlayObject, serviceScrobbles: PlayObject[]): Promise<PlayObject[]> => {
        const listen = play.meta.listen;
        if (listen === undefined || serviceScrobbles.length === 0) {
            return serviceScrobbles;
        }
        // far enough back to reach a listen that ended right as this one started, the case the fuzzy match catches
        const bufferTime = (play.data.duration ?? 0) + 60;
        const separateListens = (await this.playRepo.getTemporallyClosePlays(play, {states: ['scrobbled'], notId: play.id, bufferTime}))
            .map(x => x.play)
            .filter(x => x.meta.listen?.tracker === listen.tracker && x.meta.listen.seq !== listen.seq);
        if (separateListens.length === 0) {
            return serviceScrobbles;
        }
        // the service's copy has the timestamp this Client sent: the play's start, or its end for Sources that scrobble at the end (Spotify)
        const sentAt = separateListens.flatMap(x => [x.data.playDate, getScrobbleTsSOCDate(x)]).filter(x => x !== undefined);
        return serviceScrobbles.filter(x => x.data.playDate === undefined || !sentAt.some(sent => Math.abs(sent.diff(x.data.playDate, 's')) <= 10));
    }

    formatPlayObj = (obj: any, options: FormatPlayObjectOptions = {}) => {
        this.logger.warn('formatPlayObj should be defined by concrete class!');
        return obj;
    }

    /** @param opts.nonLive the play came from an import job, count it separately from live scrobbles */
    addScrobbledTrack = async (playObj: PlayObject, opts: {nonLive?: boolean} = {}) => {
        this.emitEvent('scrobble', { play: playObj });
        try {
            if (opts.nonLive) {
                await this.incrementCountNonLive();
            } else {
                await this.incrementCountLive();
            }
        } catch (e) {
            this.logger.warn(new Error('Unable to update scrobble count', {cause: e}));
        }
        //this.scrobbledPlayObjs.add({play: playObj, scrobble: scrobbledPlay});
        this.scrobbledCounter.labels(this.getPrometheusLabels()).inc();
        //this.lastScrobbledPlayDate = playObj.data.playDate;
        // these are reported as live counts
        if (!opts.nonLive) {
            this.tracksScrobbled++;
            this.tracksScrobbledTotal++;
        }
    }

    /** Notify about a play that failed to scrobble. Import job plays don't notify per play, the job reports failures itself */
    protected notifyScrobbleFailure = async (playObj: PlayObject, payload: Omit<WebhookPayload, 'identifier'>) => {
        if (playObj.meta?.jobId !== undefined) {
            return;
        }
        await this.notify(payload);
    }

    findExistingSubmittedPlayObj = async (playObjPre: PlayObject): Promise<([undefined, undefined] | [undefined, ScrobbledPlayObject[]] | [ScrobbledPlayObject, ScrobbledPlayObject[]])> => {

        const {play: playObj} = await this.transformPlay(playObjPre, TRANSFORM_HOOK.candidate);

        if(this.transformRules.compare?.existing === undefined) {
            // if no existing transform then we can run cheap db match
            const cheapExisting = await this.playRepo.checkExisting(playObj, {states: ['scrobbled'], notId: playObjPre.id});
            if(cheapExisting !== undefined) {
                const s: ScrobbledPlayObject = {play: cheapExisting.play, scrobble: cheapExisting.play.scrobble?.mergedScrobble};
                return [s, [s]];
            }
        }

        const duplicateTimeThreshold = this.config.options?.duplicateTimeThreshold;
        const closeTemporalPlays = await this.playRepo.getTemporallyClosePlays(playObj, {states: ['scrobbled'], notId: playObjPre.id, bufferTime: duplicateTimeThreshold});

        const dtInvariantMatches = (await pMap(closeTemporalPlays.map(x => x.play), this.staggerMappers.existing(async x => (await this.transformPlay(x, TRANSFORM_HOOK.existing)).play), {concurrency: 3}))
            .filter(x => playObjDataMatch(playObj, x));

        if (dtInvariantMatches.length === 0) {
            return [undefined, []];
        }

        const matchPlayDate = dtInvariantMatches.find((x: PlayObject) => {
            const temporalComparison = comparePlayTemporally(x, playObj, {logger: this.logger, diffThreshold: duplicateTimeThreshold});
            return hasAcceptableTemporalAccuracy(temporalComparison.match)
        });

        if (matchPlayDate === undefined) {
            // data matched but none were close enough in time to be the same play
            return [undefined, []];
        }

        const s: ScrobbledPlayObject = {play: matchPlayDate, scrobble: matchPlayDate.scrobble?.mergedScrobble};

        return [s, [s]];
    }

    public async scrobble(playObj: PlayObject, opts?: { delay?: number | false, signal?: AbortSignal } & QueueContext): Promise<PlayObject> {
        const {delay: delayDuration, signal} = opts || {};
        const scrobbleDelay = delayDuration === undefined ? this.scrobbleDelay : (delayDuration === false ? 0 : delayDuration);
        if (scrobbleDelay !== 0) {
            const lastScrobbleDiff = dayjs().diff(this.lastScrobbleAttempt, 'ms');
            const remainingDelay = scrobbleDelay - lastScrobbleDiff;
            if (remainingDelay > 0) {
                this.logger.debug(`Waiting ${remainingDelay}ms to scrobble so time passed since previous scrobble is at least ${scrobbleDelay}ms`);
                if(signal !== undefined) {
                    await delay(signal, remainingDelay);
                } else {
                    await sleep(remainingDelay);
                }
                
            }
        }
        try {
            this.setStatus(`Scrobbling Play ${playObj.uid}`);
            const result = await this.doScrobble(playObj, opts);
            const {
                scrobble = {}
            } = playObj;
            playObj.scrobble = {
                ...scrobble,
                payload: result.payload,
                warnings: result.warnings,
                createdAt: dayjs(),
                response: result.response,
                mergedScrobble: result.mergedScrobble !== undefined ? statefulInvariantTransform(result.mergedScrobble) : undefined
            }
            return playObj;
        } finally {
            this.lastScrobbleAttempt = dayjs();
        }
    }

    /** The service's write rate limit, for Clients that track one. Scrobbling and exports wait when few points are left */
    public async writeBudget(): Promise<WriteBudget | undefined> {
        return undefined;
    }

    /**
     * Stop scrobbling and Now Playing until the rate limit resets, when fewer points than the reserve are left.
     * The Client is IDLE while paused and restarts itself at the reset. Returns true when paused
     * */
    protected async pauseForWriteBudget(): Promise<boolean> {
        const budget = await this.writeBudget();
        if (budget === undefined || budget.remaining > budget.reserve) {
            return false;
        }
        const window = policyWindow(budget.policy);
        const message = `Paused, rate limit reserve reached with ${budget.remaining} of ${budget.limit} points left${window !== undefined ? ` per ${window}` : ''}. Resumes at ${todayAwareFormat(dayjs(budget.reset))}`;
        clearTimeout(this.rateLimitPause?.timer);
        const timer = setTimeout(() => this.resumeAfterRateLimit(), Math.max(budget.reset - Date.now(), 1000));
        this.rateLimitPause = {message, timer};
        this.setStatus(message);
        this.logger.warn(message);
        await this.notify({title: 'Scrobbling Paused', message, priority: 'warn'});
        return true;
    }

    protected resumeAfterRateLimit() {
        this.rateLimitPause = undefined;
        if (this.isReady() && !this.scrobbling) {
            this.logger.info('Rate limit has reset, resuming scrobbling');
            this.initScrobbleMonitoring().catch((e) => this.logger.error(new Error('Failed to resume scrobbling after rate limit reset', {cause: e})));
        }
    }

    protected clearRateLimitPause() {
        clearTimeout(this.rateLimitPause?.timer);
        this.rateLimitPause = undefined;
    }

    protected abstract doScrobble(playObj: PlayObject, context?: QueueContext): Promise<ScrobbleActionResult & {play?: PlayObject}>

    public abstract playToClientPayload(playObject: PlayObject): object

    initScrobbleMonitoring = async (options: {force?: boolean, notify?: boolean} = {}) => {
        const {force = false, notify = false} = options;

        if(!this.isReady() || force) {
            try {
                await this.initialize(options);
            } catch (e: any) {
                this.logger.error(new Error('Cannot start monitoring because Client is not ready', {cause: e}));
                if(notify) {
                    await this.notify( {title: `Processing Error`, message: `Cannot start monitoring because Client is not ready: ${truncateStringToLength(500)(messageWithCausesTruncatedDefault(e))}`, priority: 'error'});
                }
                return;
            }
        }
        // a second run would no-op but its cleanup would untrack the running one (IE re-authentication of a running client)
        if(this.ingressQueuePromise !== undefined) {
            return;
        }
        this.setStatus('Starting scrobbling processing');
        // keep local reference since controller is unset before catch may run
        const ingressQueueAbortController = new AbortController();
        this.ingressQueueAbortController = ingressQueueAbortController;
        this.ingressQueuePromise = spawn(ingressQueueAbortController.signal, async (signal, { defer, fork }) => {

            defer(async () => {
                this.scrobbling = false;
                this.emitEvent('statusChange', {status: 'Idle'});
                this.emitComponentUpdate<Partial<ComponentClientApiJson>>({state: COMPONENT_STATE.IDLE});
            });

            await this.startScrobbling(signal);
        }).catch((e) => {
            const componentUpdate: Partial<ComponentClientApiJson> = {
                state: COMPONENT_STATE.IDLE
            };
            if (isAbortError(e)) {
                const err = generateLoggableAbortReason('Scrobble processing stopped', ingressQueueAbortController.signal);
                this.logger.info(err);
                //this.logger.trace(e);
                componentUpdate.status = 'Processing cancelled';
            } else if (e instanceof RateLimitPauseError) {
                componentUpdate.status = e.message;
            } else {
                const err = new Error('Scrobble processing stopped with error', { cause: e });
                this.logger.warn(err);
                componentUpdate.status = 'Processing stopped with error';
                this.warnings.push(err);
                componentUpdate.warnings = this.warnings;
            }
            this.emitComponentUpdate<Partial<ComponentClientApiJson>>(componentUpdate);
        }).finally(() => {
            this.ingressQueueAbortController = undefined;
            this.ingressQueuePromise = undefined;
        });
    }

    startScrobbling = async (signal: AbortSignal) => {
        signal.throwIfAborted();

        // reset poll attempts if already previously run
        this.scrobbleRetries = 0;

        const {
            options: {
                maxRequestRetries = 5,
                retryMultiplier = DEFAULT_RETRY_MULTIPLIER,
            } = {},
        } = this.config;

        if(this.scrobbling === true) {
            this.logger.warn(`Already scrobble processing! Processing needs to be stopped before it can be started`);
            return;
        }

        // can't have negative retries!
        const maxRetries = Math.max(0, maxRequestRetries);

        while (this.scrobbleRetries <= maxRetries) {
            try {
                await this.doProcessing(signal);
            } catch (e: any) {
                if(isAbortError(e) || e instanceof RateLimitPauseError) {
                    throw e;
                }
                if(!this.isUsable()) {
                    this.logger.warn('Stopping scrobble processing due to client no longer usable.');
                    await this.notify({title: `Processing Error`, message: `Encountered error while scrobble processing and client is no longer usable, stopping processing!. | Error: ${e.message}`, priority: 'error'});
                    throw e;
                }
                if (this.authGated()) {
                    this.logger.warn('Stopping scrobble processing due to client no longer being authenticated.');
                    await this.notify({title: ` Processing Error`, message: `Encountered error while scrobble processing and client is no longer authenticated, stopping processing!. | Error: ${e.message}`, priority: 'error'});
                    throw e;
                }
                if (this.scrobbleRetries < maxRetries) {
                    const delayFor = pollingBackoff(this.scrobbleRetries + 1, retryMultiplier);
                    this.logger.info(`Scrobble processing retries (${this.scrobbleRetries}) less than max processing retries (${maxRetries}), restarting processing after ${delayFor} second delay...`);
                    await this.notify({title: `Processing Retry`, message: `Encountered error while polling but retries (${this.scrobbleRetries}) are less than max poll retries (${maxRetries}), restarting processing after ${delayFor} second delay. | Error: ${e.message}`, priority: 'warn'});
                    await sleep((delayFor) * 1000);
                } else {
                    this.logger.warn(`Scrobble processing retries (${this.scrobbleRetries}) equal to max processing retries (${maxRetries}), stopping processing!`);
                    await this.notify({title: `Processing Error`, message: `Encountered error while scrobble processing and retries (${this.scrobbleRetries}) are equal to max processing retries (${maxRetries}), stopping processing!. | Error: ${e.message}`, priority: 'error'});
                    throw e;
                }
                this.scrobbleRetries++;
            }
        }
    }

    tryStopScrobbling = async (reason?: string | Error) => {
        if(this.scrobbling === false) {
            this.logger.verbose(`Polling is already stopped!`);
            return;
        }
        if(this.ingressQueueAbortController === undefined) {
            this.logger.error('No abort controller found! Nothing to stop.');
            return false;
        }
        this.ingressQueueAbortController.abort(reason)
        let timePasssed = 0;
        while(this.scrobbling === true && timePasssed < (this.scrobbleWaitStopInterval * 10)) {
            await sleep(this.scrobbleWaitStopInterval);
            timePasssed += this.scrobbleWaitStopInterval;
            this.logger.verbose(`Waiting for scrobble processing stop signal to be acknowledged (waited ${timePasssed}ms)`);
        }
        if(this.scrobbling === true) {
            throw new Error('Could not stop scrobble processing! Or signal was lost');
        }
        return true;
    }

    tryStopDeadProcessing = async (reason?: string | Error) => {
        if(this.deadQueueProcessing === false) {
            this.logger.verbose(`Dead queue processing is already stopped`);
            return;
        }
        if(this.deadQueueAbortController === undefined) {
            this.logger.error('No abort controller found! Nothing to stop.');
            return false;
        }
        this.deadQueueAbortController.abort(reason)
        let timePasssed = 0;
        while(this.deadQueueProcessing === true && timePasssed < (this.scrobbleWaitStopInterval * 10)) {
            await sleep(this.scrobbleWaitStopInterval);
            timePasssed += this.scrobbleWaitStopInterval;
            this.logger.verbose(`Waiting for dead queue processing stop signal to be acknowledged (waited ${timePasssed}ms)`);
        }
        if(this.deadQueueProcessing === true) {
            throw new Error('Could not stop dead queue processing! Or signal was lost');
        }
        return true;
    }

    protected timedQueueNext = async () => {
        // the play is unknown until found so this stage has no job label
        const end = playStageSeconds.startTimer({mode: this.componentType, name: this.getSafeExternalName(), job: '', stage: 'queue_next'});
        try {
            return await this.playRepo.getQueueNext(INGRESS_QUEUE, this.parkedPlays.size > 0 ? {notIds: [...this.parkedPlays]} : {});
        } finally {
            end();
        }
    }

    protected doProcessing = async (signal: AbortSignal): Promise<true | undefined> => {
        signal.throwIfAborted();
        this.logger.info('Scrobble processing started');
        this.emitEvent('statusChange', {status: 'Running'});
        this.emitComponentUpdate<Partial<ComponentClientApiJson>>({state: COMPONENT_STATE.RUNNING});

        try {
            this.setStatus('Waiting for Plays from Sources');
            this.scrobbling = true;
            if(!this.upstreamRefresh.refreshEnabled) {
                this.logger.verbose('Scrobble refresh is DISABLED. All queued scrobbles will likely always be scrobbled (nothing to check duplicates against).');
            }
            while (true) {
                signal.throwIfAborted();
                //let queueEmpty = await this.playRepo.hasQueueNext(CLIENT_INGRESS_QUEUE); // this.queuedLength; // this.queuedScrobbles.length === 0;
                let nextQueued = await this.timedQueueNext();
                if(nextQueued !== undefined) {
                    let processed = 0;
                    while (nextQueued !== undefined) {
                        if (await this.pauseForWriteBudget()) {
                            // the Play stays queued
                            throw new RateLimitPauseError(this.rateLimitPause?.message);
                        }
                        if(!(await this.handlePlayProcessing(nextQueued, signal))) {
                            processed++;
                        }
                        if(this.errors.length > 0) {
                            // we made it through a scrobble without any issues so clear any issue we may have previously had
                            this.errors = [];
                            this.emitComponentUpdate<Partial<ComponentClientApiJson>>({errors: []});
                        }
                        nextQueued = await this.timedQueueNext();
                    }
                    // emitted only after draining at least one queued Play (unlike Source's queueEmptied, emitted on every idle poll)
                    // so waiting for it after queueing a Play means "that Play has been processed". processed = Plays handled in this drain
                    // parked Plays are still queued, so a drain that only parked Plays is not an emptied queue
                    if(processed > 0) {
                        this.emitEvent('queueEmptied', {processed});
                    }
                    this.setStatus('Waiting for Plays from Sources');
                }
                this.updateDates({lastActiveAt: dayjs(), lastReadyAt: dayjs()});
                await delay(signal, this.scrobbleSleep);
            }
        } catch (e) {
            if(!isAbortError(e) && !(e instanceof RateLimitPauseError)) {
                this.logger.error('Scrobble processing interrupted');
                this.logger.error(e);
            }
            this.emitEvent('statusChange', {status: 'Idle'});
            this.emitComponentUpdate<Partial<ComponentClientApiJson>>({state: COMPONENT_STATE.IDLE});
            this.scrobbling = false;
            throw e;
        }
    }

    /**
     * @param opts.excludeJobPlays skip plays exported by import jobs, so a failing export can't flood the queue on every scheduled run. User-initiated retries include them
     * */
    processDeadLetterQueue = async (attemptWithRetries?: number, reason?: string, sync?: boolean, opts: {excludeJobPlays?: boolean} = {}) => {

        if (!(await this.isReady())) {
            this.deadLogger.warn('Cannot process dead letter scrobbles because client is not ready.');
            return;
        }
        if(this.deadQueueAbortController !== undefined) {
            this.deadLogger.warn('Dead scrobbles are currently being processed, cannot restart right now.');
            return;
        }

        const {
            options: {
                deadLetterRetries = 3
            } = {}
        } = this.config;

        const retries = attemptWithRetries ?? deadLetterRetries;

        // keep local reference since controller is unset in finally
        const deadQueueAbortController = new AbortController();
        this.deadQueueAbortController = deadQueueAbortController;
        this.deadQueuePromise = spawn(deadQueueAbortController.signal, async (signal, { defer, fork }) => {

            defer(async () => {
                this.deadQueueProcessing = false;
                this.emitEvent('queueState', {queueName: 'dead', status: 'Idle'});
            });

            this.emitEvent('queueState', {queueName: 'dead', status: 'Running'});

            //const processable = await this.queueRepo.getQueueCount(this.dbComponent.id, [INGRESS_QUEUE], [QUEUE_STATUS_FAILED], retries);
            const processableArgs: QueryPlaysOpts  = {queues: [{queueName: INGRESS_QUEUE, queueStatus: QUEUE_STATUS_FAILED, retries}], with: ['queues'], ...(opts.excludeJobPlays ? {jobId: null} : {})};
            let processable = await this.playRepo.findPlaysPaginated<'queueStates'>(processableArgs);
            if (!opts.excludeJobPlays) {
                // every other place that tracks deadLetterQueued includes job plays, so an excluded total would undercount it
                this.deadLetterQueued = processable.meta.total;
            }

            const total = await this.queueRepo.getQueueCount(this.dbComponent.id, [INGRESS_QUEUE], {queueStatus: [QUEUE_STATUS_FAILED], retries: 10000});
            this.deadLetterLength = total;
            const queueStatus = `${processable.meta.total} of ${total} dead scrobbles have less than ${retries} retries, ${processable.meta.total === 0 ? 'will skip processing.': 'processing now...'}`;
            if (processable.meta.total === 0) {
                this.deadLogger.verbose(queueStatus);
                return;
            }
            this.setStatus(`Queuing ${processable} Dead Plays...`);
            this.logger.info(queueStatus);
            let more = true;
            let offset = 0;
            while(more) {
                await this.queuePlay(processable.data, {reason});
                more = processable.data.length === processable.meta.limit;
                if(more) {
                    offset += processable.meta.limit;
                    processable = await this.playRepo.findPlaysPaginated<'queueStates'>({...processableArgs, offset});
                }
            }
            this.setStatus(`All processable Dead Plays have been queued`);
            this.logger.info(`All processable Dead Plays have been queued`);

            if(sync) {
                await waitForEvent(signal,this.emitter,'queueEmptied');
                this.setStatus(`Finished processing Dead Plays`);
                this.logger.info('Finished processing Dead Plays');
            }
        }).catch((e) => {
            if (isAbortError(e)) {
                const err = generateLoggableAbortReason('Dead scrobble processing stopped', deadQueueAbortController.signal);
                this.logger.info(err);
                this.logger.trace(e)
            } else {
                this.logger.warn(new Error('Dead scrobble processing stopped with error', { cause: e }));
            }
        }).finally(() => {
            this.deadQueueAbortController = undefined;
            this.deadQueuePromise = undefined;
        });
    }

    async processPlay(playEntity: PlayWith<'queueStates' | 'events'>, signal?: AbortSignal): Promise<PlayProcessingResult> {
        signal?.throwIfAborted();

        const queueState = playEntity.queueStates.find(x => x.queueName === INGRESS_QUEUE);
        if(queueState === undefined) {
            throw new Error(`Play ${playEntity.uid} does not have an ${INGRESS_QUEUE} queue state`);
        }
        queueState.error = null;
        const {
            context = {},
        } = queueState
        const {
            useCache = true,
            isRetry = false,
            transform = true,
            dupeCheck = true,
            ignoreActions = false,
            upstreamCheck = true,
        } = context ?? {};

        const isDead = queueState.retries > 0 || isRetry;

        const logger = isDead ? childLogger(this.logger, ['Dead', `Play ${playEntity.uid}`]) : childLogger(this.logger, [`Play ${playEntity.uid}`]);
        this.setStatus(`Processing ${isDead ? 'Dead ' : ''}Play ${playEntity.uid}`);

        let processError: Error | undefined;
        const events: Omit<PlayEvent, 'playId'>[] = [];

        try {
            if (!isRetry && !playEntity.play.meta.wasMonitored) {
                this.logger.debug(`Not processing ${buildTrackString(playEntity.play)} because monitoring was disabled when Play was queued.`);
                events.push(stateChangeToPlayEvent({ state: 'discarded', reason: 'Monitoring was disabled when Play was queued' }));
                events.push(queueCompletionStateToPlayEvent({...queueState, queueStatus: 'completed'}));
                playEntity.state = 'discarded';
                return {playEntity, queue: queueState, events};
            }

            if(transform) {
                const {play, steps} = await timed(playStageSeconds, this.playStageLabels(playEntity.play, 'transform'), () => this.transformPlay(playEntity.play, TRANSFORM_HOOK.preCompare, {useCachedResult: useCache}));
                if(steps.length > 0) {
                    events.push({...transformToPlayEvent(steps), createdAt: dayjs()});
                    const step = ignoreActions ? undefined : getLastLifecycleStepWithAction(steps);
                    if(step !== undefined && step.actionResult !== actionTermSchema.enum.approve) {
                        this.logger.debug(`${buildTrackString(playEntity.play)} was marked ${actionTermPlayState[step.actionResult]} by Stage ${step.stageName}${step.actionReason !== undefined ? `: ${step.actionReason}` : ''}`);
                        events.push(stateChangeToPlayEvent({ state: actionTermPlayState[step.actionResult], reason: step.actionReason ?? 'Triggered by a Stage' }));
                        events.push(queueCompletionStateToPlayEvent({...queueState, queueStatus: QUEUE_STATUS_COMPLETED}));
                        playEntity.state = actionTermPlayState[step.actionResult];
                        playEntity.play = play;
                        return {playEntity, queue: queueState, events};
                    }
                }
                playEntity.play = play;
            }

            let historicalPlays: PlayObject[] = [];

            if (dupeCheck && upstreamCheck && this.upstreamRefresh.refreshEnabled) {
                await timed(playStageSeconds, this.playStageLabels(playEntity.play, 'upstream_ranges'), () => this.handleQueuedScrobbleRanges());
                try {
                    historicalPlays = await timed(playStageSeconds, this.playStageLabels(playEntity.play, 'upstream_fetch'), () => this.getSOTScrobblesForPlay(playEntity.play, {useCache: !(isRetry || !useCache)}));
                } catch (e: any) {
                    if(e instanceof PlayParkedError) {
                        throw e;
                    }

                    let historicalError: Error;
                    if (e instanceof CachedFetchError) {
                        logger.warn(`${buildTrackString(playEntity.play)} from Source '${playEntity.play.meta.source}' => Previous error while getting historical scrobbles means this scrobble cannot be compared, will queue as dead for now.`);
                        logger.trace(e);
                        historicalError = e;
                    } else {
                        historicalError = new SimpleError(`${buildTrackString(playEntity.play)} from Source '${playEntity.play.meta.source}' => cannot get historical scrobbles, will queue as dead for now.`, { cause: e, shortStack: true });
                        logger.warn(historicalError);
                    }
                    processError = historicalError;
                    playEntity.state = 'failed';
                    events.push(stateChangeToPlayEvent({state: 'failed'}));
                    queueState.queueStatus = QUEUE_STATUS_FAILED;
                    queueState.error = historicalError;
                    events.push(queueCompletionStateToPlayEvent({...queueState}));
                    throw new PlayProcessingError(historicalError, {playEntity, events, queue: queueState, showStopping: false});
                    //deadQueueEntity = await this.addDeadLetterScrobble(playEntity, e);
                }
                signal?.throwIfAborted();
            }

            let isDupe = false;
            if(dupeCheck) {
                const { summary, ...matchResult } = await timed(playStageSeconds, this.playStageLabels(playEntity.play, 'dupe_check'), async () => this.existingPlay({...playEntity.play, id: playEntity.id, uid: playEntity.uid}, await this.withoutSeparateListens(playEntity.play, historicalPlays)));
                events.push(dupeCheckToPlayEvent({ summary, ...matchResult, createdAt: dayjs().toISOString() }));
                isDupe = matchResult.match;
            }

            signal?.throwIfAborted();
            if (!isDupe) {
                const { play: transformedScrobble, steps } = transform ? await timed(playStageSeconds, this.playStageLabels(playEntity.play, 'transform'), () => this.transformPlay(playEntity.play, TRANSFORM_HOOK.postCompare, {useCachedResult: useCache})) : {play: playEntity.play, steps: []};
                playEntity.play = transformedScrobble;
                if (steps.length > 0) {
                    events.push({ ...transformToPlayEvent(steps), createdAt: dayjs() });
                    const step = ignoreActions ? undefined : getLastLifecycleStepWithAction(steps);
                    if(step !== undefined && step.actionResult !== actionTermSchema.enum.approve) {
                        this.logger.debug(`${buildTrackString(playEntity.play)} was marked ${actionTermPlayState[step.actionResult]} by Stage ${step.stageName}${step.actionReason !== undefined ? `: ${step.actionReason}` : ''}`);
                        events.push(stateChangeToPlayEvent({ state: actionTermPlayState[step.actionResult], reason: step.actionReason ?? 'Triggered by a Stage' }));
                        events.push(queueCompletionStateToPlayEvent({...queueState, queueStatus: QUEUE_STATUS_COMPLETED}));
                        playEntity.state = actionTermPlayState[step.actionResult];
                        return {playEntity, queue: queueState, events};
                    }
                }
                signal?.throwIfAborted();
                try {
                    const scrobbledPlay = await timed(playStageSeconds, this.playStageLabels(playEntity.play, 'scrobble_request'), () => this.scrobble(transformedScrobble, { signal, ...(context ?? {})}));
                    const { scrobble } = scrobbledPlay;
                    if(scrobble !== undefined) {
                        events.push(scrobbleToPlayEvent(scrobble));
                    }
                    //currQueuedPlay.play = scrobbledPlay;
                    await this.addScrobbledTrack(scrobbledPlay, {nonLive: playEntity.jobId !== null && playEntity.jobId !== undefined});
                    events.push(stateChangeToPlayEvent({state: 'scrobbled'}));
                    events.push(queueCompletionStateToPlayEvent({...queueState, queueStatus: QUEUE_STATUS_COMPLETED}));
                    this.scrobbleRetries = 0;
                    playEntity.state = 'scrobbled';
                    // null (not undefined) so the db update clears any error from a previous failed attempt
                    playEntity.error = null;
                    return {playEntity, events, queue: queueState};
                } catch (e) {
                    const scrobbleRes: ScrobbleResult = {
                        createdAt: dayjs()
                    }

                    const submitError = findCauseByReference(e, ScrobbleSubmitError);
                    if (submitError !== undefined) {
                        scrobbleRes.payload = submitError.payload;
                        scrobbleRes.response = submitError.responseBody;
                        scrobbleRes.error = serializeError(submitError);
                    } else {
                        scrobbleRes.payload = this.playToClientPayload(transformedScrobble);
                        scrobbleRes.error = serializeError(e);
                    }
                    events.push(scrobbleToPlayEvent(scrobbleRes));
                    playEntity.state = 'failed';
                    events.push(stateChangeToPlayEvent({state: 'failed'}));
                    queueState.queueStatus = QUEUE_STATUS_FAILED;
                    if (hasUpstreamError(e, false)) {
                        //handledShiftedPlay = true;
                        const nonShowStoppingError = new Error(`Could not scrobble but error was not show stopping. May be retried automatically in Dead Queue`, { cause: e });
                        events.push(queueCompletionStateToPlayEvent({...queueState, queueStatus: QUEUE_STATUS_FAILED, error: nonShowStoppingError}));
                        queueState.error = nonShowStoppingError;
                        logger.warn(nonShowStoppingError);
                        processError = nonShowStoppingError;
                        throw new PlayProcessingError(nonShowStoppingError, {playEntity, queue: queueState, events, showStopping: false});
                    } else {
                        //this.queuedScrobbles.unshift(currQueuedPlay);
                        //handledShiftedPlay = true;
                        const showStoppingError = new Error('Error occurred while trying to scrobble', { cause: e });
                        events.push(queueCompletionStateToPlayEvent({...queueState, queueStatus: QUEUE_STATUS_FAILED, error: showStoppingError}));
                        queueState.error = showStoppingError;
                        processError = showStoppingError;
                        throw new PlayProcessingError(showStoppingError, {playEntity, queue: queueState, events, showStopping: true});
                    }
                }
            } else {
                this.setStatus(`Play ${playEntity.id} detected as dupe`);
                this.scrobbleRetries =  0;
                playEntity.state = 'duped';
                events.push(stateChangeToPlayEvent({state: 'duped'}));
                events.push(queueCompletionStateToPlayEvent({...queueState, queueStatus: QUEUE_STATUS_COMPLETED}));
                return {playEntity, events, queue: queueState};
            }
        } catch (e: any) {
            if(e instanceof PlayProcessingError || e instanceof PlayParkedError) {
                throw e;
            }
            if(isAbortError(e)) {
                events.push(stateChangeToPlayEvent({state: 'failed'}));
                const abortSignal = signal ?? this.ingressQueueAbortController?.signal;
                events.push(queueCompletionStateToPlayEvent({...queueState, queueStatus: QUEUE_STATUS_FAILED, error: abortSignal !== undefined ? generateLoggableAbortReason('Interrupted by abort signal', abortSignal) : e}));
                throw e;
            }
            if(!events.some(x => x.eventName === PLAY_EVENT_TYPE.playStateChange)) {
                events.push(stateChangeToPlayEvent({state: 'failed'}));
                playEntity.state = 'failed';
            }
            if(!events.some(x => x.eventName === PLAY_EVENT_TYPE.queueStateChange)) {
                events.push(queueCompletionStateToPlayEvent({...queueState, queueStatus: QUEUE_STATUS_FAILED, error: e}));
            }
            throw new PlayProcessingError(e, {playEntity, queue: queueState, events, showStopping: true});
        }
    }

    async findPreQueueExistingPlay(queueablePlay: PlayObject, context?: QueueContext & {isRetry?: boolean}) {
        /**
        * WHEN RUN IN A CLIENT COMPONENT
        * 
        * we *always* do checkExisting because by the time we are queueing plays
        * * they should have already passed this check in a Source
        * * or user has manually/forced a Play to be discovered on a Source
        * * or we are running a migration job (future functionality)
        * 
        * and clients will never have the same level of noise/repeat polling as a source so its more useful to store and log all dupes
        */

        // we should be adding Plays to the queue without any transforms
        // so run on "raw" play input
        // if we have seen a play with close temporality with the exact input hash then skip it entirely
        // import job plays are transformed by the job before queueing, so match on the untransformed mirror play they carry
        const isJobPlay = queueablePlay.meta?.jobId !== undefined;
        if(isJobPlay && context?.dupeCheck === false) {
            // checkExisting matches burst plays a second apart to each other, so only look for the same mirror play queued again (IE after a restart)
            return await this.playRepo.findJobPlayExact(queueablePlay, {jobId: queueablePlay.meta.jobId!, input: queueablePlay.original?.play ?? queueablePlay, notStates: ['failed']});
        }
        const cheapInputExisting = await this.playRepo.checkExisting(queueablePlay, {
                inputHash: isJobPlay ? (queueablePlay.original?.play ?? queueablePlay) : queueablePlay,
                // existing should have been created *before* this play
                seenAt: {
                    type: 'lt',
                    date: dayjs(),
                },
                // if this play is passed by a source
                // then the playobject has the id of the source (parent) play
                // and we can additionally check for frozen source play hash to bypass differences
                // caused by lifecycle transforms
                parentId: isJobPlay ? undefined : queueablePlay.id,
                // a job play that failed before (IE the client was misconfigured) is queued again when exported again
                states: isJobPlay ? (PLAY_CLIENT_STATE as PlayClientState[]).filter(x => x !== 'failed') : undefined,
            });
        if (cheapInputExisting !== undefined) {
            this.logger.trace(`Not adding ${buildTrackString(queueablePlay)} to queue because it already exists in db as Play ${cheapInputExisting.uid}`);
            return cheapInputExisting;
        }
        if (isJobPlay) {
            // the hash check is enough for job plays and a fuzzy scan of the whole queue per play would be too slow for bulk exports
            return;
        }

        // may not be needed but if not existing cheap then
        // we run a second check against only queued plays
        // with the more comprehensive scoring dupe check
        let offset = 0;
        while (true) {
            const { data, meta } = await this.playRepo.getQueued(INGRESS_QUEUE, { offset, retries: 0 });
            const existingQueued = await this.existingPlay(queueablePlay, data.map(x => x.play), false);
            // closestMatchedPlay is always set when match is true and queued plays from db always have an id
            const matchedId = existingQueued.closestMatchedPlay?.id;
            // want to be very confident of this
            if (existingQueued.match && existingQueued.score > 0.99 && matchedId !== undefined) {
                this.logger.trace(`Not adding to queue because it is already in the queue\n${existingQueued.summary}`);
                return await this.playRepo.findByIdWith<'queueStates' | 'parent'>(matchedId, ['queues','parent']);
            }
            if (data.length < meta.limit) {
                break;
            }
            offset += meta.limit;
        }
        return;
    }

    queuePlayingNow = async (data: SourcePlayerObj, source: SourceIdentifier) => {
        if(this.rateLimitPause !== undefined) {
            this.logger.debug('Not queueing now playing because scrobbling is paused by the rate limit reserve');
            return;
        }
        if(!this.isReady()) {
            this.logger.debug('Not queueing now playing because scrobbler is not ready');
            return;
        }
        if(!this.isMonitoring()) {
            this.logger.debug('Not queueing now playing because scrobbler is not currently monitoring');
            return;
        }
        const sourceId = `${source.name}-${source.type}`;
        if(data.play !== undefined) {
            const {play, steps} = await this.transformPlay(data.play, TRANSFORM_HOOK.preCompare);
            const action = getActionFromLifecycleSteps(steps);
            if(action !== undefined && action !== actionTermSchema.enum.approve) {
                this.npLogger.debug(`Not queueing now playing ${buildTrackString(play, {include: ['artist', 'track', 'platform']})} from ${sourceId} because preCompare resulted in action '${action}'`);
                return;
            }
            data.play = play;
        }
        if(isDebugMode()) {
            let playHint = '';
            if(data.play !== undefined) {
                playHint = ` with Play ${buildTrackString(data.play, {include: ['artist', 'track', 'platform']})}`
            }
            this.npLogger.debug(`Queueing Player ${platformTruncate(data.platformId)} ${data.status.calculated.toLocaleUpperCase()}${playHint} from ${sourceId}`);
        }
        const platformPlays = this.nowPlayingQueue.get(sourceId) ?? new Map();
        platformPlays.set(data.platformId, {player: data, source});
        this.nowPlayingQueue.set(sourceId, platformPlays);
    }

    processingPlayingNow = async (): Promise<void> => {
        if(!this.supportsNowPlaying || !this.isReady() || this.rateLimitPause !== undefined) {
            return;
        }
        if(this.nowPlayingInit === false) {
            this.initializeNowPlaying();
        }
        if(this.nowPlayingEnabled) {
            const sourcePlayerData = this.nowPlayingFilter(this.nowPlayingQueue);
            if(sourcePlayerData === undefined) {
                return;
            }
            // eslint-disable-next-line prefer-const
            let [shouldUpdate, npUpdateTopReason] = this.shouldUpdatePlayingNow(sourcePlayerData.player);
            let clientReason: string | undefined;
            if(!shouldUpdate) {
                this.npLogger.trace(`Not updating, ${npUpdateTopReason}`);
            }

            if(shouldUpdate) {
                const [clientUpdate, clientUpdateReason, level] = await this.shouldUpdatePlayingNowPlatformSpecific(sourcePlayerData.player);
                clientReason = clientUpdateReason;
                shouldUpdate = clientUpdate;
                if(!clientUpdate) {
                    this.npLogger[level ?? 'trace'](`Not updating, ${npUpdateTopReason} --BUT-- ${clientUpdateReason}`);
                }
            }

            const cleanNowPlayingQueue = new Map();

            // finally, do the update
            if(shouldUpdate) {
                this.npLogger.verbose(`Updating because ${npUpdateTopReason}${clientReason !== undefined ? ` --AND-- ${clientReason}` : ''}`);
                const isClearing = this.nowPlayingIsRealtime && shouldClearNPStatus(sourcePlayerData.player);
                try {
                    await this.doPlayingNow(sourcePlayerData.player);
                    this.npLogger.trace(`Now Playing updated.`);
                    this.setStatus('Now Playing updated');
                    if(!isClearing) {
                        this.nowPlayingExpirationDate = dayjs().add(nowPlayingExpirationDuration(sourcePlayerData.player));
                        this.emitEvent('playerUpdate', {...sourcePlayerData.player, expiration: this.nowPlayingExpirationDate});
                    } else {
                        this.nowPlayingExpirationDate = undefined;
                        this.emitEvent('playerDelete', {platformId: sourcePlayerData.player.platformId});
                    }
                    this.emitEvent('nowPlayingUpdated', sourcePlayerData);
                } catch (e) {
                    this.npLogger.warn(new Error('Error occurred while trying to update upstream Client, will ignore', {cause: e}));
                }
                this.nowPlayingLastPlay = sourcePlayerData.player;
                this.nowPlayingLastSource = sourcePlayerData.source;
                this.nowPlayingLastUpdated = dayjs();
            } else {
                if(sourcePlayerData.player.play?.meta?.sourceSOT === SOURCE_SOT.INGRESS && bufferNPUpdateReasonFragments.every((x) => npUpdateTopReason.includes(x))) {
                    // update is for an ingress Source and is valid
                    // but time since last update was less than client threshold interval
                    // 
                    // Ingress Sources may not send any additional updates to MS until a scrobble event
                    // so, otherwise, NP would never be updated until that happens
                    //
                    // to prevent that we want client NP to update with this *valid* update after min threshold is met
                    // so we will re-queue the update so that it gets used in a subsequent NP processing run
                    this.npLogger.debug('Re-queuing valid NP update from ingress Source that did not meet min threshold');
                    const sourceId = `${sourcePlayerData.source.name}-${sourcePlayerData.source.type}`;
                    cleanNowPlayingQueue.set(sourceId, this.nowPlayingQueue.get(sourceId));
                }
            }
            this.nowPlayingQueue = cleanNowPlayingQueue;
        }
    }

    nowPlayingHasDiscrepancy = (data: SourcePlayerObj): [boolean, string] => {
        if(this.nowPlayingLastPlay === undefined || this.nowPlayingLastUpdated === undefined) {
            return [true, 'Now Playing has not yet been set'];
        }

        const lastPlay = this.nowPlayingLastPlay.play;
        const currPlay = data.play;
        const playExistingDiscrepancy = (lastPlay !== undefined && currPlay === undefined) || (lastPlay === undefined && currPlay !== undefined);
        if(playExistingDiscrepancy) {
            return [true, `previous update ${lastPlay !== undefined ? 'exists' : 'does not exist'} and current update ${currPlay !== undefined ? 'exists' : 'does not exist'}`];
        }

        if(lastPlay === undefined || currPlay === undefined) {
            return [false, 'both previous and current update do not exist, nothing to update'];
        }

        if(this.nowPlayingLastPlay.status.calculated !== data.status.calculated) {
            return [true, 'player state has changed'];
        }
        
        if(!playObjDataMatch(currPlay, lastPlay)) {
            return [true, 'previous update play data does not match current'];
        }

        return [false, 'previous update data matches current'];
    }

    protected nowPlayingThresholdsMet = (data: SourcePlayerObj) => {
        const lastUpdateDiff = Math.abs(dayjs().diff(this.nowPlayingLastUpdated, 's'));
        const minMet = this.nowPlayingMinThreshold(data.play) < lastUpdateDiff;
        const minReason = `time since last update (${lastUpdateDiff}s) is ${minMet ? 'greater' : 'less'} than min threshold ${this.nowPlayingMinThreshold(data.play)}s`;

        const maxMet = this.nowPlayingMaxThreshold(data.play) < lastUpdateDiff;
        const maxReason = `time since last update (${lastUpdateDiff}s) is ${maxMet ? 'greater' : 'less'} than max threshold ${this.nowPlayingMaxThreshold(data.play)}s`;

        return {
            minMet,
            minReason,
            maxMet,
            maxReason
        }
    }

    shouldUpdatePlayingNow = (sourcePlayerData: SourcePlayerObj): [boolean, string] => {
            let shouldUpdate: boolean;
            const thresholds = this.nowPlayingThresholdsMet(sourcePlayerData);
            // first we check if there is an obvious discrepancy between last updated and current update data
            // such as one missing, status change, no stored previous, etc...
            const [npUpdateTop, npUpdateTopReason] = this.nowPlayingHasDiscrepancy(sourcePlayerData);
            shouldUpdate = npUpdateTop;
            if(!npUpdateTop) {

                if(npUpdateTopReason === 'previous update data matches current') {
                    if(thresholds.maxMet) {
                        return [true, `previous matches current update --AND-- ${thresholds.maxReason}`];
                    }
                    return [false, `previous matches current update --BUT-- ${thresholds.maxReason}`];
                }

                return [false, npUpdateTopReason];
            } 

            let validStatusReason: string | undefined;
            if(shouldUpdate) {
                // next we check if new player state is even valid to use for an update
                const [statusValid, reason] = this.nowPlayingIsRealtime ? playerInValidNPUpdateState(sourcePlayerData) : playerInNPPlayingOnlyState(sourcePlayerData);
                validStatusReason = reason;
                shouldUpdate = statusValid;
                if(!statusValid) {
                    return [false, `${npUpdateTopReason} --BUT-- ${validStatusReason}`];
                } 
            }

            if(shouldUpdate && this.nowPlayingLastPlay !== undefined) {
                // at this point its possible we could update but we should respect minimum update intervals
                // and triggering this early means less, deeper checks
                const thresholds = this.nowPlayingThresholdsMet(sourcePlayerData);
                if (!thresholds.minMet) {
                    return [false, `${npUpdateTopReason} and ${validStatusReason} --BUT-- ${thresholds.minReason}`];
                }
                if (
                    // status hasn't changed
                    this.nowPlayingLastPlay.status?.calculated === sourcePlayerData.status?.calculated
                    // and both plays are defined and have not changed
                    && (this.nowPlayingLastPlay.play !== undefined && sourcePlayerData.play !== undefined)
                    && playObjDataMatch(sourcePlayerData.play, this.nowPlayingLastPlay.play)) {
                    
                    // only update if we are passed max threshold
                    shouldUpdate = thresholds.maxMet;
                    if(!thresholds.maxMet) {
                        return [false, `${npUpdateTopReason} and ${validStatusReason} --BUT-- ${thresholds.maxReason}`];
                    }
                }
            }

            if(shouldUpdate) {
                // check for valid play data if the update should be for a playing track
                if(playerInNPPlayingOnlyState(sourcePlayerData)) {
                    if(sourcePlayerData.play?.data?.track === undefined) {
                        return [false, `${npUpdateTopReason} and ${validStatusReason} --BUT-- play is missing track information`];
                    }
                    if((sourcePlayerData.play?.data?.artists ?? []).length === 0) {
                        return [false, `${npUpdateTopReason} and ${validStatusReason} --BUT-- play is missing artist information`];
                    }
                }
            }

            if(shouldUpdate && this.nowPlayingIsRealtime) {
                // prevent multiple clearing updates
                if(this.nowPlayingLastPlay !== undefined && shouldClearNPStatus(sourcePlayerData) && shouldClearNPStatus(this.nowPlayingLastPlay)) {
                    return [false, `${npUpdateTopReason} and ${validStatusReason} --BUT-- last update already cleared now playing`];
                }
            }

            return [true, `${npUpdateTopReason} and ${validStatusReason}`];
    }

    /** Implement this for specific requirements for updating playing now based on the scrobbler platform */
    protected async shouldUpdatePlayingNowPlatformSpecific(data: SourcePlayerObj): Promise<[boolean, string?, LogLevel?]> {
        return [true];
    }

    protected doPlayingNow = (data: SourcePlayerObj): Promise<any> => Promise.resolve(undefined)

    protected statusExpiresSoon = () => {
        if(this.nowPlayingExpirationDate === undefined) {
            return false;
        }
        // may want to make this configurable in the future?
        return Math.abs(dayjs().diff(this.nowPlayingExpirationDate, 's')) < 15;
    }
    protected statusAlreadyExpired = () => {
        if(this.nowPlayingExpirationDate === undefined) {
            return false;
        }
        return dayjs().isAfter(this.nowPlayingExpirationDate);
    }

    public getQueued = (queueName: string, offset?: number) => {
        return this.playRepo.getQueued(queueName, {offset});
    }

    public async deletePlay(play: PlayWith<'children'>, children?: boolean): Promise<void> {
        if(children) {
            await this.playRepo.deleteByIds([play.id, ...(play.children ??  []).map(x => x.id)]);
            this.emitEvent('playDelete', {uid: play.uid});
            for(const p of play.children) {
                this.emitEvent('playDelete', {uid: p.uid, componentId: p.componentId});
            }
        } else {
            await this.playRepo.deleteById(play.id);
            this.emitEvent('playDelete', {uid: play.uid, componentId: play.componentId});
        }
    }

    public emitEvent = (eventName: string, payload?: object) => {
        this.emitter.emit(eventName, {
            data: payload,
            type: this.type,
            name: this.name,
            componentId: this.dbComponent?.id,
            from: 'client'
        });
    }
}

export const nowPlayingUpdateByPlayDuration: NowPlayingUpdateThreshold = (play?: PlayObject) => (play?.data?.duration ?? 30) + 1

export const shouldClearNPStatus = (data: SourcePlayerObj) => [
    CALCULATED_PLAYER_STATUSES.stopped,
    CALCULATED_PLAYER_STATUSES.paused,
    CALCULATED_PLAYER_STATUSES.stale,
    CALCULATED_PLAYER_STATUSES.orphaned,
].includes(data.status.calculated as ReportedPlayerStatus)

export const playerInNPPlayingOnlyState = (data: SourcePlayerObj): [boolean, string] => {
    // for lower-interval update clients (like listenbrainz, lastfm) IE not real-time
    // we don't want to create updates for paused/stopped because the NP data for these services
    // is only supposed to be updated intermittently
    //
    // so only allow an update if the player is actually playing
    if(!data.nowPlayingMode) {
        if(data.status.calculated === CALCULATED_PLAYER_STATUSES.playing) {
            return [true, `calculated player status is ${data.status.calculated}`];
        }
        return [false, `calculated player status is ${data.status.calculated} but must be playing`];
    }
    return npPlayerInValidNPUpdateState(data);
}

export const playerInValidNPUpdateState = (data: SourcePlayerObj): [boolean, string] => {
    // if the source player is not a "Now Playing" type (lz, endpoint Source, etc...)
    // then we only want to allow an update if the player state is a known "good" type IE don't allow on unknown
    if(!data.nowPlayingMode) {
        if([
            CALCULATED_PLAYER_STATUSES.stopped,
            CALCULATED_PLAYER_STATUSES.paused,
            CALCULATED_PLAYER_STATUSES.playing,
            CALCULATED_PLAYER_STATUSES.stale,
            CALCULATED_PLAYER_STATUSES.orphaned,
        ].includes(data.status.calculated as ReportedPlayerStatus)) {
            return [true, `player in valid update state: '${data.status.calculated }'`];
        }
        return [false,`player is not in state: stopped | paused | playing | stale | orphaned => Found '${data.status.calculated }'`];
    }

    return npPlayerInValidNPUpdateState(data);
}

export const npPlayerInValidNPUpdateState = (data: SourcePlayerObj): [boolean, string] => {
    assert(data.nowPlayingMode === true, 'data is not in nowPlayingMode');

    // if the source player *is* a "Now Playing" type
    // then we allow update on anything that isn't explicitly stopped
    // since these sources have limited reporting capability for calculating a valid state
    if(CALCULATED_PLAYER_STATUSES.stopped !== data.status.calculated as ReportedPlayerStatus) {
        return [true, `NP player in valid update state: '${data.status.calculated }'`];
    }
    return [false, `NP player is is invalid update state: stopped`];
}

export const nowPlayingExpirationDuration = (data: Pick<SourcePlayerObj, 'play' | 'position'>): Duration => {
    let expiry: Dayjs = dayjs().add(10, 'minute');

    const {
        position, play
    } = data;

    // if we have position and duration then expiration is set as calculated end of listening session
    if (position !== undefined && play?.data.duration !== undefined) {
        expiry = dayjs().add(play.data.duration - position, 'second');
    } else if (play?.data.duration !== undefined) {
        // else if we have duration but not position then use track duration
        expiry = dayjs().add(play.data.duration, 'second');
    }

    // otherwise use 10 minutes
    return dayjs.duration(expiry.diff(dayjs(), 'ms'));
};
