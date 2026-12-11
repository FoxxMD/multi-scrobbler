/**
 * The listen tracker: a pure reducer that turns updates from a Source into listens.
 *
 * `step(state, input, context)` returns a new state, the listens that ended, and notes explaining each decision.
 * It never reads the clock (time comes from the input), never mutates its arguments and owns no timers, so any
 * sequence of inputs can be replayed exactly. PlayerTracker.ts wraps it with the bits MemorySource needs.
 * */
import type { Dayjs } from "dayjs";
import type { PlayObject } from "../../../core/PlaySchema.ts";
import type {
    Listen,
    ListenEndReason,
    ListenStartReason,
    Observation,
    PlayerActivity,
    Segment,
    SourceProfile,
    TrackerPoint,
    TrackerState,
} from "../../../core/PlayerTrackerSchema.ts";
import type { ScrobbleThresholds } from "../../common/infrastructure/config/source/index.ts";
import { playObjDataMatch } from "../../utils.ts";
import { timePassesScrobbleThreshold } from "../../utils/TimeUtils.ts";
import { explainPositionalChange, explainStatusChange, toleranceFor, type PositionalExplanation } from "./explain.ts";

/** User settings that affect how listens are split */
export interface TrackerPolicy {
    /** The Source's scrobble thresholds. A restart only starts a new listen if the current listen already passes them */
    scrobbleThresholds: ScrobbleThresholds
}

export interface TrackerContext {
    profile: SourceProfile
    policy: TrackerPolicy
}

/** Input to `step()`: an update from the Source, or the passing of time with no update (checked periodically for liveness and inferred listens) */
export type TrackerInput = {kind: 'observation', observation: Observation} | {kind: 'tick', at: Dayjs};

/**
 * A listen MemorySource should consider for discovery.
 *
 * * `provisional: false` - the listen is closed
 * * `provisional: true` - the player went stale with this listen open and it already passes the scrobble threshold. It is discovered now so the scrobble isn't delayed, and is never handed over again
 * */
export interface ListenEnded {
    listen: Listen
    provisional: boolean
}

export interface StepResult {
    state: TrackerState
    ended: ListenEnded[]
    /** Human-readable explanation of each decision, in order */
    notes: string[]
}

/** A seek back starts a new listen only when it lands in this first part of the track (and the current listen already counts) */
export const SEEK_BACK_NEW_LISTEN_WINDOW = 0.5;

/** Starting state for a new player. `tracker` must be unique per player instance */
export const initialTrackerState = (tracker: string): TrackerState => ({
    tracker,
    activity: 'unknown',
    reportedStatus: 'unknown',
    link: 'fresh',
    nextSeq: 1,
});

// --- small helpers ---

export const secondsBetween = (earlier: Dayjs, later: Dayjs): number => later.diff(earlier, 'ms') / 1000;

/** Track length in seconds, or undefined when unknown. Some Sources report 0 for unknown */
export const trackDurationOf = (play: PlayObject): number | undefined => {
    const duration = play.data.duration;
    return duration !== undefined && duration > 0 ? duration : undefined;
}

/** Status unknown is treated as playing, because Sources that don't report a status only report while something plays */
export const isProgressingActivity = (activity: PlayerActivity) => activity === 'playing' || activity === 'unknown';

const isProgressingStatus = (status: Observation['status']) => status !== 'paused' && status !== 'stopped';

export const segmentSeconds = (segment: Segment): number => {
    if (segment.start.position !== undefined && segment.end.position !== undefined) {
        return Math.max(0, segment.end.position - segment.start.position);
    }
    return Math.max(0, secondsBetween(segment.start.at, segment.end.at));
}

/** Total seconds counted toward a listen */
export const listenedSeconds = (listen: Listen): number => listen.segments.reduce((total, segment) => total + segmentSeconds(segment), 0);

export const listenPassesThreshold = (listen: Listen, policy: TrackerPolicy): boolean =>
    timePassesScrobbleThreshold(policy.scrobbleThresholds, listenedSeconds(listen), trackDurationOf(listen.play)).passes;

const pointAfter = (from: TrackerPoint, seconds: number): TrackerPoint => ({
    at: from.at.add(seconds * 1000, 'ms'),
    position: from.position === undefined ? undefined : from.position + seconds,
});

const samePoint = (a: TrackerPoint, b: TrackerPoint) => a.at.valueOf() === b.at.valueOf() && a.position === b.position;

/**
 * Copy the parts of state step() changes so it can modify the copy freely.
 * Dayjs and PlayObjects are never modified so they are shared, not copied.
 * */
