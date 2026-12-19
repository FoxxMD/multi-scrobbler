/**
 * Zod schemas, and the types derived from them, for the listen tracker.
 *
 * The listen tracker (src/backend/sources/PlayerTracker) turns the stream of updates a Source reports about a player
 * into *listens*: "this track was played from here to here, for this many seconds". MemorySource uses finished listens
 * to discover (scrobble) Plays.
 *
 * These live in core, not backend, because a *replay* of the tracker's decisions is persisted with each discovered Play
 * as debug data (the `playerReplay` PlayEvent). The replay is plain JSON so it can be:
 *
 * * re-run step by step in backend tests (a user's debug data becomes a test fixture)
 * * decoded by the web UI (a timeline of what the player looked like, rendered with ChakraPlayer, plus what MS decided at each step)
 *
 * Like PlaySchema.ts, dates use the `zDayjs` codec so one schema describes both shapes:
 * `z.output<>` = backend shape (Dayjs), `z.input<>` = JSON shape (ISO8601 strings).
 * */
import type { Merge } from "ts-essentials";
import * as z from "zod";
import { playObjectInternalSchema, sourcePlayerSchema, zDayjs, type PlayObject } from "./PlaySchema.ts";

/**
 * What the player is doing, as far as MS can tell.
 *
 * * `playing` - the track is progressing
 * * `paused` - the track is not progressing but is still loaded (reported paused, or position stopped moving)
 * * `stopped` - the player reported it stopped, or a track ended and nothing followed it
 * * `unknown` - not enough information yet (first update without a reported status)
 *
 * This is independent of whether the Source is still talking to us, see `playerLinkSchema`.
 * */
export const playerActivitySchema = z.enum(['playing', 'paused', 'stopped', 'unknown']);
export type PlayerActivity = z.infer<typeof playerActivitySchema>;

/**
 * Whether the Source is still reporting on this player.
 *
 * * `fresh` - updates are arriving as expected
 * * `stale` - no update for longer than the profile's `staleAfter`. Provisional: an open listen is kept and continued if the player comes back
 * * `orphaned` - no update for longer than the profile's `orphanedAfter`. The open listen is closed. The player is deleted later
 * */
export const playerLinkSchema = z.enum(['fresh', 'stale', 'orphaned']);
export type PlayerLink = z.infer<typeof playerLinkSchema>;

/** A moment in time paired with where the track was at that moment */
export const trackerPointSchema = z.object({
    /** Wall-clock time, always from MS's clock (or the time a test/replay says it is) */
    at: zDayjs,
    /** Position in the track, in seconds. Undefined when the Source does not report positions */
    position: z.number().optional(),
});
export type TrackerPoint = z.output<typeof trackerPointSchema>;

/**
 * How MS knows about a segment of playback
 *
 * * `observed` - both ends were reported by the Source
 * * `interpolated` - MS filled in time it did not see, using the real-time prediction (IE the end of a track that finished between two updates)
 * * `inferred` - created from a single event, with no progress reports at all (inferred progress, see SourceProfile.inference)
 * */
export const segmentBasisSchema = z.enum(['observed', 'interpolated', 'inferred']);

/**
 * A stretch of continuous playback that counts toward a listen. Serialized to the Play as `data.listenRanges`.
 *
 * The listened duration of a segment is `end.position - start.position` when both positions exist, otherwise the time between `start.at` and `end.at`.
 * */
export const segmentSchema = z.object({
    start: trackerPointSchema,
    end: trackerPointSchema,
    basis: segmentBasisSchema,
});
export type Segment = z.output<typeof segmentSchema>;

/**
 * Why a listen began
 *
 * * `new` - first time this track was seen, or the track changed
 * * `loop` - the track reached its end and started over (repeat-one, or a single track playlist on repeat)
 * * `replay` - the track had ended (player sitting at the end, not playing) and was played again
 * * `restart` - the player went back to the start while the track was playing and the previous listen already counted (passed the scrobble threshold)
 * * `seekBack` - the player was seeked backwards into the first part of the track and the previous listen already counted
 * * `inferred` - created from a single event by inferred progress
 * */
export const listenStartReasonSchema = z.enum(['new', 'loop', 'replay', 'restart', 'seekBack', 'inferred']);
export type ListenStartReason = z.infer<typeof listenStartReasonSchema>;

/**
 * Why a listen ended
 *
 * * `trackChange` - the player moved to a different track
 * * `loop`, `replay`, `restart`, `seekBack` - the same track started a new listen, see listenStartReasonSchema
 * * `stopped` - the player reported it stopped
 * * `orphaned` - the Source stopped reporting on the player for longer than `orphanedAfter`
 * * `expectedEnd` - an inferred listen reached the end of the track
 * * `superseded` - an inferred listen was replaced by an event for another track before it reached its end
 * */
