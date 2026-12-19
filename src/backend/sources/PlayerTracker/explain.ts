/**
 * Classify what happened between two updates for the *same track*.
 *
 * The tracker keeps an anchor: the last trusted position, when it was seen, and whether the player was playing.
 * From the anchor it can predict where a continuously playing track should be now. Each new update is explained
 * by comparing it to that prediction, using the time that actually passed between the two updates.
 *
 * Because the explanation uses elapsed time instead of fixed "close to start/end" windows, the result does not depend on
 * how often the Source is polled or how late an update arrives.
 *
 * These functions only classify. They do not decide whether a new listen starts (that also depends on the scrobble
 * threshold, see tracker.ts) and they never touch state.
 * */

/** The anchor and the new update, for a Source that reports positions */
export interface PositionalChange {
    /** Track position at the anchor, in seconds */
    previousPosition: number
    /** The player was playing (or might have been, status unknown) at the anchor. A paused anchor predicts no movement */
    previousWasPlaying: boolean
    /** Seconds of wall-clock time between the anchor and the new update */
    elapsedSeconds: number
    /** Track position in the new update, in seconds */
    observedPosition: number
    /** Length of the track in seconds, if known */
    trackDuration?: number
    /** Seconds the reported position may differ from the prediction and still count as matching it (SourceProfile.positionTolerance) */
    baseToleranceSeconds: number
}

/**
 * What most likely happened between the anchor and the new update.
 *
 * Every kind has a `summary`: a human-readable explanation with the numbers used. It is logged and stored in the replay.
 * */
export type PositionalExplanation =
    /** Position moved forward by about as much time as passed. Normal playback */
    | {kind: 'continue', summary: string, creditSeconds: number}
    /** Position moved forward, but by less than the time that passed: the player was paused for part of it (or resumed partway) */
    | {kind: 'partial', summary: string, creditSeconds: number}
    /** Position went backwards by less than the tolerance. Reporting noise, not a seek */
    | {kind: 'jitter', summary: string}
    /** Position moved forward by more than the time that passed. The user skipped ahead */
    | {kind: 'seekForward', summary: string, creditSeconds: number}
    /** Position went backwards, but not in a way a fresh start of the track could explain. The user seeked back */
    | {kind: 'seekBack', summary: string}
    /**
     * The track was playing, would have reached its end in the time that passed, and the new position fits a playthrough
     * that started over from 0 after that. Repeat-one / looping.
     * */
    | {kind: 'loop', summary: string, creditToPreviousSeconds: number, creditToNewSeconds: number}
    /** The player was sitting at the end of the track, not playing, and has now gone back. The finished track is being played again */
    | {kind: 'replay', summary: string, creditToNewSeconds: number}
    /** Position went backwards to a point a fresh start since the anchor could have reached. The user went back to the start */
    | {kind: 'restart', summary: string, creditToPreviousSeconds: number, creditToNewSeconds: number};

const formatSeconds = (seconds: number) => `${Math.round(seconds * 10) / 10}s`;

/**
 * How far a reported position may be from a prediction and still match it.
 *
 * Grows by 2% of the elapsed time because the longer the gap between updates, the more any small clock or
 * reporting difference adds up (a player that runs 1% fast drifts 6s over 10 minutes).
 * */
export const toleranceFor = (baseToleranceSeconds: number, elapsedSeconds: number) => baseToleranceSeconds + (0.02 * Math.max(0, elapsedSeconds));

