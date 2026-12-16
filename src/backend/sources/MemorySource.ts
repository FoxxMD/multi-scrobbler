import { asJsonPlayer } from "../../core/PlayMarshalUtils.ts";
import dayjs, { type Dayjs } from "dayjs";
import type { EventEmitter } from "events";
import { AsyncTask, SimpleIntervalJob, ToadScheduler } from "toad-scheduler";
import { PARSED_FROM, SOURCE_SOT, type SOURCE_SOT_TYPES } from "../../core/Atomic.ts";
import type { PlayObject, SourcePlayerJson } from "../../core/PlaySchema.ts";
import type { SourceProfile } from "../../core/PlayerTrackerSchema.ts";
import { buildTrackString } from "../../core/MusicMetadata.ts";
import {
    asPlayerStateDataMaybePlay,
    type InternalConfig, type PlayerStateDataMaybePlay} from "../common/infrastructure/Atomic.ts";
import type {PlayPlatformId} from '../../core/Atomic.ts';
import type {SourceConfig} from '../common/infrastructure/config/source/sources.ts';
import type {SourceType} from "../../core/Atomic.ts";
import type {PollingOptions} from "../common/infrastructure/config/common.ts";
import {
    getPlatformIdFromData,
    isDebugMode,
    thresholdResultSummary,
} from "../utils.ts";
import { genGroupIdStr } from '../../core/PlayUtils.ts';
import { formatNumber } from '../../core/DataUtils.ts';
import { timePassesScrobbleThreshold } from "../utils/TimeUtils.ts";
import { timeToHumanTimestamp } from "../../core/TimeUtils.ts";
import { PromisePool } from "@supercharge/promise-pool";
import AbstractSource from "./AbstractSource.ts";
import { PlayerTracker } from "./PlayerTracker/PlayerTracker.ts";
import { createSourceProfile } from "./PlayerTracker/profiles.ts";
import type { ListenEnded } from "./PlayerTracker/tracker.ts";
import { hashObject } from "../utils/StringUtils.ts";
import type {ComponentSourceApiJson} from "../../core/Api.ts";

export default class MemorySource extends AbstractSource {

    playerSourceOfTruth: SOURCE_SOT_TYPES = SOURCE_SOT.PLAYER;

    /*
    * MemorySource uses its own state to maintain a list of recently played tracks and determine if a track is valid.
    * This is necessary for any source that
    *  * doesn't have its own source of truth for "recently played" or
    *  * that does not return "started at" and "duration" timestamps for recent plays or
    *  * where these timestamps don't have enough granularity (IE second accuracy)
    * such as subsonic and jellyfin
    *
    * Each player is followed by a listen tracker (./PlayerTracker) */

    players: Map<string, PlayerTracker> = new Map();
    /** hash of each player's last emitted API state, so unchanged state is not re-emitted */
    playerState: Map<string, string> = new Map();

    deceasedPlayers: Map<string, Dayjs> = new Map();

    scheduler: ToadScheduler = new ToadScheduler();

    /**
     * How this Source reports its players. Subclasses override parts of it (IE `{position: 'precise'}`).
     * Liveness (`staleAfter`/`orphanedAfter`) comes from the Source's polling config, see createSourceProfile.
     * */
    protected playerProfile: Partial<SourceProfile> = {};

    constructor(type: SourceType, name: string, config: SourceConfig, internal: InternalConfig, emitter: EventEmitter) {
        super(type, name, config, internal, emitter);
    }

    public override initTasks(opts: {deadDelay?: number, runImmediately?: boolean} = {}) {
        super.initTasks(opts);
        // lets time pass for players that are not being updated: liveness (stale/orphaned) and inferred progress.
        // Polled sources also do this on every poll, but polling can back off or stop
        // added here, not in the constructor, so it is re-added when the source is restarted (stop() removes all jobs)
        // and so constructing a source (config parsing, tests) does not start a timer
        if (!this.scheduler.existsById('playerCleanup')) {
            this.scheduler.addSimpleIntervalJob(new SimpleIntervalJob({ seconds: 10 }, new AsyncTask('Player Cleanup', async (): Promise<void> => {
                const discovered: PlayObject[] = [];
                await PromisePool
                    .withConcurrency(1)
                    .for(Array.from(this.players.keys()))
                    .process(async (key) => {
                        discovered.push(...await this.tickPlayer(key));
                    });
                if (discovered.length > 0) {
                    await this.queuePlay(discovered.map(x => ({...x, meta: {...x.meta, parsedFrom: PARSED_FROM.player}})));
                }
            }), {id: 'playerCleanup'}));
        }
    }