export const listenEndReasonSchema = z.enum(['trackChange', 'loop', 'replay', 'restart', 'seekBack', 'stopped', 'orphaned', 'expectedEnd', 'superseded']);
export type ListenEndReason = z.infer<typeof listenEndReasonSchema>;

/** One playthrough of one track. A listen that passes the scrobble threshold becomes a discovered Play */
export const listenSchema = z.object({
    /** Increases by one for every listen a tracker opens. With `TrackerState.tracker` it uniquely identifies the listen (see PlayMeta.listen) */
    seq: z.int(),
    /** The track, as first reported for this listen */
    play: playObjectInternalSchema,
    /**
     * Best estimate of when this playthrough actually started.
     *
     * For positional Sources this is back-dated by the first reported position (first seen at 12:00:30 at position 30s = started 12:00:00),
     * so it is accurate even if MS joined in the middle of the track. Becomes the Play's `playDate`.
     * */
    startedAt: zDayjs,
    /** Playback that counts toward this listen, in order */
    segments: segmentSchema.array(),
    startReason: listenStartReasonSchema,
    /** The previous listen of this tracker was the same track. Becomes the Play's `data.repeat` */
    repeat: z.boolean(),
    /** `inferred` when the listen came from inferred progress (no real progress reports), otherwise `observed` */
    basis: z.enum(['observed', 'inferred']),
    /** Inferred listens only: when the track should end if it plays through without pausing */
    expectedEndAt: zDayjs.optional(),
    /** Set when the listen is closed */
    endReason: listenEndReasonSchema.optional(),
    /** Set when the listen is closed: when playback of this listen ended */
    endedAt: zDayjs.optional(),
    /**
     * The listen was already handed to MemorySource for discovery while it was still open.
     * This happens when the player goes stale with a listen that already passes the scrobble threshold.
     * An emitted listen is never handed over again, even if the player comes back and it continues.
     * */
    emitted: z.boolean(),
});
export type Listen = Merge<z.output<typeof listenSchema>, {play: PlayObject}>;

/**
 * The last trusted point of the real-time position model.
 *
 * While the player is playing, its position at any later time is predicted as `position + (now - at)`.
 * Every new update is compared against that prediction to decide what happened (see explain.ts).
 * */
export const trackerAnchorSchema = trackerPointSchema.extend({
    /** What the player was doing at the anchor. A paused anchor predicts no movement */
    activity: playerActivitySchema,
});
export type TrackerAnchor = z.output<typeof trackerAnchorSchema>;

/** Everything the tracker knows about one player. Only ever replaced as a whole by `step()`, never mutated */
export const trackerStateSchema = z.object({
    /** Unique ID of this tracker instance (platform ID + creation time). Listens from different trackers are never assumed to be the same listen */
    tracker: z.string(),
    /** The listen that is currently open, if any */
    listen: listenSchema.optional(),
    /** The most recently closed listen. Used to flag repeats */
    previousListen: listenSchema.optional(),
    /** Last trusted point of the position model. Undefined before the first update and after a listen is closed without a successor */
    anchor: trackerAnchorSchema.optional(),
    /** What MS thinks the player is doing */
    activity: playerActivitySchema,
    /** The status the Source last reported, as-is */
    reportedStatus: z.enum(['playing', 'paused', 'stopped', 'unknown']),
    link: playerLinkSchema,
    /** When the last update was received. Liveness (stale/orphaned) is measured from here */
    lastObservedAt: zDayjs.optional(),
    /** The `seq` the next opened listen gets */
    nextSeq: z.int(),
});
export type TrackerState = Merge<z.output<typeof trackerStateSchema>, {listen?: Listen, previousListen?: Listen}>;

/**
 * How a Source reports its players. This is data, not code, so every Source uses the same tracker.
 * MemorySource builds one from the Source class defaults, the Source's polling config, and the user's config.
 * */
export const sourceProfileSchema = z.object({
    /**
     * How the Source reports track position
     *
     * * `precise` - accurate positions on (almost) every update. Spotify, MPD, MPRIS...
     * * `coarse` - positions exist but lag or jump. Plex. Time listened is counted from wall-clock time and positions are only used to detect seeks/loops
     * * `inferred` - no positions. The tracker creates them from events (inferred progress) and reports them to the API
     * * `none` - no positions. Time listened is counted from reported status and wall-clock time
     * */
    position: z.enum(['precise', 'coarse', 'inferred', 'none']),
    /**
     * Seconds a reported position may differ from the real-time prediction and still count as "continued playing normally".
     * The tracker adds 2% of the time elapsed between updates on top of this (see explain.ts).
     * */
    positionTolerance: z.number(),
    /** Seconds without an update before the player is `stale` */
    staleAfter: z.number(),
    /** Seconds without an update before the player is `orphaned`. The player is deleted after twice this long */
    orphanedAfter: z.number(),
    /** false = the player only mirrors "Now Playing" for display and its listens are never discovered */
    scrobbles: z.boolean(),
    /**
     * Inferred progress, for Sources that only send events ("now playing", "scrobbled") and never report progress.
     *
     * When set, each event creates a listen that is assumed to play from its estimated start to the end of the track,
     * unless another event replaces it first.
     * */
    inference: z.object({
        /**
         * How far into the track (0 to 1) the Source sends its "scrobble" event, used to estimate when the track started
         * when the event has no timestamp of its own. IE 0.5 = the event arrives halfway through the track.
         * "Now playing" events are always assumed to be sent when the track starts (0).
         * */
        scrobbleOffset: z.number().min(0).max(1),
        /** Track length, in seconds, to assume when the event does not include one */
        defaultDuration: z.number().optional(),
    }).optional(),
});
export type SourceProfile = z.output<typeof sourceProfileSchema>;

