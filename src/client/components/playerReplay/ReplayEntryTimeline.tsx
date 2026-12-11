import { Box, Icon, Stack, Text, Timeline } from "@chakra-ui/react";
import { useEffect, useRef } from "react";
import { LuClock, LuFlag, LuRadio, LuSplit } from "react-icons/lu";
import { TextMuted } from "../TextMuted";
import { entryColor } from "./ReplayScrubber";
import type { ReplayEntryKind, ReplayModel } from "./replayModel";

const entryIcons: Record<ReplayEntryKind, typeof LuClock> = {
    tick: LuClock,
    update: LuRadio,
    decision: LuSplit,
};

const formatGap = (seconds: number) => seconds >= 120 ? `${Math.round(seconds / 60)} min` : `${Math.round(seconds)}s`;

export interface ReplayEntryTimelineProps {
    model: ReplayModel
    /** The entry the scrubber is on */
    activeIndex: number
    /** Called with an entry's time when it is clicked */
    onSelect: (offsetSeconds: number) => void
}

/** What happened at each step: what the tracker was given, and what it decided. The entry under the scrubber is highlighted */
export const ReplayEntryTimeline = (props: ReplayEntryTimelineProps) => {
    const {model, activeIndex, onSelect} = props;
    const container = useRef<HTMLDivElement>(null);

    // scroll the list itself, not the page (scrollIntoView would move the page while scrubbing)
    useEffect(() => {
        const list = container.current;
        const item = list?.querySelector<HTMLElement>(`[data-entry="${activeIndex}"]`);
        if (list === null || list === undefined || item === null || item === undefined) {
            return;
        }
        if (item.offsetTop < list.scrollTop) {
            list.scrollTop = item.offsetTop;
        } else if (item.offsetTop + item.offsetHeight > list.scrollTop + list.clientHeight) {
            list.scrollTop = item.offsetTop + item.offsetHeight - list.clientHeight;
        }
    }, [activeIndex]);

    return (
        <Box ref={container} position="relative" maxH="96" overflowY="auto" pr="2">
            <Timeline.Root size="md">
                {model.entries.map(entry => {
                    const thresholds = model.markers.filter(marker => marker.afterEntryIndex === entry.index);
                    const active = entry.index === activeIndex;
                    const item = (
                        <Timeline.Item key={entry.index} data-entry={entry.index} onClick={() => onSelect(entry.offsetSeconds)} cursor="pointer" opacity={entry.beforeListen && !active ? 0.7 : undefined}>
                            <Timeline.Connector>
                                <Timeline.Separator />
                                <Timeline.Indicator bg={active || entry.beforeListen ? entryColor(entry) : undefined}>
                                    <Icon as={entryIcons[entry.kind]} />
                                </Timeline.Indicator>
                            </Timeline.Connector>
                            <Timeline.Content bg={active ? 'bg.emphasized' : undefined} rounded="md" px="2" py="1" mb="1">
                                {entry.gapSeconds !== undefined && entry.gapSeconds > 0 ? <TextMuted>{formatGap(entry.gapSeconds)} later</TextMuted> : null}
                                <Timeline.Title textStyle="sm">{entry.beforeListen ? <Text as="span" color="purple.fg">Before this listen · </Text> : null}{entry.title}</Timeline.Title>
                                {entry.notes.length > 0
                                    ? <Stack gap="0">{entry.notes.map((note, i) => <Text key={i} textStyle="sm" color="fg.muted">{note}</Text>)}</Stack>
                                    : null}
                            </Timeline.Content>
                        </Timeline.Item>
                    );
                    return [item, ...thresholds.map(marker => (
                        <Timeline.Item key={`threshold-${marker.kind}-${entry.index}`} data-threshold={marker.kind} onClick={() => onSelect(marker.offsetSeconds)} cursor="pointer">
                            <Timeline.Connector>
                                <Timeline.Separator />
                                <Timeline.Indicator bg="green.solid">
                                    <Icon as={LuFlag} />
                                </Timeline.Indicator>
                            </Timeline.Connector>
                            <Timeline.Content px="2" py="1" mb="1">
                                <Timeline.Title textStyle="sm" color="green.fg">{marker.label}</Timeline.Title>
                            </Timeline.Content>
                        </Timeline.Item>
                    ))];
                })}
            </Timeline.Root>
        </Box>
    );
}
