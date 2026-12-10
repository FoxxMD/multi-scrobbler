/**
 * One tracked player of a MemorySource: the pure tracker (tracker.ts) plus the things MemorySource needs around it
 * (identity, logging, API state, Plays for discovery, and the replay buffer).
 * */
import { childLogger, type Logger } from "@foxxmd/logging";
import dayjs, { type Dayjs } from "dayjs";
import type { PlayPlatformId } from "../../../core/Atomic.ts";
import { formatNumber } from "../../../core/DataUtils.ts";
import { buildTrackString } from "../../../core/MusicMetadata.ts";
import type { PlayObject, SourcePlayerObj } from "../../../core/PlaySchema.ts";
import {
    playerReplaySchema,
    type Listen,
    type Observation,
    type PlayerReplay,
    type PlayerReplayJson,
    type SourceProfile,
    type TrackerState,
} from "../../../core/PlayerTrackerSchema.ts";
import { genGroupIdStr } from "../../../core/PlayUtils.ts";
import { todayAwareFormat } from "../../../core/TimeUtils.ts";
import type { PlayerStateDataMaybePlay } from "../../common/infrastructure/Atomic.ts";
import { progressBar } from "../../utils.ts";
import { toObservation } from "./profiles.ts";
import {
    initialTrackerState,
    isDeadAt,
    isPositionProjected,
    isProgressingActivity,
    listenedSeconds,
    positionAt,
    secondsBetween,
    step,
    trackDurationOf,
    type ListenEnded,
    type TrackerInput,
    type TrackerPolicy,
} from "./tracker.ts";

/** One tracker step kept in memory for building replays */
interface ReplayStep {
    input: TrackerInput
    notes: string[]
    stateBefore: TrackerState
    stateAfter: TrackerState
    /** API state after the step */
    player: SourcePlayerObj
}

/** Most steps kept per player. A player left paused and polled for hours would otherwise grow without limit */
const MAX_REPLAY_STEPS = 300;

/** Steps from before a listen began that its replay keeps, to show what the player was doing when the listen started */
const REPLAY_CONTEXT_STEPS = 3;

/** seq of the most recently opened listen (0 = none yet) */
const latestListenSeq = (state: TrackerState) => state.nextSeq - 1;

export class PlayerTracker {
    readonly platformId: PlayPlatformId;
    readonly logger: Logger;
    readonly profile: SourceProfile;
    readonly policy: TrackerPolicy;
    state: TrackerState;
    /**
     * The Source's own "state updated at" timestamp from the last update (not used for timing).
     * MemorySource uses it to skip updates that repeat the previous one and to recognize deleted players reported again (zombies).
     * */
    lastStateUpdatedAt?: Dayjs;
    protected replaySteps: ReplayStep[] = [];
    /** Steps were dropped because of MAX_REPLAY_STEPS */
    protected replayCapped = false;

    constructor(logger: Logger, platformId: PlayPlatformId, profile: SourceProfile, policy: TrackerPolicy) {
        this.platformId = platformId;
        this.logger = childLogger(logger, `Player ${genGroupIdStr(platformId)}`);
        this.profile = profile;
        this.policy = policy;
        this.state = initialTrackerState(`${genGroupIdStr(platformId)}-${Date.now()}`);
    }

    get platformIdStr() {
        return genGroupIdStr(this.platformId);
    }

    platformEquals(candidateId: PlayPlatformId) {
        return this.platformId[0] === candidateId[0] && this.platformId[1] === candidateId[1];
    }

    /** Feed an update from the Source. `reportedTS` overrides when it was received (tests, replays) */
    observe(data: PlayerStateDataMaybePlay, reportedTS?: Dayjs): ListenEnded[] {
        this.lastStateUpdatedAt = data.stateUpdatedAt !== undefined && data.stateUpdatedAt.isValid() ? data.stateUpdatedAt : dayjs();
        const observation: Observation = toObservation(data, this.profile, reportedTS ?? dayjs());
        return this.apply({kind: 'observation', observation});
    }

    /** Let time pass without an update (liveness, inferred progress) */
    tick(at: Dayjs = dayjs()): ListenEnded[] {
        return this.apply({kind: 'tick', at});
    }

    protected apply(input: TrackerInput): ListenEnded[] {
        const stateBefore = this.state;
        const {state, ended, notes} = step(stateBefore, input, {profile: this.profile, policy: this.policy});
        this.state = state;
        for (const note of notes) {
            this.logger.debug(note);
        }
        // ticks that change nothing would only fill the buffer
        if (input.kind === 'observation' || notes.length > 0) {
            const at = input.kind === 'tick' ? input.at : input.observation.at;
            this.recordStep({input, notes, stateBefore, stateAfter: state, player: this.getApiState(at)});
        }
        return ended;
    }