const cloneListen = (listen: Listen): Listen => ({...listen, segments: listen.segments.map(x => ({start: {...x.start}, end: {...x.end}, basis: x.basis}))});
const cloneState = (state: TrackerState): TrackerState => ({
    ...state,
    listen: state.listen === undefined ? undefined : cloneListen(state.listen),
    anchor: state.anchor === undefined ? undefined : {...state.anchor},
});

/**
 * Mutable working copy used inside one step. Collects the result as it goes.
 * Only exists for the duration of step()/a helper call. Callers only ever see the finished, immutable StepResult.
 * */
interface Draft {
    state: TrackerState
    ended: ListenEnded[]
    notes: string[]
    context: TrackerContext
}

/**
 * Count playback from `from` to `to` toward the open listen.
 *
 * Extends the last segment when it ends exactly where this playback starts (continuous playback, same basis),
 * otherwise starts a new segment. Zero-length playback is ignored.
 * */
const addPlayback = (listen: Listen, from: TrackerPoint, to: TrackerPoint, basis: Segment['basis']) => {
    if (segmentSeconds({start: from, end: to, basis}) <= 0) {
        return;
    }
    const last = listen.segments[listen.segments.length - 1];
    if (last !== undefined && last.basis === basis && samePoint(last.end, from)) {
        last.end = {...to};
        return;
    }
    listen.segments.push({start: {...from}, end: {...to}, basis});
}

const openListen = (draft: Draft, play: PlayObject, startReason: ListenStartReason, startedAt: Dayjs, basis: Listen['basis'] = 'observed'): Listen => {
    const {state} = draft;
    const previous = state.previousListen;
    const listen: Listen = {
        seq: state.nextSeq,
        play,
        startedAt,
        segments: [],
        startReason,
        repeat: previous !== undefined && playObjDataMatch(previous.play, play),
        basis,
        emitted: false,
    };
    state.nextSeq += 1;
    state.listen = listen;
    draft.notes.push(`Started listen #${listen.seq} (${startReason}${listen.repeat ? ', repeat of previous listen' : ''})`);
    return listen;
}

const closeListen = (draft: Draft, reason: ListenEndReason, endedAt: Dayjs) => {
    const {state} = draft;
    const listen = state.listen;
    if (listen === undefined) {
        return;
    }
    listen.endReason = reason;
    listen.endedAt = endedAt;
    state.previousListen = listen;
    state.listen = undefined;
    draft.notes.push(`Ended listen #${listen.seq} (${reason}) after ${Math.round(listenedSeconds(listen) * 10) / 10}s${listen.emitted ? ', already discovered while stale' : ''}`);
    if (!listen.emitted) {
        draft.ended.push({listen, provisional: false});
    }
}

/**
 * Make an ended listen the open listen again (same seq), IE a paused player that was orphaned resumes.
 * If it already passed the threshold when it ended it was discovered then, so it is not handed over a second time.
 * */
const reopenListen = (draft: Draft, listen: Listen) => {
    const {state, context} = draft;
    // previousListen is shared with earlier states (replay snapshots), so change a copy
    const reopened = cloneListen(listen);
    reopened.emitted = reopened.emitted || listenPassesThreshold(reopened, context.policy);
    reopened.endReason = undefined;
    reopened.endedAt = undefined;
    state.listen = reopened;
    draft.notes.push(`Reopened listen #${listen.seq}, the player resumed it`);
}

// --- step ---

export const step = (state: TrackerState, input: TrackerInput, context: TrackerContext): StepResult => {
    const draft: Draft = {state: cloneState(state), ended: [], notes: [], context};
    if (input.kind === 'tick') {
        applyTick(draft, input.at);
    } else if (context.profile.inference !== undefined) {
        applyInferredObservation(draft, input.observation);
    } else {
        applyObservation(draft, input.observation);
    }
    return {state: draft.state, ended: draft.ended, notes: draft.notes};
}

/** Liveness updates every observation shares */
const markObserved = (draft: Draft, observation: Observation) => {
    const {state} = draft;
    if (state.link !== 'fresh') {
        draft.notes.push(`Player is reporting again after being ${state.link}`);
    }
    state.link = 'fresh';
    state.lastObservedAt = observation.at;
    if (observation.status !== undefined) {
        state.reportedStatus = observation.status;
    }
}

