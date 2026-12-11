/**
 * Building a SourceProfile for a Source, and turning a Source's player data into tracker Observations.
 * */
import type { Logger } from "@foxxmd/logging";
import type { Dayjs } from "dayjs";
import { SOURCE_SOT, type SOURCE_SOT_TYPES } from "../../../core/Atomic.ts";
import type { Observation, SourceProfile } from "../../../core/PlayerTrackerSchema.ts";
import type { PlayerStateDataMaybePlay } from "../../common/infrastructure/Atomic.ts";
import type { PollingOptions } from "../../common/infrastructure/config/common.ts";

/** Default seconds a precise position may differ from the real-time prediction */
export const DEFAULT_POSITION_TOLERANCE = 3;

/**
 * Track length, in seconds, assumed for an event without a duration. Keeps the player (and an inferred listen) alive for a
 * typical track instead of going stale after `staleAfter`. Only the inferred end uses it, not scrobble thresholds
 * */
export const DEFAULT_INFERRED_DURATION = 240;

/** Profile settings shared by Sources that only mirror "Now Playing" (Last.fm/ListenBrainz polling and endpoints, WebScrobbler) */
export const NOW_PLAYING_PROFILE: Partial<SourceProfile> = {
    scrobbles: false,
    position: 'none',
    // "now playing" events are sent at track start. Used to keep the player alive until the track should have ended
    inference: {scrobbleOffset: 0.5, defaultDuration: DEFAULT_INFERRED_DURATION},
};

/**
 * Profile for a Source that only sends "now playing"/"scrobble" events (WebScrobbler, Listenbrainz/Last.fm endpoints).
 *
 * Mirrors Now Playing only, unless the user enabled `inferProgress`: then the tracker creates progress from the events,
 * reports a position, and its listens are discovered (gated by scrobble thresholds) instead of every scrobble event.
 * */
export const eventSourceProfile = (data: {inferProgress?: boolean, inferProgressOffset?: number} = {}): Partial<SourceProfile> => {
    if (data.inferProgress !== true) {
        return NOW_PLAYING_PROFILE;
    }
    return {scrobbles: true, position: 'inferred', inference: {scrobbleOffset: data.inferProgressOffset ?? 0.5, defaultDuration: DEFAULT_INFERRED_DURATION}};
}

/**
 * Seconds without an update before a player is stale/orphaned, from the Source's polling config.
 *
 * Users can set `staleAfter`/`orphanedAfter` directly. Otherwise they are multiples of the polling interval.
 * */
export const playerLivenessFromConfig = (pollingOpts: Partial<PollingOptions> = {}, sot: SOURCE_SOT_TYPES = SOURCE_SOT.PLAYER, logger?: Logger): Pick<SourceProfile, 'staleAfter' | 'orphanedAfter'> => {
    const {
        interval = 30,
        maxInterval = 60,
        staleAfter,
        orphanedAfter
    } = pollingOpts;

    // if this player is not the source of truth we don't care about waiting around to see if the state comes back
    // in fact, we probably want to get rid of it as fast as possible since its superficial and more of an ephemeral "Now Playing" status than something we are actually tracking
    const stale = staleAfter ?? (sot === SOURCE_SOT.PLAYER ? interval * 3 : interval);
    let orphaned = orphanedAfter ?? (sot === SOURCE_SOT.PLAYER ? interval * 5 : maxInterval);
    if (orphaned < stale) {
        orphaned = stale;
        logger?.warn(`'orphanedAfter' (${orphanedAfter}s) was less than 'staleAfter' (${stale}s) which is not allowed! 'orphanedAfter' has been set to equal 'staleAfter'`);
    }
    return {staleAfter: stale, orphanedAfter: orphaned};
}

/** A complete profile: defaults, then the Source's liveness config, then the Source class's own settings */
export const createSourceProfile = (overrides: Partial<SourceProfile>, pollingOpts?: Partial<PollingOptions>, sot?: SOURCE_SOT_TYPES, logger?: Logger): SourceProfile => ({
    position: 'none',
    positionTolerance: DEFAULT_POSITION_TOLERANCE,
    scrobbles: true,
    ...playerLivenessFromConfig(pollingOpts, sot, logger),
    ...overrides,
});

/**
 * Convert a Source's player data to an Observation.
 *
 * * `at` is when the update was received (`reportedTS` in tests/replays). Source timestamps are not used for timing: none of them reliably mean "playback was here at this time"
 * * the position falls back to the play's `trackProgressPosition` and is dropped entirely if the profile says the Source has no positions
 * * for inferred progress, a play flagged `nowPlaying: false` is a "scrobble" event, anything else is "now playing"
 * */
export const toObservation = (data: PlayerStateDataMaybePlay, profile: SourceProfile, at: Dayjs): Observation => {
    const reportsPositions = profile.position === 'precise' || profile.position === 'coarse';
    const position = reportsPositions ? (data.position ?? data.play?.meta.trackProgressPosition) : undefined;
    return {
        at,
        play: data.play,
        status: data.status === 'unknown' ? undefined : data.status,
        position,
        event: profile.inference !== undefined && data.play !== undefined ? (data.play.meta.nowPlaying === false ? 'scrobble' : 'nowPlaying') : undefined,
    };
}