    protected recordStep(replayStep: ReplayStep) {
        this.replaySteps.push(replayStep);
        // keep enough for the previous listen, the current one, and the one before (its end decided how the previous began)
        const oldestKept = latestListenSeq(replayStep.stateAfter) - 2;
        while (this.replaySteps.length > 0 && latestListenSeq(this.replaySteps[0].stateAfter) < oldestKept) {
            this.replaySteps.shift();
        }
        if (this.replaySteps.length > MAX_REPLAY_STEPS) {
            this.replaySteps.splice(0, this.replaySteps.length - MAX_REPLAY_STEPS);
            this.replayCapped = true;
        }
    }

    isDead(now: Dayjs = dayjs()) {
        return isDeadAt(this.state, this.profile, now);
    }

    /** The Source last reported the player as playing (or did not say) */
    isProgressing() {
        return this.state.reportedStatus !== 'paused' && this.state.reportedStatus !== 'stopped';
    }

    /** Seconds until the current track ends, if MS thinks it is playing and knows where it is */
    remainingSeconds(now: Dayjs = dayjs()): number | undefined {
        const listen = this.state.listen;
        const position = positionAt(this.state, this.profile, now);
        const trackDuration = listen === undefined ? undefined : trackDurationOf(listen.play);
        if (this.state.activity !== 'playing' || position === undefined || trackDuration === undefined) {
            return undefined;
        }
        return trackDuration - position;
    }

    /** The Play a listen becomes. `completed` adds `playDateCompleted` (for listens that ended) */
    toPlayObject(listen: Listen, completed: boolean, now: Dayjs = dayjs()): PlayObject {
        const {data, meta, ...rest} = listen.play;
        const isOpen = this.state.listen?.seq === listen.seq;
        const position = isOpen ? positionAt(this.state, this.profile, now) : undefined;
        return {
            ...rest,
            data: {
                ...data,
                playDate: listen.startedAt,
                listenedFor: listenedSeconds(listen),
                listenRanges: listen.segments.map(x => ({
                    start: {timestamp: x.start.at, position: x.start.position},
                    end: {timestamp: x.end.at, position: x.end.position}
                })),
                // a listen discovered while still open (player went stale) completed when its playback was last seen, not when staleness was noticed
                playDateCompleted: completed ? (listen.endedAt ?? listen.segments.at(-1)?.end.at ?? now) : undefined,
                repeat: listen.repeat,
            },
            meta: {
                ...meta,
                trackProgressPosition: position ?? meta.trackProgressPosition,
                listen: {tracker: this.state.tracker, seq: listen.seq, startReason: listen.startReason, basis: listen.basis},
            },
        };
    }

    getApiState(now: Dayjs = dayjs()): SourcePlayerObj {
        const {listen, lastObservedAt} = this.state;
        return {
            platformId: this.platformIdStr,
            play: listen === undefined ? undefined : this.toPlayObject(listen, false, now),
            playFirstSeenAt: listen?.startedAt.toISOString(),
            playLastUpdatedAt: lastObservedAt?.toISOString(),
            // when the position is as of. Consumers (Discord) add the time since this to the position, so a projected position is as of now
            playerLastUpdatedAt: (isPositionProjected(this.state, this.profile) ? now : lastObservedAt ?? now).toISOString(),
            createdAt: now.unix(),
            position: positionAt(this.state, this.profile, now),
            listenedDuration: listen === undefined ? 0 : listenedSeconds(listen),
            nowPlayingMode: this.profile.scrobbles ? undefined : true,
            status: {
                reported: this.state.reportedStatus,
                // consumers (Now Playing clients, UI) read stale/orphaned from calculated, as with the old player state
                calculated: this.state.link === 'fresh' ? this.state.activity : this.state.link,
                stale: this.state.link !== 'fresh',
                orphaned: this.state.link === 'orphaned',
            }
        };
    }

    /** Take over another player's state (single-platform Sources moving to a new device). Listens continue under the same tracker ID */
    transferFrom(other: PlayerTracker) {
        this.logger.debug(`Took over state from Player ${other.platformIdStr}`);
        this.state = other.state;
        this.replaySteps = [...other.replaySteps];
        this.replayCapped = other.replayCapped;
    }