/**
 * One update from a Source about a player, as the tracker sees it.
 * Built from the Source's PlayerStateData by `toObservation()` (backend).
 * */
export const observationSchema = z.object({
    /** When the update was received (MS clock). All tracker timing compares these */
    at: zDayjs,
    /** The track the player has loaded. Undefined when the player has nothing loaded */
    play: playObjectInternalSchema.optional(),
    /** The status the Source reported. Undefined when the Source does not report one */
    status: z.enum(['playing', 'paused', 'stopped', 'unknown']).optional(),
    /** Reported position in the track, in seconds. Always undefined when the profile's `position` is `none` */
    position: z.number().optional(),
    /** Inferred progress only: whether this update is a "now playing" event or a "scrobble" event */
    event: z.enum(['nowPlaying', 'scrobble']).optional(),
});
export type Observation = Merge<z.output<typeof observationSchema>, {play?: PlayObject}>;

/** The scrobble thresholds the tracker used, so a replay makes the same restart/stale decisions */
export const replayThresholdsSchema = z.object({
    duration: z.number().nullable().optional(),
    percent: z.number().nullable().optional(),
});

/** An observation inside a replay. The track is stored once in `PlayerReplay.plays` and referenced by index to keep replays small */
export const replayObservationSchema = observationSchema.omit({play: true}).extend({
    /** Index into `PlayerReplay.plays` */
    playIndex: z.int().optional(),
});

/** What was fed to the tracker for one step: an update from the Source, or a timer tick at `at` */
export const replayInputSchema = z.discriminatedUnion('kind', [
    z.object({kind: z.literal('observation'), observation: replayObservationSchema}),
    z.object({kind: z.literal('tick'), at: zDayjs}),
]);

/**
 * One step of the tracker: what it was given, what it decided, and what the player looked like afterwards.
 *
 * `player` is the same shape the API returns for a player (minus the Play, which is `plays[playIndex]`),
 * so the web UI can render any step with ChakraPlayer and scrub through the timeline.
 * */
export const replayEntrySchema = z.object({
    input: replayInputSchema,
    /** Human-readable explanation of each decision made in this step, in order. Empty when nothing notable happened */
    notes: z.string().array(),
    /** The player's API state after this step */
    player: sourcePlayerSchema.omit({play: true}).extend({
        /** Index into `PlayerReplay.plays` of the player's current track */
        playIndex: z.int().optional(),
    }),
});

/**
 * Everything needed to re-run, or display, the tracker steps that produced one discovered Play.
 *
 * Covers the listen that became the Play, preceded by a few steps of whatever came before it so the decision
 * that started this listen (track change, loop, restart...) is included. Persisted as the `playerReplay` PlayEvent and removed by the
 * `playerReplayAfter` retention policy (default 1 day).
 * */
export const playerReplaySchema = z.object({
    /** Bumped when the replay shape or tracker semantics change so old replays can be recognized */
    version: z.literal(1),
    /** `seq` of the listen that became the Play */
    listenSeq: z.int(),
    profile: sourceProfileSchema,
    scrobbleThresholds: replayThresholdsSchema,
    /** Tracker state before the first entry. Replaying `entries` from here reproduces the decisions */
    stateBefore: trackerStateSchema,
    /** Distinct tracks referenced by entries (`playIndex`), without their `original` source data */
    plays: playObjectInternalSchema.array(),
    entries: replayEntrySchema.array(),
    /** Index of the first entry that belongs to the listen. Earlier entries are context from before it. Absent in older replays: all entries belong */
    listenStartIndex: z.int().optional(),
    /** true when older entries were dropped to keep the replay small. `stateBefore` still matches the first kept entry */
    truncated: z.boolean().optional(),
});
/** Replay in its persisted JSON shape (ISO8601 string dates) */
export type PlayerReplayJson = z.input<typeof playerReplaySchema>;
/** Replay with Dayjs dates */
export type PlayerReplay = z.output<typeof playerReplaySchema>;
