/**
 * Turns a persisted tracker replay (`PlayerReplayJson`, the `playerReplay` PlayEvent's data) into what the replay UI draws:
 * entries placed on a wall-clock axis, scrobble threshold markers, and the player state at any point on that axis.
 *
 * Nothing here re-runs the tracker (it is backend code). Each entry already holds the player's API state after that step,
 * so showing "the player at time X" is the nearest earlier entry plus the playback that continued since.
 * */
import dayjs from "dayjs";
import type { SourcePlayerJson } from "../../../core/PlaySchema.ts";
import { playerReplaySchema, type PlayerReplayJson } from "../../../core/PlayerTrackerSchema.ts";

// The client can't import the backend's defaults (backend/common/infrastructure/Atomic.ts). Keep in sync with them.
const DEFAULT_DURATION_THRESHOLD = 240;
const DEFAULT_PERCENT_THRESHOLD = 50;

/** `tick`: time passed with no update. `update`: the Source reported. `decision`: the tracker noted something (new listen, seek, loop...) */
export type ReplayEntryKind = 'tick' | 'update' | 'decision';

export interface ReplayEntryView {
    index: number
    /** Seconds since the first entry */
    offsetSeconds: number
    at: string
    kind: ReplayEntryKind
    /** The step happened before the replay's listen began: context for how it started, not part of it */
    beforeListen: boolean
    /** One-line description of what the tracker was given */
    title: string
    /** What the tracker decided, in order */
    notes: string[]
    /** Seconds since the previous entry. Undefined for the first */
    gapSeconds?: number
    player: PlayerReplayJson['entries'][number]['player']
}

export interface ThresholdMarker {
    offsetSeconds: number
    kind: 'duration' | 'percent'
    /** What was reached, e.g. "Duration threshold reached: 240s listened" */
    label: string
    /** The marker sits between this entry and the next one */
    afterEntryIndex: number
}

export interface ReplayModel {
    replay: PlayerReplayJson
    entries: ReplayEntryView[]
    markers: ThresholdMarker[]
    /** Seconds from the first to the last entry */
    totalSeconds: number
}

const round = (n: number) => Math.round(n * 10) / 10;

const entryTime = (input: PlayerReplayJson['entries'][number]['input']) => dayjs(input.kind === 'tick' ? input.at : input.observation.at);

const titleFor = (input: PlayerReplayJson['entries'][number]['input'], replay: PlayerReplayJson): string => {
    if (input.kind === 'tick') {
        return 'Time passed with no update';
    }
    const {status, position, event, playIndex: observedIndex} = input.observation;
    const track = observedIndex === undefined ? undefined : replay.plays[observedIndex]?.data.track?.name;
    const parts = [
        event === 'scrobble' ? 'Scrobble event' : event === 'nowPlaying' ? 'Now playing event' : 'Update',
        track === undefined ? 'nothing loaded' : `"${track}"`,
        status,
        position === undefined ? undefined : `at ${round(position)}s`,
    ];
    return parts.filter(x => x !== undefined).join(' · ');
}

/**
 * Accepts the replay itself, the `playerReplay` PlayEvent, or a whole Play (its `meta.playerReplay`) / Play activity (its `events`),
 * as an object or JSON text. Throws if it is not a valid replay
 * */
export const parseReplay = (raw: unknown): PlayerReplayJson => {
    let value = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (value !== null && typeof value === 'object') {
        if ('eventName' in value && 'data' in value) {
            value = value.data;
        } else if ('meta' in value && (value.meta as {playerReplay?: unknown} | null)?.playerReplay !== undefined) {
            value = (value.meta as {playerReplay: unknown}).playerReplay;
        } else if ('events' in value && Array.isArray(value.events)) {
            value = (value.events as {eventName?: string, data?: unknown}[]).find(x => x?.eventName === 'playerReplay')?.data ?? value;
        }
    }
    // validate only: the UI works with the JSON shape (ISO strings), which is what ChakraPlayer expects
    playerReplaySchema.decode(value as PlayerReplayJson);
    return value as PlayerReplayJson;
}