/** An update from a Source that reports real playback (status and maybe positions) */
const applyObservation = (draft: Draft, observation: Observation) => {
    const {state} = draft;
    markObserved(draft, observation);
    const {play} = observation;

    if (observation.status === 'stopped') {
        // The listening session is over, even if the player still shows a track (players reset to the start on stop).
        // Playing the same track again starts a new listen, flagged as a repeat
        if (state.listen !== undefined) {
            closeListen(draft, 'stopped', state.anchor?.at ?? observation.at);
        }
        state.anchor = undefined;
        state.activity = 'stopped';
        return;
    }
    if (play === undefined) {
        // nothing loaded and not stopped: nothing to track
        if (observation.status !== undefined && observation.status !== 'unknown') {
            state.activity = observation.status;
        }
        return;
    }

    const listen = state.listen;
    if (listen === undefined) {
        startObservedListen(draft, observation, play, false);
        return;
    }
    if (!playObjDataMatch(listen.play, play)) {
        draft.notes.push('Track changed');
        endForTrackChange(draft, observation);
        startObservedListen(draft, observation, play, true);
        return;
    }

    const anchor = state.anchor;
    const hasPositions = anchor?.position !== undefined && observation.position !== undefined;
    if (anchor === undefined || (anchor.position === undefined) !== (observation.position === undefined)) {
        // The Source switched between reporting positions and not (Subsonic, Jellyfin do this). The two can't be compared,
        // so measure from this update. If it was playing on both sides, count the wall-clock time in between like a status-only update
        const activity = activityFromStatus(observation);
        if (anchor !== undefined) {
            const elapsedSeconds = secondsBetween(anchor.at, observation.at);
            const trackDuration = trackDurationOf(listen.play);
            const remainingSeconds = trackDuration === undefined || anchor.position === undefined ? elapsedSeconds : Math.max(0, trackDuration - anchor.position);
            const creditSeconds = Math.min(elapsedSeconds, remainingSeconds);
            if (isProgressingActivity(anchor.activity) && isProgressingActivity(activity) && elapsedSeconds <= draft.context.profile.staleAfter && creditSeconds > 0) {
                addPlayback(listen, anchor, pointAfter(anchor, creditSeconds), 'interpolated');
                draft.notes.push(`Source switched between reporting positions and not, counted ${Math.round(creditSeconds * 10) / 10}s played in between and measuring from this update`);
            } else {
                draft.notes.push('Source switched between reporting positions and not, measuring from this update');
            }
        }
        state.anchor = {at: observation.at, position: observation.position, activity};
        state.activity = activity;
        return;
    }
    if (hasPositions) {
        applyPositionalUpdate(draft, observation);
    } else {
        applyStatusUpdate(draft, observation);
    }
}

/** Activity from the reported status of a repeated update for the same track. No status = playing: Sources that don't report a status only report while something plays */
const activityFromStatus = (observation: Observation): PlayerActivity => {
    if (observation.status === 'paused' || observation.status === 'stopped') {
        return observation.status;
    }
    return 'playing';
}

/**
 * Open a listen for the first update of a track.
 *
 * `afterTrackChange` = the previous track was playing right before this one. If this track's reported position fits
 * having started since the last update, the time from 0 to that position is counted too.
 * */
const startObservedListen = (draft: Draft, observation: Observation, play: PlayObject, afterTrackChange: boolean) => {
    const {state} = draft;
    const position = observation.position;
    const previousAnchor = state.anchor;
    // back-date by the reported position: first seen 30s into the track = started 30s ago
    const startedAt = position !== undefined ? observation.at.subtract(position * 1000, 'ms') : observation.at;
    const listen = openListen(draft, play, 'new', startedAt);

    if (afterTrackChange && position !== undefined && position > 0 && previousAnchor !== undefined && isProgressingActivity(previousAnchor.activity)) {
        const elapsedSeconds = secondsBetween(previousAnchor.at, observation.at);
        if (position <= elapsedSeconds + toleranceFor(draft.context.profile.positionTolerance, elapsedSeconds)) {
            addPlayback(listen, {at: startedAt, position: 0}, {at: observation.at, position}, 'interpolated');
        }
    }
    state.activity = observation.status !== undefined && observation.status !== 'unknown' ? observation.status : 'unknown';
    state.anchor = {at: observation.at, position, activity: state.activity};
}

/**
 * Close the open listen because a different track was reported.
 *
 * If the old track was playing, it kept playing until the new track started. With the new track's position we know
 * when that was (`elapsed - newPosition`). Without it, the old track only gets its remaining time if it would have
 * reached its end anyway.
 * */