    [Symbol.dispose]() {
        super[Symbol.dispose]();
        for(const p of this.players.keys()) {
            this.deletePlayer(p);
        }
    }

    async [Symbol.asyncDispose]() {
        await super[Symbol.asyncDispose]();
        this[Symbol.dispose]();
    }

    /** Let time pass for a player that got no update. Returns Plays discovered from listens that ended, and deletes the player if it is dead */
    protected tickPlayer = async (key: string, now: Dayjs = dayjs()): Promise<PlayObject[]> => {
        const player = this.players.get(key);
        if(player === undefined) {
            return [];
        }
        const discovered = await this.discoverEndedListens(player, player.tick(now));
        this.emitPlayerUpdate(key, player, now);
        if(player.isDead(now)) {
            this.deletePlayer(key, `Removed after being orphaned for ${timeToHumanTimestamp(dayjs.duration(player.profile.orphanedAfter, 'seconds'))}`);
        }
        return discovered;
    }

    /** Emit the player's API state when it changed since last emitted */
    protected emitPlayerUpdate = (key: string, player: PlayerTracker, now: Dayjs = dayjs()) => {
        const state = player.getApiState(now);
        // createdAt changes every call, leave it out of the comparison
        const stateHash = hashObject({...state, createdAt: undefined});
        if(stateHash === this.playerState.get(key)) {
            return;
        }
        this.playerState.set(key, stateHash);
        this.emitEvent('playerUpdate', {
            ...state,
            options: {
                wasMonitored: this.isMonitoring(),
                scrobbleTo: this.clients
            }
        });
        if(this.config.options?.logPlayerState === true || isDebugMode()) {
            player.logSummary();
        }
    }

    /** Source-specific veto for a tracked listen, IE a user blocklist. Applies to listens ended by events and by cleanup ticks */
    protected allowsListenScrobble(_play: PlayObject): boolean {
        return true;
    }

    /** Plays for the listens a player handed over that pass the scrobble threshold */
    protected discoverEndedListens = async (player: PlayerTracker, ended: ListenEnded[]): Promise<PlayObject[]> => {
        if(!player.profile.scrobbles) {
            return [];
        }
        const discovered: PlayObject[] = [];
        for(const {listen, provisional} of ended) {
            const play = player.toPlayObject(listen, true);
            if(!this.allowsListenScrobble(play)) {
                continue;
            }
            const [discoverable, reason] = await this.isListenedPlayDiscoverable(play);
            if(this.playerSourceOfTruth === SOURCE_SOT.PLAYER) {
                player.logger.verbose(`${provisional ? '(Player is stale) ' : ''}${reason}`);
            }
            if(discoverable) {
                // debug data: the tracker steps that produced this listen. Becomes a 'playerReplay' PlayEvent when the play is persisted
                const playerReplay = player.replayFor(listen);
                discovered.push(playerReplay === undefined ? play : {...play, meta: {...play.meta, playerReplay}});
            }
        }
        return discovered;
    }

    /** Players as JSON, for the API */
    playersToJson = (): Record<string, SourcePlayerJson> => {
        const record: Record<string, SourcePlayerJson> = {};
        for(const [k,v] of this.players.entries()) {
            record[k] = asJsonPlayer(v.getApiState());
        }
        return record;
    }

    public getApiData(): ComponentSourceApiJson {
        return {
            ...super.getApiData(),
            sot: this.playerSourceOfTruth,
            players: this.playersToJson()
        }
    }

    protected getPlayerProfile = (): SourceProfile => createSourceProfile(this.playerProfile, this.config.data as Partial<PollingOptions>, this.playerSourceOfTruth, this.logger);

