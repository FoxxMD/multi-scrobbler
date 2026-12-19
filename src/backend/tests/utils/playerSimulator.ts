/**
 * Simulates a real player and a Source that samples it, to test the listen tracker against known listening behavior.
 *
 * A script of user actions defines the ground truth (what is playing, where, at every second). The simulator samples
 * that truth every `interval` seconds, like a polled Source would, and feeds the samples to a PlayerTracker.
 * Running the same script at different intervals checks that the tracker's decisions don't depend on sampling rate.
 * */
import { loggerTest } from "@foxxmd/logging";
import dayjs, { type Dayjs } from "dayjs";
import { NO_DEVICE, NO_USER, type ReportedPlayerStatus } from "../../../core/Atomic.ts";
import type { PlayObject } from "../../../core/PlaySchema.ts";
import type { SourceProfile } from "../../../core/PlayerTrackerSchema.ts";
import { createSourceProfile } from "../../sources/PlayerTracker/profiles.ts";
import { PlayerTracker } from "../../sources/PlayerTracker/PlayerTracker.ts";
import type { ListenEnded, TrackerPolicy } from "../../sources/PlayerTracker/tracker.ts";

/** Something the user does, `at` seconds after the script starts */
export type UserAction =
    /** Load a track and start playing it from `position` (default 0) */
    | {at: number, action: 'play', track: PlayObject, position?: number}
    | {at: number, action: 'pause'}
    | {at: number, action: 'resume'}
    /** Jump to `position` in the current track */
    | {at: number, action: 'seek', position: number}
    /** Unload the track */
    | {at: number, action: 'stop'};

export interface SimulationOptions {
    actions: UserAction[]
    /** Seconds after the start to stop sampling */
    until: number
    /** Seconds between samples */
    interval: number
    /** What the player does when the track reaches its end: start over (repeat-one) or sit paused at the end (Spotify at the end of a playlist) */
    atEnd?: 'loop' | 'pause'
    profile?: Partial<SourceProfile>
    policy?: TrackerPolicy
    /** Time of the script's start */
    start?: Dayjs
}

interface Truth {
    track?: PlayObject
    position: number
    status: ReportedPlayerStatus
}

/** What the player is doing `time` seconds after the start of the script */
export const truthAt = (actions: UserAction[], time: number, atEnd: 'loop' | 'pause' = 'pause'): Truth => {
    let truth: Truth = {position: 0, status: 'stopped'};
    let since = 0;
    const advance = (to: number) => {
        if (truth.track === undefined || truth.status !== 'playing') {
            since = to;
            return;
        }
        const duration = truth.track.data.duration!;
        let position = truth.position + (to - since);
        if (position >= duration) {
            if (atEnd === 'loop') {
                position = position % duration;
            } else {
                position = duration;
                truth = {...truth, status: 'paused'};
            }
        }
        truth = {...truth, position};
        since = to;
    };
    for (const action of [...actions].sort((a, b) => a.at - b.at)) {
        if (action.at > time) {
            break;
        }
        advance(action.at);
        switch (action.action) {
            case 'play':
                truth = {track: action.track, position: action.position ?? 0, status: 'playing'};
                break;
            case 'pause':
                truth = {...truth, status: 'paused'};
                break;
            case 'resume':
                truth = {...truth, status: 'playing'};
                break;
            case 'seek':
                truth = {...truth, position: action.position};
                break;
            case 'stop':
                truth = {position: 0, status: 'stopped'};
                break;
        }
    }
    advance(time);
    return truth;
}

export interface SimulationResult {
    tracker: PlayerTracker
    /** Every listen handed over for discovery, in order */
    ended: ListenEnded[]
}

export const DEFAULT_SIM_POLICY: TrackerPolicy = {scrobbleThresholds: {}};

export const simulate = (options: SimulationOptions): SimulationResult => {
    const {
        actions,
        until,
        interval,
        atEnd = 'pause',
        profile = {},
        policy = DEFAULT_SIM_POLICY,
        start = dayjs('2026-01-01T12:00:00Z'),
    } = options;
    const tracker = new PlayerTracker(loggerTest, [NO_DEVICE, NO_USER], createSourceProfile({position: 'precise', ...profile}, {interval}), policy);
    const ended: ListenEnded[] = [];
    for (let time = 0; time <= until; time += interval) {
        const truth = truthAt(actions, time, atEnd);
        ended.push(...tracker.observe({
            platformId: [NO_DEVICE, NO_USER],
            play: truth.track,
            status: truth.status,
            position: truth.track === undefined ? undefined : truth.position,
        }, start.add(time, 's')));
    }
    return {tracker, ended};
}