const endForTrackChange = (draft: Draft, observation: Observation) => {
    const {state, context} = draft;
    const listen = state.listen;
    const anchor = state.anchor;
    if (listen === undefined) {
        return;
    }
    let endedAt = anchor?.at ?? observation.at;
    if (anchor !== undefined && anchor.position !== undefined && isProgressingActivity(anchor.activity)) {
        const trackDuration = trackDurationOf(listen.play);
        const elapsedSeconds = secondsBetween(anchor.at, observation.at);
        let playedUntilChange = 0;
        if (trackDuration !== undefined) {
            const remainingSeconds = Math.max(0, trackDuration - anchor.position);
            if (observation.position !== undefined) {
                playedUntilChange = Math.min(remainingSeconds, Math.max(0, elapsedSeconds - observation.position));
            } else if (anchor.position + elapsedSeconds >= trackDuration - toleranceFor(context.profile.positionTolerance, elapsedSeconds)) {
                playedUntilChange = remainingSeconds;
            }
        }
        if (playedUntilChange > 0) {
            const playedTo = pointAfter(anchor, playedUntilChange);
            addPlayback(listen, anchor, playedTo, 'interpolated');
            draft.notes.push(`Counted ${Math.round(playedUntilChange * 10) / 10}s the previous track played before the change`);
            endedAt = playedTo.at;
        }
    }
    closeListen(draft, 'trackChange', endedAt);
}

/** Same track, both the anchor and the update have positions */
const applyPositionalUpdate = (draft: Draft, observation: Observation) => {
    const {state, context} = draft;
    const {profile, policy} = context;
    const anchor = state.anchor!;
    const listen = state.listen!;
    const previousPosition = anchor.position!;
    const observedPosition = observation.position!;
    const trackDuration = trackDurationOf(listen.play);
    const elapsedSeconds = secondsBetween(anchor.at, observation.at);
    const previousWasPlaying = isProgressingActivity(anchor.activity);
    const observedPoint: TrackerPoint = {at: observation.at, position: observedPosition};

    const explanation = explainPositionalChange({
        previousPosition,
        previousWasPlaying,
        elapsedSeconds,
        observedPosition,
        trackDuration,
        baseToleranceSeconds: profile.positionTolerance,
    });
    draft.notes.push(explanation.summary);

    // where the anchor moves to after this update. Most explanations move it to the reported position
    let nextAnchorPosition = observedPosition;

    switch (explanation.kind) {
        case 'continue': {
            if (profile.position === 'coarse') {
                // Coarse positions lag and jump, so count wall-clock time and keep the predicted position as the truth
                const predictedPosition = trackDuration === undefined ? previousPosition + elapsedSeconds : Math.min(trackDuration, previousPosition + elapsedSeconds);
                nextAnchorPosition = predictedPosition;
                addPlayback(listen, anchor, {at: observation.at, position: predictedPosition}, 'observed');
            } else {
                addPlayback(listen, anchor, observedPoint, 'observed');
            }
            break;
        }
        case 'partial':
            addPlayback(listen, anchor, observedPoint, 'observed');
            break;
        case 'jitter':
            // keep the anchor where it was so the noise isn't counted twice
            nextAnchorPosition = previousPosition;
            break;
        case 'seekForward':
            if (explanation.creditSeconds > 0) {
                // assume the seek happened first and it played up to the reported position since
                addPlayback(listen, pointAfter(observedPoint, -explanation.creditSeconds), observedPoint, 'interpolated');
            }
            break;
        case 'loop': {
            const endOfTrack = pointAfter(anchor, explanation.creditToPreviousSeconds);
            addPlayback(listen, anchor, endOfTrack, 'interpolated');
            closeListen(draft, 'loop', endOfTrack.at);
            startRepeatListen(draft, 'loop', observation, observedPosition);
            break;
        }
        case 'replay':
            closeListen(draft, 'replay', anchor.at);
            startRepeatListen(draft, 'replay', observation, explanation.creditToNewSeconds);
            break;
        case 'restart': {
            const playedBeforeRestart = pointAfter(anchor, explanation.creditToPreviousSeconds);
            addPlayback(listen, anchor, playedBeforeRestart, 'interpolated');
            if (listenPassesThreshold(listen, policy)) {
                closeListen(draft, 'restart', playedBeforeRestart.at);
                startRepeatListen(draft, 'restart', observation, observedPosition);
            } else {
                // The listen so far wouldn't scrobble on its own, so keep counting into it: one scrobble either way, and none lost
                draft.notes.push('Listen so far does not pass the scrobble threshold, continuing it instead of starting a new listen');
                addPlayback(listen, pointAfter(observedPoint, -observedPosition), observedPoint, 'interpolated');
            }
            break;
        }
        case 'seekBack':
            if (trackDuration !== undefined && observedPosition <= trackDuration * SEEK_BACK_NEW_LISTEN_WINDOW && listenPassesThreshold(listen, policy)) {
                draft.notes.push(`Seeked into the first ${SEEK_BACK_NEW_LISTEN_WINDOW * 100}% of the track and the listen so far passes the scrobble threshold`);
                closeListen(draft, 'seekBack', anchor.at);
                // nothing of the new listen has been heard yet, it starts counting from this update
                openListen(draft, observation.play!, 'seekBack', observation.at);
            }
            break;
    }

    state.activity = positionalActivity(draft, explanation.kind, previousPosition, observedPosition, elapsedSeconds, observation);
    state.anchor = {at: observation.at, position: nextAnchorPosition, activity: state.activity};
    if (explanation.kind === 'jitter' && previousWasPlaying && isProgressingActivity(state.activity)) {
        // the anchor's time stays with its position, otherwise the prediction would run behind.
        // Not when it resumed from a pause: the position did not move while paused, so it is anchored now
        state.anchor.at = anchor.at;
    }
}