export const buildReplayModel = (replay: PlayerReplayJson): ReplayModel => {
    const times = replay.entries.map(x => entryTime(x.input));
    const first = times[0];
    const entries: ReplayEntryView[] = replay.entries.map((entry, index) => ({
        index,
        offsetSeconds: first === undefined ? 0 : times[index].diff(first, 'ms') / 1000,
        at: times[index].toISOString(),
        beforeListen: index < (replay.listenStartIndex ?? 0),
        kind: entry.input.kind === 'tick' ? 'tick' : entry.notes.length > 0 ? 'decision' : 'update',
        title: titleFor(entry.input, replay),
        notes: entry.notes,
        gapSeconds: index === 0 ? undefined : times[index].diff(times[index - 1], 'ms') / 1000,
        player: entry.player,
    }));

    return {
        replay,
        entries,
        markers: thresholdMarkers(replay, entries),
        totalSeconds: entries.at(-1)?.offsetSeconds ?? 0,
    };
}

/**
 * Where the listened time reaches a scrobble threshold, which is usually between two entries.
 * A listen that never reaches a threshold has no marker for it
 * */
const thresholdMarkers = (replay: PlayerReplayJson, entries: ReplayEntryView[]): ThresholdMarker[] => {
    const {duration = DEFAULT_DURATION_THRESHOLD, percent = DEFAULT_PERCENT_THRESHOLD} = replay.scrobbleThresholds;
    const markers: ThresholdMarker[] = [];
    for (let i = 1; i < entries.length; i++) {
        const before = entries[i - 1];
        const after = entries[i];
        // steps from before the listen are the previous track's: its thresholds aren't this Play's
        if (after.beforeListen) {
            continue;
        }
        const trackDuration = replay.plays[after.player.playIndex ?? -1]?.data.duration;
        const percentSeconds = percent === null || percent === undefined || trackDuration === undefined ? undefined : trackDuration * (percent / 100);
        const thresholds: [ThresholdMarker['kind'], number | undefined, string][] = [
            ['duration', duration ?? undefined, `Duration threshold reached: ${duration}s listened`],
            ['percent', percentSeconds, `Percent threshold reached: ${percent}% of the track (${percentSeconds === undefined ? '' : round(percentSeconds)}s) listened`],
        ];
        for (const [kind, seconds, label] of thresholds) {
            // a listened time that went down is a new listen: it can't have crossed anything since the last entry
            if (seconds === undefined || after.player.listenedDuration < before.player.listenedDuration) {
                continue;
            }
            if (before.player.listenedDuration < seconds && after.player.listenedDuration >= seconds) {
                // the time credited since the last entry was the latest listening, so count back from this entry
                const offsetSeconds = after.offsetSeconds - (after.player.listenedDuration - seconds);
                markers.push({kind, label, afterEntryIndex: i - 1, offsetSeconds: Math.max(before.offsetSeconds, offsetSeconds)});
            }
        }
    }
    return markers;
}

/** The entry that describes the player at `offsetSeconds`: the last one at or before it (the first one, before the replay starts) */
export const entryAt = (model: ReplayModel, offsetSeconds: number): ReplayEntryView => {
    let found = model.entries[0];
    for (const entry of model.entries) {
        if (entry.offsetSeconds > offsetSeconds) {
            break;
        }
        found = entry;
    }
    return found;
}

/** The player as `ChakraPlayer` shows it at `offsetSeconds`, with playback since the last entry added if it was playing */
export const playerAt = (model: ReplayModel, offsetSeconds: number): SourcePlayerJson => {
    const entry = entryAt(model, offsetSeconds);
    const {playIndex, ...player} = entry.player;
    const play = playIndex === undefined ? undefined : model.replay.plays[playIndex] as SourcePlayerJson['play'];
    const elapsed = Math.max(0, offsetSeconds - entry.offsetSeconds);
    // a stale player is not known to be playing any more, so it stops advancing
    const advancing = player.status.calculated === 'playing' && elapsed > 0;
    const duration = play?.data.duration;
    const advance = (value: number) => duration === undefined ? value + elapsed : Math.min(duration, value + elapsed);
    return {
        ...player,
        play,
        position: advancing && player.position !== undefined ? advance(player.position) : player.position,
        listenedDuration: advancing ? player.listenedDuration + elapsed : player.listenedDuration,
    };
}
