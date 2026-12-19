import { Box, Slider } from "@chakra-ui/react";
import type { KeyboardEvent } from "react";
import { entryAt, type ReplayEntryKind, type ReplayEntryView, type ReplayModel } from "./replayModel";

export const entryKindColor: Record<ReplayEntryKind, string> = {
    tick: 'gray.emphasized',
    update: 'blue.solid',
    decision: 'orange.solid',
};

/** Steps from before the replay's listen began (the previous track) are all one color, so the Play's own steps stand out */
export const entryColor = (entry: Pick<ReplayEntryView, 'kind' | 'beforeListen'>) => entry.beforeListen ? 'purple.muted' : entryKindColor[entry.kind];

/**
 * Chakra places a marker's top edge at (track center - half a marker dot). The ticks are taller than a dot and of different heights,
 * so each is pulled back by half its own height to sit centered on the track
 * */
const centeredOnTrack = {mt: "calc(var(--slider-marker-size) / 2)", translate: "0 -50%"} as const;

export interface ReplayScrubberProps {
    model: ReplayModel
    /** Seconds since the first entry */
    offsetSeconds: number
    onChange: (offsetSeconds: number) => void
}

/**
 * Scrubs through the replay on a real-time axis. Every entry is a tick on the track (blue: the Source reported, orange: the tracker made a decision,
 * gray: time passed, purple: before this listen began) and the scrobble thresholds are green flags where the listened time reached them.
 * */
export const ReplayScrubber = (props: ReplayScrubberProps) => {
    const {model, offsetSeconds, onChange} = props;

    // The slider's own arrow-key step is a fixed amount of time, which would skip over entries or sit between them. Step entry to entry instead
    const stepEntries = (e: KeyboardEvent) => {
        const direction = e.key === 'ArrowRight' || e.key === 'ArrowUp' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowDown' ? -1 : 0;
        if (direction === 0) {
            return;
        }
        e.preventDefault();
        e.stopPropagation();
        const current = entryAt(model, offsetSeconds).index;
        // a scrubber sitting between entries (after a drag) moves forward to the next one, not past it
        const onEntry = model.entries[current].offsetSeconds === offsetSeconds;
        const target = direction === 1 ? current + 1 : (onEntry ? current - 1 : current);
        const entry = model.entries[Math.min(model.entries.length - 1, Math.max(0, target))];
        onChange(entry.offsetSeconds);
    }

    return (
        <Box onKeyDownCapture={stepEntries}>
            <Slider.Root
                // a replay with one entry has no length: the slider needs a range
                max={Math.max(model.totalSeconds, 1)}
                step={0.1}
                value={[offsetSeconds]}
                onValueChange={(e) => onChange(e.value[0])}
                colorPalette="blue"
                mb="6"
                aria-label={['Replay position']}
            >
                <Slider.Control>
                    <Slider.Track>
                        <Slider.Range />
                    </Slider.Track>
                    <Slider.Thumbs />
                    <Slider.MarkerGroup>
                        {model.entries.map(entry => (
                            <Slider.Marker key={`entry-${entry.index}`} value={entry.offsetSeconds}>
                                <Box title={entry.title} w="2px" h="2" bg={entryColor(entry)} {...centeredOnTrack} />
                            </Slider.Marker>
                        ))}
                        {model.markers.map((marker, i) => (
                            <Slider.Marker key={`threshold-${i}`} value={marker.offsetSeconds}>
                                <Box title={`Scrobble threshold reached: ${marker.label}`} w="2px" h="4" bg="green.solid" {...centeredOnTrack} />
                            </Slider.Marker>
                        ))}
                    </Slider.MarkerGroup>
                </Slider.Control>
            </Slider.Root>
        </Box>
    );
}