/** Open a new listen of the same track that started over from 0 (loop, replay, restart). `secondsSinceStart` from 0 have already been heard */
const startRepeatListen = (draft: Draft, reason: ListenStartReason, observation: Observation, secondsSinceStart: number) => {
    const observedPoint: TrackerPoint = {at: observation.at, position: observation.position};
    const startedAt = observation.at.subtract(secondsSinceStart * 1000, 'ms');
    const listen = openListen(draft, observation.play!, reason, startedAt);
    if (secondsSinceStart > 0 && observation.position !== undefined) {
        addPlayback(listen, {at: startedAt, position: observation.position - secondsSinceStart}, observedPoint, 'interpolated');
    }
}

/**
 * What the player is doing after a positional update.
 *
 * A reported pause/stop always wins. Coarse Sources (Plex) are trusted on their reported status. Otherwise the
 * movement of the position decides: it moved = playing, it stayed put for longer than the tolerance = paused.
 * */
const positionalActivity = (draft: Draft, kind: PositionalExplanation['kind'], previousPosition: number, observedPosition: number, elapsedSeconds: number, observation: Observation): PlayerActivity => {
    const {state, context} = draft;
    if (observation.status === 'paused' || observation.status === 'stopped') {
        return observation.status;
    }
    if (context.profile.position === 'coarse') {
        return observation.status ?? 'unknown';
    }
    if (kind === 'jitter') {
        // noise says nothing about playing vs paused, keep what was already decided
        return state.activity;
    }
    const moved = observedPosition !== previousPosition;
    if (moved) {
        return 'playing';
    }
    if (elapsedSeconds > context.profile.positionTolerance) {
        if (observation.status === 'playing') {
            draft.notes.push(`Reported playing but position has not moved in ${Math.round(elapsedSeconds)}s, calculated as paused`);
        }
        return 'paused';
    }
    return state.activity;
}

/** Same track, no positions on either side: count time between updates that both say playing */
const applyStatusUpdate = (draft: Draft, observation: Observation) => {
    const {state, context} = draft;
    const anchor = state.anchor!;
    const listen = state.listen!;
    const elapsedSeconds = secondsBetween(anchor.at, observation.at);
    const explanation = explainStatusChange({
        previousWasPlaying: isProgressingActivity(anchor.activity),
        observedIsPlaying: isProgressingStatus(observation.status),
        elapsedSeconds,
        longestExpectedGapSeconds: context.profile.staleAfter,
        listenedSeconds: listenedSeconds(listen),
        trackDuration: trackDurationOf(listen.play),
        baseToleranceSeconds: context.profile.positionTolerance,
    });
    draft.notes.push(explanation.summary);

    const observedPoint: TrackerPoint = {at: observation.at};
    if (explanation.kind === 'played') {
        addPlayback(listen, anchor, observedPoint, 'observed');
    } else if (explanation.kind === 'loop') {
        const endOfTrack = pointAfter(anchor, explanation.creditToPreviousSeconds);
        addPlayback(listen, anchor, endOfTrack, 'observed');
        closeListen(draft, 'loop', endOfTrack.at);
        const next = openListen(draft, observation.play!, 'loop', endOfTrack.at);
        addPlayback(next, endOfTrack, observedPoint, 'observed');
    }
    state.activity = activityFromStatus(observation);
    state.anchor = {at: observation.at, activity: state.activity};
}

// --- inferred progress ---

/**
 * An event from a Source that never reports progress ("now playing" or "scrobble"), with inferred progress enabled.
 *
 * Each event is assumed to describe a playthrough that started at an estimated time and plays to the end of the track.
 * The listen grows with time (see applyTick) until it reaches the end, or another event replaces it.
 * */
