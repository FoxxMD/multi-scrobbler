/**
 * Re-run a persisted player replay (the `playerReplay` PlayEvent a discovered Play carries as debug data).
 *
 * The tracker is a pure function of its state and inputs, so feeding the recorded inputs to `step()` from the recorded
 * starting state reproduces every decision exactly. A user's debug data can be dropped into a test as a fixture and
 * the tracker changed until it makes the right decision.
 * */
import type { PlayObject } from "../../../core/PlaySchema.ts";
import { playerReplaySchema, type PlayerReplayJson, type TrackerState } from "../../../core/PlayerTrackerSchema.ts";
import { step, type StepResult, type TrackerInput } from "./tracker.ts";

export interface ReplayedStep extends StepResult {
    input: TrackerInput
    /** Notes the tracker recorded for this step when it originally ran. Differences from `notes` mean the tracker now decides differently */
    recordedNotes: string[]
}

export const replayPlayerReplay = (json: PlayerReplayJson): ReplayedStep[] => {
    const replay = playerReplaySchema.decode(json);
    const plays = replay.plays as PlayObject[];
    const context = {profile: replay.profile, policy: {scrobbleThresholds: replay.scrobbleThresholds}};

    let state = replay.stateBefore as TrackerState;
    const steps: ReplayedStep[] = [];
    for (const entry of replay.entries) {
        let input: TrackerInput;
        if (entry.input.kind === 'tick') {
            input = entry.input;
        } else {
            const {playIndex, ...observation} = entry.input.observation;
            input = {kind: 'observation', observation: {...observation, play: playIndex === undefined ? undefined : plays[playIndex]}};
        }
        const result = step(state, input, context);
        state = result.state;
        steps.push({...result, input, recordedNotes: entry.notes});
    }
    return steps;
}