    setNewPlayer = (idStr: string, id: PlayPlatformId): PlayerTracker => {
        const player = new PlayerTracker(this.logger, id, this.getPlayerProfile(), {scrobbleThresholds: this.config.options?.scrobbleThresholds ?? {}});
        this.players.set(idStr, player);
        this.playerState.set(idStr, '');
        return player;
    }

    hasPlayer = (data: string | PlayerStateDataMaybePlay): boolean => {
        let id: string;
        if(typeof data === 'string') {
            id = data;
        } else {
            id = genGroupIdStr(getPlatformIdFromData(data));
        }
        return this.players.has(id);
    }

    isZombiePlayer = (id: string, lastUpdated: Dayjs): boolean => {
        return this.deceasedPlayers.get(id)?.isSame(lastUpdated) === true;
    }

    genPlayerId = (data: PlayObject | PlayerStateDataMaybePlay): string => {
        return genGroupIdStr(getPlatformIdFromData(data));
    }

    deletePlayer = (id: string, reason?: string) => {
        const player = this.players.get(id);
        if(player === undefined) {
            return;
        }
        if(reason !== undefined) {
            player.logger.debug(reason);
        }
        if(player.lastStateUpdatedAt !== undefined) {
            this.deceasedPlayers.set(id, player.lastStateUpdatedAt);
        }
        this.players.delete(id);
        this.playerState.delete(id);
        this.emitEvent('playerDelete', {platformId: id});
    }

    pickPlatformSession = (sessions: (PlayObject | PlayerStateDataMaybePlay)[], player: PlayerTracker): PlayObject | PlayerStateDataMaybePlay =>  {
        if(sessions.length > 1) {
            player.logger.debug(`More than one data/state found in incoming data, will only use first found.`);
        }
        return sessions[0];
    }

    processRecentPlays = async (datas: (PlayObject | PlayerStateDataMaybePlay)[], reportedTS?: Dayjs) => {

        const newStatefulPlays: PlayObject[] = [];
        const now = reportedTS ?? dayjs();

        // create any new players from incoming data
        for (const data of datas) {
            const id = getPlatformIdFromData(data);
            const idStr = this.genPlayerId(data);
            if (!this.players.has(idStr)) {
                if(asPlayerStateDataMaybePlay(data) && data.stateUpdatedAt !== undefined) {
                    if(this.isZombiePlayer(idStr, data.stateUpdatedAt)) {
                        this.logger.trace(`Not creating player for ${idStr} because last state update timestamp has not changed since it was deleted.`);
                        continue;
                    } else {
                        // cleaning up in case it already existed but has new timestamp
                        this.deceasedPlayers.delete(idStr);
                    }
                }
                const newPlayer = this.setNewPlayer(idStr, id);

                if(!this.multiPlatform && this.players.size > 1) {
                    // new platform should have old platform data transferred
                    const [id,firstPlayer] = Array.from(this.players.entries())[0];
                    newPlayer.transferFrom(firstPlayer);
                    this.deletePlayer(id, 'Removed due to player transfer');
                }
            }
        }

        for (const [key, player] of Array.from(this.players.entries())) {

            // get all incoming datas relevant for each player (this should only be one)
            const relevantDatas = datas.filter(x => player.platformEquals(getPlatformIdFromData(x)));

            let incomingData: PlayObject | PlayerStateDataMaybePlay | undefined;
            if (relevantDatas.length > 0) {
                this.lastActivityAt = dayjs();
                incomingData = this.pickPlatformSession(relevantDatas, player);
                // a Source that returns the same state with the same timestamp has nothing new to say. Zombie players do this forever
                if(asPlayerStateDataMaybePlay(incomingData) && incomingData.stateUpdatedAt !== undefined && player.lastStateUpdatedAt?.isSame(incomingData.stateUpdatedAt) === true) {
                    player.logger.trace('Skipping update because it has the same timestamp as the previous update');
                    incomingData = undefined;
                }
            }

            if (incomingData === undefined) {
                newStatefulPlays.push(...await this.tickPlayer(key, now));
                continue;
            }

            const playerState: PlayerStateDataMaybePlay = asPlayerStateDataMaybePlay(incomingData)
                ? incomingData
                : {play: incomingData, platformId: getPlatformIdFromData(incomingData)};
            newStatefulPlays.push(...await this.discoverEndedListens(player, player.observe(playerState, reportedTS)));
            this.emitPlayerUpdate(key, player, now);
        }

        if(this.playerSourceOfTruth === SOURCE_SOT.PLAYER) {
            if(this.players.size > 0) {
                this.setStatus(`Monitoring ${this.players.size} active Players`);
            } else {
                this.setStatus(`Monitoring for new Players`);
            }
        }

        return newStatefulPlays.map((x) => ({...x, meta: {...x.meta, parsedFrom: PARSED_FROM.player}}));
    }