const applyInferredObservation = (draft: Draft, observation: Observation) => {
    const {state, context} = draft;
    const inference = context.profile.inference!;
    markObserved(draft, observation);
    const {play} = observation;

    if (play === undefined) {
        if (observation.status === 'stopped' && state.listen !== undefined) {
            growInferredListen(draft, observation.at);
            closeListen(draft, 'stopped', observation.at);
            state.activity = 'stopped';
        }
        return;
    }

    const trackDuration = trackDurationOf(play) ?? inference.defaultDuration;
    const tolerance = context.profile.positionTolerance;

    // Resumed after a pause long enough to orphan the player: continue that listen (same seq) instead of starting a new playthrough.
    // shortcut: a new "now playing" of the same track after a paused player was abandoned also continues it, distinguishing them needs the raw event name
    const previous = state.previousListen;
    if (state.listen === undefined && state.activity === 'paused' && isProgressingStatus(observation.status) && observation.event !== 'scrobble'
        && previous !== undefined && previous.basis === 'inferred' && previous.endReason === 'orphaned' && playObjDataMatch(previous.play, play)) {
        reopenListen(draft, previous);
    }

    const listen = state.listen;

    if (listen !== undefined && playObjDataMatch(listen.play, play)) {
        // Pause/resume events (WebScrobbler sends these) move the inferred end
        if (observation.status === 'paused' && state.activity === 'playing') {
            growInferredListen(draft, observation.at);
            state.activity = 'paused';
            listen.expectedEndAt = undefined;
            draft.notes.push('Paused, inferred progress stopped');
            return;
        }
        if (state.activity === 'paused' && isProgressingStatus(observation.status)) {
            const pausedAt = state.anchor!;
            state.activity = 'playing';
            state.anchor = {at: observation.at, position: pausedAt.position, activity: 'playing'};
            if (trackDuration !== undefined && pausedAt.position !== undefined) {
                listen.expectedEndAt = observation.at.add((trackDuration - pausedAt.position) * 1000, 'ms');
            }
            draft.notes.push('Resumed, inferred progress continues');
            return;
        }
        // an event at (or after) the inferred end is not about this playthrough: it falls through and starts the next one (IE the track played again)
        if (listen.expectedEndAt === undefined || observation.at.isBefore(listen.expectedEndAt.subtract(tolerance * 1000, 'ms'))) {
            // Another event for the playthrough we already have, IE the "scrobble" event after "now playing"
            // only while it played straight through: moving the start rebuilds the listen as one segment, which would erase a pause
            if (observation.event === 'scrobble' && play.data.playDate !== undefined && play.data.playDate.isBefore(observation.at) && listen.segments.length <= 1) {
                // the Source told us when it started. That beats our estimate
                moveInferredStart(listen, play.data.playDate, trackDuration);
                state.anchor = {at: play.data.playDate, position: 0, activity: 'playing'};
                draft.notes.push('Scrobble event for the current listen, using its start time');
            } else {
                draft.notes.push('Event for the current listen, nothing changed');
            }
            growInferredListen(draft, observation.at);
            return;
        }
    }

    const startedAt = estimateInferredStart(observation, play, trackDuration, inference.scrobbleOffset);

    // A scrobble for a playthrough we already track: the open listen, or the one before it.
    // Players often scrobble when the track finishes, after we ended the listen or the next track started
    const scrobbled = observation.event !== 'scrobble' ? undefined : [listen, previous].find(x => x !== undefined && x.basis === 'inferred'
        && isSamePlaythrough(x, play, startedAt, trackDuration, tolerance));
    if (scrobbled !== undefined) {
        draft.notes.push(`Scrobble event for listen #${scrobbled.seq}, which is already tracked`);
        growInferredListen(draft, observation.at);
        return;
    }

    if (listen !== undefined) {
        // the new event replaces the current listen. It played until the new one started (or its own end, if earlier)
        const replacedAt = listen.expectedEndAt !== undefined && listen.expectedEndAt.isBefore(startedAt) ? listen.expectedEndAt : startedAt;
        growInferredListen(draft, replacedAt);
        closeListen(draft, listen.expectedEndAt !== undefined && !listen.expectedEndAt.isAfter(replacedAt) ? 'expectedEnd' : 'superseded', replacedAt);
    }

    const next = openListen(draft, play, 'inferred', startedAt, 'inferred');
    next.expectedEndAt = trackDuration === undefined ? undefined : startedAt.add(trackDuration * 1000, 'ms');
    state.activity = 'playing';
    state.anchor = {at: startedAt, position: 0, activity: 'playing'};
    growInferredListen(draft, observation.at);
}