export const explainPositionalChange = (change: PositionalChange): PositionalExplanation => {
    const {
        previousPosition,
        previousWasPlaying,
        elapsedSeconds,
        observedPosition,
        trackDuration,
        baseToleranceSeconds,
    } = change;

    const tolerance = toleranceFor(baseToleranceSeconds, elapsedSeconds);

    // The furthest the track could have got if it played the whole time since the anchor
    const furthestReachablePosition = previousPosition + elapsedSeconds;
    // Where we expect the track to be: furthest reachable if it was playing, unchanged if it was paused
    const predictedPosition = previousWasPlaying ? furthestReachablePosition : previousPosition;

    const numbers = `anchor ${formatSeconds(previousPosition)} ${previousWasPlaying ? 'playing' : 'not playing'}, ${formatSeconds(elapsedSeconds)} elapsed, predicted ${formatSeconds(predictedPosition)}, observed ${formatSeconds(observedPosition)}, tolerance ${formatSeconds(tolerance)}`;

    if (observedPosition < previousPosition && observedPosition >= previousPosition - tolerance) {
        // Slightly behind the anchor. Players often report a fraction of a second less than last time
        return {kind: 'jitter', summary: `Position went back less than tolerance, ignored as reporting noise (${numbers})`};
    }

    // --- Forward (or no) movement ---

    if (previousWasPlaying && Math.abs(observedPosition - predictedPosition) <= tolerance) {
        return {kind: 'continue', creditSeconds: Math.max(0, observedPosition - previousPosition), summary: `Continued playing (${numbers})`};
    }
    if (observedPosition >= previousPosition && observedPosition <= furthestReachablePosition + tolerance) {
        // Moved forward but not as far as continuous playback would. A paused anchor that resumed lands here too
        return {kind: 'partial', creditSeconds: observedPosition - previousPosition, summary: `Played part of the elapsed time (${numbers})`};
    }
    if (observedPosition > furthestReachablePosition + tolerance) {
        // Credit the wall-clock time the player could have been playing, not the distance skipped
        const creditSeconds = previousWasPlaying ? elapsedSeconds : 0;
        return {kind: 'seekForward', creditSeconds, summary: `Seeked forward (${numbers})`};
    }
    // --- Backward movement, by more than the tolerance ---

    // A playthrough that started over from 0 after the anchor cannot be further along than the time that has passed
    const fitsFreshStart = observedPosition <= elapsedSeconds + tolerance;
    const previousWasAtEnd = trackDuration !== undefined && previousPosition >= trackDuration - tolerance;
    const couldHaveReachedEnd = trackDuration !== undefined && predictedPosition >= trackDuration - tolerance;

    if (previousWasAtEnd && !previousWasPlaying) {
        // The track had finished and the player was sitting at its end. Going back from there means playing it again
        return {
            kind: 'replay',
            creditToNewSeconds: fitsFreshStart ? observedPosition : 0,
            summary: `Track had ended and is being played again (${numbers}, duration ${formatSeconds(trackDuration)})`
        };
    }
    if (couldHaveReachedEnd && fitsFreshStart) {
        return {
            kind: 'loop',
            // the rest of the track after the anchor played out before it started over
            creditToPreviousSeconds: previousWasPlaying ? Math.max(0, trackDuration - previousPosition) : 0,
            creditToNewSeconds: observedPosition,
            summary: `Track reached its end and started over (${numbers}, duration ${formatSeconds(trackDuration)})`
        };
    }
    if (fitsFreshStart) {
        // The player kept playing from the anchor until the user went back to the start, then played `observedPosition` seconds from 0
        const playedBeforeRestart = previousWasPlaying ? Math.max(0, elapsedSeconds - observedPosition) : 0;
        const creditToPreviousSeconds = trackDuration === undefined ? playedBeforeRestart : Math.min(playedBeforeRestart, Math.max(0, trackDuration - previousPosition));
        return {
            kind: 'restart',
            creditToPreviousSeconds,
            creditToNewSeconds: observedPosition,
            summary: `Went back to the start of the track (${numbers})`
        };
    }
    return {kind: 'seekBack', summary: `Seeked backward (${numbers})`};
}

/** The anchor and the new update, for a Source that does not report positions */
export interface StatusChange {
    /** The player was playing (or status unknown) at the anchor */
    previousWasPlaying: boolean
    /** The new update says the player is playing (or does not say) */
    observedIsPlaying: boolean
    /** Seconds of wall-clock time between the anchor and the new update */
    elapsedSeconds: number
    /** Longest gap between updates that still counts as continuous reporting (SourceProfile.staleAfter). Time across a longer gap is not counted */
    longestExpectedGapSeconds: number
    /** Seconds already counted toward the current listen */
    listenedSeconds: number
    /** Length of the track in seconds, if known */
    trackDuration?: number
    /** Seconds of slack before deciding the track looped (SourceProfile.positionTolerance) */
    baseToleranceSeconds: number
}

export type StatusExplanation =
    /** Playing at both updates: the time in between counts */
    | {kind: 'played', summary: string, creditSeconds: number}
    /** Not playing at one of the updates: nothing counts (we can't know when it paused or resumed) */
    | {kind: 'notPlaying', summary: string}
    /** The updates are too far apart to know what happened in between: nothing counts */
    | {kind: 'gap', summary: string}
    /** Counting the time in between would take the listen past the end of the track: it looped. Split the time at the end of the track */
    | {kind: 'loop', summary: string, creditToPreviousSeconds: number, creditToNewSeconds: number};

export const explainStatusChange = (change: StatusChange): StatusExplanation => {
    const {
        previousWasPlaying,
        observedIsPlaying,
        elapsedSeconds,
        longestExpectedGapSeconds,
        listenedSeconds,
        trackDuration,
        baseToleranceSeconds,
    } = change;

    if (elapsedSeconds > longestExpectedGapSeconds) {
        return {kind: 'gap', summary: `${formatSeconds(elapsedSeconds)} since last update is longer than expected (${formatSeconds(longestExpectedGapSeconds)}), not counting it`};
    }
    if (!previousWasPlaying || !observedIsPlaying) {
        return {kind: 'notPlaying', summary: `Not playing at both updates, not counting ${formatSeconds(elapsedSeconds)}`};
    }

    const listenedIncludingThis = listenedSeconds + elapsedSeconds;
    if (trackDuration !== undefined) {
        // Without positions we only know how long it has played. 5% slack covers a listen that started a little before we first saw it
        const loopTolerance = Math.max(baseToleranceSeconds, trackDuration * 0.05);
        if (listenedIncludingThis > trackDuration + loopTolerance) {
            const playedPastEnd = Math.min(elapsedSeconds, listenedIncludingThis - trackDuration);
            return {
                kind: 'loop',
                creditToPreviousSeconds: elapsedSeconds - playedPastEnd,
                creditToNewSeconds: playedPastEnd,
                summary: `Played ${formatSeconds(listenedIncludingThis)} of a ${formatSeconds(trackDuration)} track, it started over`
            };
        }
    }
    return {kind: 'played', creditSeconds: elapsedSeconds, summary: `Played ${formatSeconds(elapsedSeconds)}`};
}
