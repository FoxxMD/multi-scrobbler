import { Button, Heading, Stack, Text, Textarea } from "@chakra-ui/react";
import { useState } from "react";
import type { PlayerReplayJson } from "../../../core/PlayerTrackerSchema";
import { ErrorAlert } from "../ErrorAlert";
import { TextMuted } from "../TextMuted";
import { PlayerReplayTimeline } from "./PlayerReplayTimeline";
import { parseReplay } from "./replayModel";

/** Paste the debug data of a Play (or its replay or `playerReplay` event) to see what the tracker saw and decided */
export const PlayerReplayViewer = () => {
    const [text, setText] = useState('');
    const [replay, setReplay] = useState<PlayerReplayJson | undefined>(undefined);
    // changes with every parse so a newly shown replay remounts and starts at its own first step
    const [shown, setShown] = useState(0);
    const [error, setError] = useState<Error | undefined>(undefined);

    const show = () => {
        try {
            setReplay(parseReplay(text));
            setShown(n => n + 1);
            setError(undefined);
        } catch (e) {
            setReplay(undefined);
            setError(new Error('This is not a valid player replay', {cause: e}));
        }
    }

    return (
        <Stack gap="4">
            <Heading size="lg">Player Replay</Heading>
            <Text color="fg.muted">
                Shows how multi-scrobbler followed a player and why it made its decisions. Paste the debug data of a Play (or just its Player Replay) from the Play's activity or a bug report.
            </Text>
            <Textarea
                aria-label="Player replay JSON"
                placeholder='{"version": 1, "listenSeq": 1, ...}'
                value={text}
                onChange={(e) => setText(e.target.value)}
                rows={6}
                fontFamily="mono"
                textStyle="xs"
            />
            <Button alignSelf="start" onClick={show} disabled={text.trim() === ''}>Show replay</Button>
            {error !== undefined ? <ErrorAlert error={error} /> : null}
            {replay !== undefined ? <PlayerReplayTimeline key={shown} replay={replay} /> : <TextMuted>Nothing to show yet.</TextMuted>}
        </Stack>
    );
}