/** The playthrough starting at `startedAt` overlaps `listen` by more than `tolerance`: it describes the same playthrough */
const isSamePlaythrough = (listen: Listen, play: PlayObject, startedAt: Dayjs, trackDuration: number | undefined, toleranceSeconds: number): boolean => {
    if (trackDuration === undefined || !playObjDataMatch(listen.play, play)) {
        return false;
    }
    return Math.abs(secondsBetween(listen.startedAt, startedAt)) < trackDuration - toleranceSeconds;
}

/**
 * When the playthrough an event describes started.
 * A "scrobble" event with its own (earlier) timestamp is trusted. Otherwise use the offset: now playing = started now,
 * scrobble = started `scrobbleOffset` of the track ago.
 * */
const estimateInferredStart = (observation: Observation, play: PlayObject, trackDuration: number | undefined, scrobbleOffset: number): Dayjs => {
    if (observation.event === 'scrobble') {
        if (play.data.playDate !== undefined && play.data.playDate.isBefore(observation.at)) {
            return play.data.playDate;
        }
        if (trackDuration !== undefined) {
            return observation.at.subtract(trackDuration * scrobbleOffset * 1000, 'ms');
        }
    }
    return observation.at;
}

const moveInferredStart = (listen: Listen, startedAt: Dayjs, trackDuration: number | undefined) => {
    listen.startedAt = startedAt;
    listen.segments = [];
    listen.expectedEndAt = trackDuration === undefined ? undefined : startedAt.add(trackDuration * 1000, 'ms');
}

/** Extend an inferred listen to `until` (but not past its expected end) while it is playing, and move the anchor there */
const growInferredListen = (draft: Draft, until: Dayjs) => {
    const {state} = draft;
    const listen = state.listen;
    const anchor = state.anchor;
    if (listen === undefined || listen.basis !== 'inferred' || anchor === undefined || anchor.position === undefined || state.activity !== 'playing') {
        return;
    }
    const end = listen.expectedEndAt !== undefined && listen.expectedEndAt.isBefore(until) ? listen.expectedEndAt : until;
    const seconds = secondsBetween(anchor.at, end);
    if (seconds <= 0) {
        return;
    }
    const to = pointAfter(anchor, seconds);
    // extends the last segment when it ends at the anchor (continuous), starts a new one after a pause
    addPlayback(listen, anchor, to, 'inferred');
    state.anchor = {...to, activity: 'playing'};
}

// --- time passing ---

/**
 * No update arrived, time is now `at`.
 *
 * * inferred listens grow, and close when they reach the end of the track
 * * after `staleAfter` seconds of silence the player is stale. An open listen that already passes the threshold is handed over for discovery once
 * * after `orphanedAfter` seconds the player is orphaned and the open listen is closed
 *
 * For an open inferred listen silence is only counted from its expected end: no updates are expected while it plays.
 * */
const applyTick = (draft: Draft, at: Dayjs) => {
    const {state, context} = draft;
    const {profile, policy} = context;

    const inferredListen = state.listen?.basis === 'inferred' ? state.listen : undefined;
    if (inferredListen !== undefined) {
        growInferredListen(draft, at);
        if (inferredListen.expectedEndAt !== undefined && !at.isBefore(inferredListen.expectedEndAt)) {
            closeListen(draft, 'expectedEnd', inferredListen.expectedEndAt);
            // the inferred playthrough is over: stop projecting a position, and a later event for the track is a new playthrough
            state.activity = 'stopped';
        }
    }

    const silenceStartedAt = silenceStartOf(state);
    if (silenceStartedAt === undefined) {
        return;
    }
    const silentSeconds = secondsBetween(silenceStartedAt, at);

    if (state.link === 'fresh' && silentSeconds > profile.staleAfter) {
        state.link = 'stale';
        draft.notes.push(`No update for ${Math.round(silentSeconds)}s (staleAfter ${profile.staleAfter}s), player is stale`);
        const listen = state.listen;
        if (listen !== undefined) {
            creditStaleTail(draft);
            if (!listen.emitted && listenPassesThreshold(listen, policy)) {
                listen.emitted = true;
                draft.notes.push(`Listen #${listen.seq} already passes the scrobble threshold, discovering it now`);
                // a snapshot: the open listen keeps changing after it is handed over
                draft.ended.push({listen: cloneListen(listen), provisional: true});
            }
        }
    }
    if (state.link !== 'orphaned' && silentSeconds >= profile.orphanedAfter) {
        state.link = 'orphaned';
        draft.notes.push(`No update for ${Math.round(silentSeconds)}s (orphanedAfter ${profile.orphanedAfter}s), player is orphaned`);
        if (state.listen !== undefined) {
            closeListen(draft, 'orphaned', state.anchor?.at ?? at);
        }
    }
}