    /**
     * Replay of the steps that produced a listen, in its persisted JSON shape. See PlayerReplay in PlayerTrackerSchema.ts.
     *
     * Returns undefined (and logs) if it can't be built: replays are debug data and must never block discovery.
     * */
    replayFor(listen: Listen): PlayerReplayJson | undefined {
        try {
            // the step that opened this listen holds the decision that started it (track change, loop, restart...)
            const openedIndex = Math.max(0, this.replaySteps.findIndex(x => latestListenSeq(x.stateAfter) >= listen.seq));
            // plus a few steps before it for context, not the whole previous listen (it would be most of the replay)
            const startIndex = Math.max(0, openedIndex - REPLAY_CONTEXT_STEPS);
            const steps = this.replaySteps.slice(startIndex);
            if (steps.length === 0) {
                return undefined;
            }
            // Sources build a new PlayObject on every poll, so plays are deduped by content: one entry per distinct play, not per step
            const plays: PlayObject[] = [];
            const indexByContent = new Map<string, number>();
            const playIndex = (play: PlayObject | undefined): number | undefined => {
                if (play === undefined) {
                    return undefined;
                }
                const stripped = stripPlay(play);
                const content = JSON.stringify(stripped);
                let index = indexByContent.get(content);
                if (index === undefined) {
                    index = plays.push(stripped) - 1;
                    indexByContent.set(content, index);
                }
                return index;
            };
            const entries: PlayerReplay['entries'] = steps.map(({input, notes, player, stateAfter}) => {
                const {play: _playerPlay, ...playerRest} = player;
                let replayInput: PlayerReplay['entries'][number]['input'];
                if (input.kind === 'tick') {
                    replayInput = input;
                } else {
                    const {play, ...observationRest} = input.observation;
                    replayInput = {kind: 'observation', observation: {...observationRest, playIndex: playIndex(play)}};
                }
                return {
                    input: replayInput,
                    notes,
                    // the API state's play is built from the open listen's play
                    player: {...playerRest, playIndex: playIndex(stateAfter.listen?.play)},
                };
            });
            const replay: PlayerReplay = {
                version: 1,
                listenSeq: listen.seq,
                profile: this.profile,
                scrobbleThresholds: this.policy.scrobbleThresholds,
                stateBefore: stripState(steps[0].stateBefore),
                plays,
                entries,
                listenStartIndex: openedIndex - startIndex,
                truncated: this.replayCapped && startIndex === 0 ? true : undefined,
            };
            return playerReplaySchema.encode(replay as Parameters<typeof playerReplaySchema.encode>[0]);
        } catch (e) {
            this.logger.warn(new Error('Could not build player replay for listen, Play will not have replay debug data', {cause: e}));
            return undefined;
        }
    }

    textSummary(now: Dayjs = dayjs()) {
        const {listen, activity, reportedStatus, link, lastObservedAt} = this.state;
        const parts: string[] = [''];
        if (listen !== undefined) {
            parts.push(`Listen #${listen.seq} ${buildTrackString(listen.play, {include: ['trackId', 'artist', 'track', 'session']})} @ ${todayAwareFormat(listen.startedAt)} (${listen.startReason}${listen.repeat ? ', repeat' : ''})`);
        }
        parts.push(`Reported: ${reportedStatus.toUpperCase()} | Calculated: ${activity.toUpperCase()} | Link: ${link.toUpperCase()} | Last Update: ${lastObservedAt === undefined ? 'N/A' : todayAwareFormat(lastObservedAt)}`);
        if (listen !== undefined) {
            const trackDuration = trackDurationOf(listen.play);
            const position = positionAt(this.state, this.profile, now);
            const listened = listenedSeconds(listen);
            let progress = '';
            if (position !== undefined && trackDuration !== undefined) {
                progress = `${progressBar(position / trackDuration, 1, 15)} ${formatNumber(position, {toFixed: 0})}/${formatNumber(trackDuration, {toFixed: 0})}s | `;
            }
            const percent = trackDuration === undefined ? '' : ` ${formatNumber((listened / trackDuration) * 100, {toFixed: 0, suffix: '%'})}`;
            parts.push(`${progress}Listened For: ${formatNumber(listened, {toFixed: 0})}s${percent}${this.state.anchor !== undefined && isProgressingActivity(activity) && lastObservedAt !== undefined ? ` | ${formatNumber(secondsBetween(lastObservedAt, now), {toFixed: 0})}s since last update` : ''}`);
        }
        return parts.join('\n');
    }

    logSummary() {
        this.logger.debug(this.textSummary());
    }
}

/** Source data (`original`) can be large and isn't needed to replay or display a step */
const stripPlay = (play: PlayObject): PlayObject => {
    const {original: _original, ...rest} = play;
    return rest;
}

const stripState = (state: TrackerState): TrackerState => ({
    ...state,
    listen: state.listen === undefined ? undefined : {...state.listen, play: stripPlay(state.listen.play)},
    previousListen: state.previousListen === undefined ? undefined : {...state.previousListen, play: stripPlay(state.previousListen.play)},
});