    /** When history was last fetched. A play that is new now was not in history then, so it started after it */
    private historyFetchedAt?: Dayjs;

    /**
     * For history Sources with inferred progress: a play that newly appears in history has just started playing.
     *
     * Gives each new play (oldest first) to the player as a "now playing" event, so the player decides which of them
     * are scrobbled (by the scrobble thresholds) instead of every play in history, and when they started.
     * Call this for every history fetch. Only when `startListens` is true (polling) do new plays start listens,
     * other fetches (IE hydrating history on startup) only record when history was fetched.
     * */
    protected observeHistoryPlays = async (newPlays: PlayObject[], startListens: boolean = this.polling): Promise<PlayObject[]> => {
        const since = this.historyFetchedAt;
        this.historyFetchedAt = dayjs();
        if(!startListens) {
            return newPlays;
        }
        if(newPlays.length === 0) {
            // lets time pass for the player
            return await this.processRecentPlays([]);
        }
        const discovered: PlayObject[] = [];
        for(const play of newPlays) {
            // estimated starts of plays that appeared together can be before the previous fetch, which is impossible
            let at = play.data.playDate ?? dayjs();
            if(since !== undefined && at.isBefore(since)) {
                at = since;
            }
            discovered.push(...await this.processRecentPlays([play], at));
        }
        return discovered;
    }

    /**
     * Does a Play from a finished listen pass the Source's scrobble thresholds?
     *
     * Duplicates are not checked here: the tracker hands over each listen once, and the discovery queue checks discovered Plays against existing ones.
     * */
    protected isListenedPlayDiscoverable = async (candidate: PlayObject): Promise<[boolean, string]> => {
        const {
            scrobbleThresholds = {}
        } = this.config.options ?? {};

        const stPrefix = `${buildTrackString(candidate, {include: ['trackId', 'artist', 'track']})}`;
        const thresholdResults = timePassesScrobbleThreshold(scrobbleThresholds, candidate.data.listenedFor ?? 0, candidate.data.duration);
        if (thresholdResults.passes) {
            return [true, `${stPrefix} added after ${thresholdResultSummary(thresholdResults)}`];
        }
        return [false,`${stPrefix} not added because ${thresholdResultSummary(thresholdResults)}.`];
    }

    recentlyPlayedTrackIsValid = (playObj: any) => playObj.data.playDate.isBefore(dayjs().subtract(30, 's'))

    protected getInterval(log?: boolean): number {
        /**
         * If any player is playing and MS knows where it is in the track
         * then we can modify polling interval so that we check source data just before track is supposed to end
         * which will give us more accurate data on when player moves to the next play = better duration reporting to scrobble clients
         * */
        let interval = super.getInterval();
        let logDecrease: undefined | string;
        for(const player of this.players.values()) {
            const remaining = player.remainingSeconds();
            // an inferred end is made up, not worth polling more often for
            if(player.profile.position !== 'inferred' && remaining !== undefined && remaining < interval + 2) {
                // interval should be at least 1 second so we don't spam sources when polling
                interval = Math.max(1, remaining - 2);
                logDecrease = `Temporarily decreasing polling interval to ${formatNumber(interval)}s due to Player ${player.platformIdStr} reporting track duration remaining (${formatNumber(remaining)}s) less than normal interval (${formatNumber(super.getInterval())}s)`;
            }
        }
        if(logDecrease !== undefined && log) {
            this.logger.debug(logDecrease);
        }
        return interval;
    }
}