/**
 * The player went silent while playing within `positionTolerance` of the end of the track: assume it played to the end.
 * Players often vanish (queue cleared, app closed) right as a track ends, and the last update rarely lands exactly on the end.
 *
 * The anchor moves to the end of the track as `stopped`, so if the same track is reported again later it is treated as a replay
 * and the assumed time isn't counted twice.
 * */
const creditStaleTail = (draft: Draft) => {
    const {state, context} = draft;
    const listen = state.listen;
    const anchor = state.anchor;
    if (listen === undefined || listen.basis === 'inferred' || anchor === undefined || anchor.position === undefined || !isProgressingActivity(anchor.activity)) {
        return;
    }
    const trackDuration = trackDurationOf(listen.play);
    if (trackDuration === undefined) {
        return;
    }
    const remainingSeconds = trackDuration - anchor.position;
    if (remainingSeconds > 0 && remainingSeconds <= context.profile.positionTolerance) {
        const endOfTrack = pointAfter(anchor, remainingSeconds);
        addPlayback(listen, anchor, endOfTrack, 'interpolated');
        state.anchor = {...endOfTrack, activity: 'stopped'};
        draft.notes.push(`Last update was ${Math.round(remainingSeconds * 10) / 10}s from the end of the track, counting it as played to the end`);
    }
}

// --- derived values ---

/** For coarse and inferred positions while playing, positionAt extrapolates to `now` instead of returning the last known position */
export const isPositionProjected = (state: TrackerState, profile: SourceProfile): boolean =>
    (profile.position === 'coarse' || profile.position === 'inferred') && state.activity === 'playing';

/**
 * Position of the player at `now`, in seconds.
 *
 * For Sources that report positions this is the last reported position (the UI extrapolates on its own).
 * For coarse and inferred positions MS's prediction is the truth, so it is extrapolated while playing.
 * */
export const positionAt = (state: TrackerState, profile: SourceProfile, now: Dayjs): number | undefined => {
    const anchor = state.anchor;
    if (profile.position === 'none' || anchor?.position === undefined || state.listen === undefined) {
        return undefined;
    }
    if (isPositionProjected(state, profile)) {
        const predicted = anchor.position + Math.max(0, secondsBetween(anchor.at, now));
        const trackDuration = trackDurationOf(state.listen.play);
        return trackDuration === undefined ? predicted : Math.min(trackDuration, predicted);
    }
    return anchor.position;
}

/**
 * When the player's current silence started. No updates are expected while an inferred listen plays,
 * so silence counts from its (expected) end, not from the "now playing" event that started it.
 * */
const silenceStartOf = (state: TrackerState): Dayjs | undefined => {
    const {lastObservedAt, listen, previousListen} = state;
    if (lastObservedAt === undefined) {
        return undefined;
    }
    // without this, the tick that closes a listen at expectedEnd also orphans and deletes the player (silent since the track started),
    // and the upstream's scrobble for that track, sent at its end, opens a second listen on a new player
    const inferredEnd = listen !== undefined ? listen.expectedEndAt : (previousListen?.basis === 'inferred' ? previousListen.endedAt : undefined);
    return inferredEnd !== undefined && inferredEnd.isAfter(lastObservedAt) ? inferredEnd : lastObservedAt;
}

/** How long a paused inferred listen that was orphaned can still be resumed (reopenListen) before the player is deleted */
export const PAUSED_INFERRED_RESUMABLE_FOR = 30 * 60;

/** The player has no open listen and has been silent for twice `orphanedAfter`: MemorySource deletes it */
export const isDeadAt = (state: TrackerState, profile: SourceProfile, now: Dayjs): boolean => {
    const silenceStartedAt = silenceStartOf(state);
    if (silenceStartedAt === undefined || state.listen !== undefined) {
        return false;
    }
    const silentSeconds = secondsBetween(silenceStartedAt, now);
    // inferred Sources (WebScrobbler) send nothing while paused. Keep the player so a resume continues the same listen
    // instead of a new player starting a second, fully credited playthrough
    const previous = state.previousListen;
    if (state.activity === 'paused' && previous?.basis === 'inferred' && previous.endReason === 'orphaned') {
        return silentSeconds >= Math.max(profile.orphanedAfter * 2, PAUSED_INFERRED_RESUMABLE_FOR);
    }
    return silentSeconds >= profile.orphanedAfter * 2;
}
