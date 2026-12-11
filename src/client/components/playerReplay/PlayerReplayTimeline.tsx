import { Alert, Badge, HStack, Stack, Text } from "@chakra-ui/react";
import { useMemo, useState } from "react";
import type { PlayerReplayJson } from "../../../core/PlayerTrackerSchema";
import { ChakraClip } from "../ChakraClipboard";
import { ChakraPlayer } from "../chakraPlayer/Player";
import { TextMuted } from "../TextMuted";
import { ReplayEntryTimeline } from "./ReplayEntryTimeline";
import { ReplayScrubber } from "./ReplayScrubber";
import { buildReplayModel, entryAt, playerAt } from "./replayModel";

export interface PlayerReplayTimelineProps {
    replay: PlayerReplayJson
}

/**
 * Shows what the listen tracker saw and decided for a Play: scrub through time and see the player as it was
 * (with what MS thought it was doing), or read the steps and click one to jump to it.
 * */
export const PlayerReplayTimeline = (props: PlayerReplayTimelineProps) => {
    const {replay} = props;
    const model = useMemo(() => buildReplayModel(replay), [replay]);
    // start on the listen's first step, skipping context steps from before it
    const startOffset = model.entries.find(x => !x.beforeListen)?.offsetSeconds ?? 0;
    const [offsetSeconds, setOffsetSeconds] = useState(startOffset);

    if (model.entries.length === 0) {
        return <TextMuted>This replay has no steps.</TextMuted>;
    }

    const active = entryAt(model, offsetSeconds);
    const {profile} = replay;

    return (
        <Stack gap="4">
            {replay.truncated ? <Alert.Root status="info" size="sm"><Alert.Indicator /><Alert.Title>Older steps were dropped to keep this replay small, so it starts partway through.</Alert.Title></Alert.Root> : null}
            <HStack gap="2" wrap="wrap">
                <Badge>{profile.position === 'none' ? 'No positions reported' : `Positions: ${profile.position}`}</Badge>
                <Badge>Stale after {profile.staleAfter}s</Badge>
                <Badge>Orphaned after {profile.orphanedAfter}s</Badge>
                <TextMuted>Listen #{replay.listenSeq}</TextMuted>
                <ChakraClip value={replay} aria-label="Copy replay data" />
            </HStack>
            <ChakraPlayer frozen data={playerAt(model, offsetSeconds)} />
            <ReplayScrubber model={model} offsetSeconds={offsetSeconds} onChange={setOffsetSeconds} />
            <Text textStyle="xs" color="fg.muted">
                {Math.round(offsetSeconds)}s of {Math.round(model.totalSeconds)}s. Green marks are where listened time reached a scrobble threshold, listed in the steps below.{model.entries.some(x => x.beforeListen) ? ' Purple marks are steps from before this listen began.' : ''}
            </Text>
            <ReplayEntryTimeline model={model} activeIndex={active.index} onSelect={setOffsetSeconds} />
        </Stack>
    );
}
