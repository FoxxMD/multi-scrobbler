import type { Collapsible } from '@chakra-ui/react';
import { Card, Text, Icon, SkeletonCircle, SkeletonText, Span, Tabs, Timeline, Tag, HStack, Stack, Separator, Wrap} from '@chakra-ui/react';
import { HiCheck } from "react-icons/hi"
import dayjs from "dayjs";
import React from "react";
import { BiWrench } from "react-icons/bi";
import { HiMiniMagnifyingGlass } from "react-icons/hi2";
import { IoMdCodeDownload } from "react-icons/io";
import { TbArrowsSplit, TbDatabaseEdit } from "react-icons/tb";
import type {PlayApiCommonDetailed} from "../../core/Api";
import { DEAD_QUEUE, QUEUE_STATUS_COMPLETED, QUEUE_STATUS_FAILED, QUEUE_STATUS_QUEUED, type ComponentType, type LifecycleStep, type ParseRecord } from "../../core/Atomic";
import type { JsonPlayObject, PlayMatchResult, ScrobbleResult } from "../../core/PlaySchema";
import { sortByNewestDate } from "../../core/PlayUtils";
import { capitalizeWords } from "../../core/StringUtils";
import { shortTodayAwareFormat } from "../utils/index";
import { activityTransformHasIssue, timelineIconProps, TimelineItemSummaryText } from "../utils/ComponentUtils";
import { ChakraCodeBlockShort } from "./CodeBlock";
import { ErrorAlert } from "./ErrorAlert";
import { MSErrorBoundary } from "./ErrorBoundary";
import { CheckIcon, ExclamationTriangleIcon, TimelineIndicatorIconQueued, XIcon } from "./icons/ChakraIcons";
import { MSCollapsible } from "./MSCollapsible";
import { PlayData } from "./play/PlayData";
import { ScrobbleActionResult } from "./ScrobbleActionResult";
import { ScrobbleMatchResult } from "./ScrobbleMatchResult";
import { TimelineErrorIcon } from "./timeline/TimelineIcon";
import { diffElement, diffElements, TransformSteps } from "./TransformSteps";
import { Muted } from "./Typography";
import { ParseDecisions, parseRecordRejection, parseRecordUsedNaive, parseStepLabel } from "./ParseDecisions";
import type { PlayEventPlayerReplay, PlayEventPlayStateChange, PlayEventQueueStateChange, PlayEventUpdatePlay } from '../../core/PlayEvent';
import { LuHistory } from 'react-icons/lu';
import { PlayerReplayTimeline } from './playerReplay/PlayerReplayTimeline';
import { FaInfo } from "react-icons/fa6";
import { patchObject } from '../../core/DataUtils';


interface ActivityTimelineProps {
    activity?: PlayApiCommonDetailed
    collapsibleOpen?: boolean,
    componentType?: ComponentType
    componentName?: string
}

const indicatorProps: Collapsible.TriggerProps = {};//{alignItems: "anchor-center"};

const TimelineLoading = () => (
        <Timeline.Root variant="subtle" size="lg">
            <Timeline.Item>
                <Timeline.Connector>
                    <Timeline.Separator />
                    <Timeline.Indicator>
                        <Icon {...timelineIconProps}>
                            <SkeletonCircle />
                        </Icon>
                    </Timeline.Indicator>
                </Timeline.Connector>
                <Timeline.Content>
                    <Timeline.Title>
                        <SkeletonText noOfLines={1} />
                    </Timeline.Title>
                    <SkeletonText noOfLines={2} />
                </Timeline.Content>
            </Timeline.Item>
        </Timeline.Root>
    )

const NewItem = (props: Pick<ActivityTimelineProps, 'collapsibleOpen' | 'componentType'> & {activity: PlayApiCommonDetailed}) => {
    const {
        activity: {
            play,
            input,
            seenAt,
        },
        collapsibleOpen,
        componentType
    } = props;
    const {
        meta: {
            source,
        } = {},
    } = play;
    const {
        play: original,
        data: ogInput
    } = input || {};

    return (
        <Timeline.Item>
            <Timeline.Connector>
                <Timeline.Separator />
                <Timeline.Indicator>
                    <Icon {...timelineIconProps}>
                        <IoMdCodeDownload />
                    </Icon>
                </Timeline.Indicator>
            </Timeline.Connector>
            <Timeline.Content>
                <Timeline.Title>
                    <MSCollapsible
                        triggerProps={indicatorProps}
                        indicator={<TimelineItemSummaryText>
                            {componentType === 'source' ? 'Discovered' : 'Recieved'} <Muted>new Play from</Muted> <Span fontWeight="medium">{capitalizeWords(source ?? 'unknown')}</Span> <Muted>at {shortTodayAwareFormat(dayjs(seenAt))}</Muted>
                        </TimelineItemSummaryText>}
                        defaultOpen={collapsibleOpen}
                        timeline
                        disableUntil="md">
                        <Card.Root bgColor="bg.muted" size="sm">
                            <Card.Body textStyle="sm">
                                <Tabs.Root size="sm" variant="outline" defaultValue="play">
                                    <Tabs.List>
                                        <Tabs.Trigger value="play">Play</Tabs.Trigger>
                                        {ogInput ? <Tabs.Trigger value="source">Source Data</Tabs.Trigger> : null}
                                    </Tabs.List>
                                    <Tabs.Content value="play">
                                        <PlayData play={original} />
                                    </Tabs.Content>
                                    {ogInput ? (<Tabs.Content value="source">
                                        <ChakraCodeBlockShort code={ogInput} />
                                    </Tabs.Content>) : null}
                                </Tabs.Root>
                            </Card.Body>
                        </Card.Root>
                    </MSCollapsible>
                </Timeline.Title>
            </Timeline.Content>
        </Timeline.Item>
    )
}

const PARSER_NAMES: Record<ParseRecord['parser'], string> = {listenbrainz: 'ListenBrainz', native: 'Native'};

const ParseItem = (props: Pick<ActivityTimelineProps, 'collapsibleOpen'> & { record: ParseRecord }) => {
    const {
        record,
        collapsibleOpen,
    } = props;
    const rejection = parseRecordRejection(record);
    let diff: React.JSX.Element | undefined;
    if (record.submitted !== undefined) {
        const res = diffElement({original: record.submitted, patch: record.patch});
        diff = res.error ?? res.diff ?? <Text>Track and artists were not changed by parsing</Text>;
    }
    let result: React.JSX.Element;
    if (parseRecordUsedNaive(record)) {
        result = rejection !== undefined
            ? <Span> <Muted>from submitted values only,</Muted> <Span color="orange.solid">reference data rejected</Span> <Muted>at</Muted> {parseStepLabel(rejection.step)}</Span>
            : <Span> <Muted>from submitted values only</Muted></Span>;
    } else if (rejection !== undefined) {
        result = <Span> <Muted>using reference data,</Muted> <Span color="orange.solid">partially rejected</Span> <Muted>at</Muted> {parseStepLabel(rejection.step)}</Span>;
    } else {
        result = <Span> <Muted>using reference data</Muted></Span>;
    }
    return (<Timeline.Item>
        <Timeline.Connector>
            <Timeline.Separator />
            <Timeline.Indicator>
                <Icon {...timelineIconProps}>
                    <TbArrowsSplit />
                </Icon>
            </Timeline.Indicator>
        </Timeline.Connector>
        <Timeline.Content>
            <Timeline.Title>
                <MSCollapsible
                    triggerProps={indicatorProps}
                    indicator={<TimelineItemSummaryText>{PARSER_NAMES[record.parser]} <Muted>parsed artists and track</Muted>{result}</TimelineItemSummaryText>}
                    unmountOnExit
                    defaultOpen={collapsibleOpen}
                    timeline>
                    <Card.Root bgColor="bg.muted" size="sm">
                        <Card.Body textStyle="sm">
                            {diff === undefined ? <ParseDecisions record={record}/> : (
                                <Tabs.Root size="sm" variant="outline" defaultValue="Decisions">
                                    <Tabs.List>
                                        <Tabs.Trigger value="Decisions">Decisions</Tabs.Trigger>
                                        <Tabs.Trigger value="Changes">Changes</Tabs.Trigger>
                                    </Tabs.List>
                                    <Tabs.Content value="Decisions"><ParseDecisions record={record}/></Tabs.Content>
                                    <Tabs.Content value="Changes">{diff}</Tabs.Content>
                                </Tabs.Root>
                            )}
                        </Card.Body>
                    </Card.Root>
                </MSCollapsible>
            </Timeline.Title>
        </Timeline.Content>
    </Timeline.Item>
    )
}

const TransformsItem = (props: Pick<ActivityTimelineProps, 'activity' | 'collapsibleOpen'> & { steps: LifecycleStep[], original: JsonPlayObject }) => {
    const {
        steps = [],
        collapsibleOpen,
        original
    } = props;
    let transformVerb: string = 'Transformed Play';

    const transformIssue = activityTransformHasIssue(steps);
    let transformResult: React.JSX.Element | undefined;
    if (transformIssue === 'error') {
        transformVerb = 'Transforming Play';
        transformResult = <Span> <Muted>resulted in</Muted> <Span color="red.solid">an error</Span></Span>;
    } else if (transformIssue === 'warn') {
        transformVerb = 'Transforming Play';
        transformResult = <Span> <Muted>resulted in</Muted> <Span color="orange.solid">warnings</Span></Span>;
    }
    return (<Timeline.Item>
        <Timeline.Connector>
            <Timeline.Separator />
            <Timeline.Indicator>
                <Icon {...timelineIconProps}>
                    <BiWrench />
                </Icon>
            </Timeline.Indicator>
        </Timeline.Connector>
        <Timeline.Content>
            <Timeline.Title>
                <MSCollapsible
                    triggerProps={indicatorProps}
                    indicator={<TimelineItemSummaryText>{transformVerb} <Muted>using configured Rules</Muted> <Muted>for</Muted> {steps[0]?.hook} {transformResult}</TimelineItemSummaryText>}
                    unmountOnExit
                    defaultOpen={collapsibleOpen}
                    timeline>
                    <Card.Root bgColor="bg.muted" size="sm">
                        <Card.Body textStyle="sm">
                            <TransformSteps steps={steps} original={original} collapsibleOpen={collapsibleOpen} />
                        </Card.Body>
                    </Card.Root>
                </MSCollapsible>
            </Timeline.Title>
        </Timeline.Content>
    </Timeline.Item>
    )
}

const PlayerReplayItem = (props: Pick<ActivityTimelineProps, 'collapsibleOpen'> & { event: PlayEventPlayerReplay<string> }) => {
    const {
        event: {data: replay},
        collapsibleOpen
    } = props;

    return (<Timeline.Item>
        <Timeline.Connector>
            <Timeline.Separator />
            <Timeline.Indicator>
                <Icon {...timelineIconProps}>
                    <LuHistory />
                </Icon>
            </Timeline.Indicator>
        </Timeline.Connector>
        <Timeline.Content>
            <Timeline.Title>
                <MSCollapsible
                    triggerProps={indicatorProps}
                    indicator={<TimelineItemSummaryText>Player Tracker <Muted>followed the player over {replay.entries.length} steps</Muted></TimelineItemSummaryText>}
                    unmountOnExit
                    defaultOpen={collapsibleOpen}
                    timeline>
                    <Card.Root bgColor="bg.muted" size="sm">
                        <Card.Body textStyle="sm">
                            <PlayerReplayTimeline replay={replay}/>
                        </Card.Body>
                    </Card.Root>
                </MSCollapsible>
            </Timeline.Title>
        </Timeline.Content>
    </Timeline.Item>
    )
}

const UpdatePlayItem = (props: Pick<ActivityTimelineProps, 'activity' | 'collapsibleOpen'> & { event: PlayEventUpdatePlay<string>, original: JsonPlayObject }) => {
    const {
        event,
        collapsibleOpen,
        original
    } = props;
    const transformVerb: string = 'Updated Play';
    
    const {patch, input, diff, error, final} = diffElement({original, patch: event.data.patch, input: event.data.input});
    let playContent: React.JSX.Element;
    if(error !== undefined) {
        playContent = error;
    } else {
        const codeContent = (
            <Stack gapY="2">
                {input}
                <MSCollapsible collapsedHeight="200px" overlay indicator="Diff">{diff ?? patch}</MSCollapsible>
            </Stack>
        )
        playContent = <PlayData play={original} final={final} compareDefault="Final" codeContent={codeContent}/>
    }

    return (<Timeline.Item>
        <Timeline.Connector>
            <Timeline.Separator />
            <Timeline.Indicator>
                <Icon {...timelineIconProps}>
                    <BiWrench />
                </Icon>
            </Timeline.Indicator>
        </Timeline.Connector>
        <Timeline.Content>
            <Timeline.Title>
                <MSCollapsible
                    triggerProps={indicatorProps}
                    indicator={<TimelineItemSummaryText>{transformVerb}</TimelineItemSummaryText>}
                    unmountOnExit
                    defaultOpen={collapsibleOpen}
                    timeline>
                    <Card.Root bgColor="bg.muted" size="sm">
                        <Card.Body textStyle="sm">
                            {playContent}
                        </Card.Body>
                    </Card.Root>
                </MSCollapsible>
            </Timeline.Title>
        </Timeline.Content>
    </Timeline.Item>
    )
}

const ScrobbleMatchItem = (props: Pick<ActivityTimelineProps, 'collapsibleOpen'> & { match: PlayMatchResult<string>, componentName?: string }) => {
    const {
        match,
        match: {
            closestMatchedPlay: {
                meta
            } = {}
        } = {},
        componentName = 'service',
        collapsibleOpen
    } = props;

    let fromSource: React.JSX.Element | undefined;
    if(match.match && meta !== undefined) {
        fromSource = <span> <Muted>from</Muted> {meta.parsedFrom === 'history' ? capitalizeWords(componentName) : 'MS Database'}</span>
    }

    return (
        <Timeline.Item>
            <Timeline.Connector>
                <Timeline.Separator />
                <Timeline.Indicator>
                    <Icon {...timelineIconProps} color={`${match.match ? 'orange' : 'green'}.focusRing`}>
                        <HiMiniMagnifyingGlass />
                    </Icon>
                </Timeline.Indicator>
            </Timeline.Connector>
            <Timeline.Content>
                <Timeline.Title>
                    <MSCollapsible
                        triggerProps={indicatorProps}
                        indicator={<TimelineItemSummaryText><Muted>Found </Muted>{match.match ? <Span color="orange.solid"> a duplicate Scrobble</Span> : 'no duplicate Scrobbles'}{fromSource}</TimelineItemSummaryText>}
                        defaultOpen={collapsibleOpen}
                        disableUntil="md"
                        unmountOnExit
                        timeline>
                        <Card.Root bgColor="bg.muted" size="sm">
                            <Card.Body textStyle="sm">
                                <ScrobbleMatchResult match={match} />
                            </Card.Body>
                        </Card.Root>
                    </MSCollapsible>
                </Timeline.Title>
            </Timeline.Content>
        </Timeline.Item>
    )

}

const ScrobbleResponseItem = (props: Pick<ActivityTimelineProps, 'collapsibleOpen'> & { scrobble: ScrobbleResult<string>, componentName?: string }) => {
    const {
        scrobble: {
            payload,
            error,
            warnings = []
        } = {},
        scrobble,
        collapsibleOpen,
        componentName = 'downstream service'
    } = props;

    let scrobbleSummary: React.JSX.Element | undefined;
    const scrobbleIconProps: Record<string, any> = {
        color: 'green.focusRing'
    };
    // an error can occur before a payload is built so check error independently of payload
    if (error !== undefined) {
        scrobbleSummary = <TimelineItemSummaryText>Scrobble attempt <Muted>to {capitalizeWords(componentName)} resulted in</Muted> <Span color="red.solid">an error.</Span></TimelineItemSummaryText>
    } else if (payload !== undefined) {
        if (warnings.length > 0) {
            scrobbleSummary = <TimelineItemSummaryText>Scrobbled <Muted>to {capitalizeWords(componentName)} but response </Muted> <Span color="orange.solid">has warnings.</Span></TimelineItemSummaryText>
        } else {
            scrobbleSummary = <TimelineItemSummaryText>Scrobbled <Muted>to {capitalizeWords(componentName)}</Muted> successfully.</TimelineItemSummaryText>;
        }
    }

    return (
        <Timeline.Item>
            <Timeline.Connector>
                <Timeline.Separator />
                <Timeline.Indicator>
                    {error !== undefined ? <TimelineErrorIcon /> : (
                        <Icon {...timelineIconProps} {...scrobbleIconProps}>
                            <TbDatabaseEdit />
                        </Icon>
                    )}
                </Timeline.Indicator>
            </Timeline.Connector>
            <Timeline.Content >
                <Timeline.Title>
                    <MSCollapsible
                        triggerProps={indicatorProps}
                        indicator={scrobbleSummary}
                        defaultOpen={collapsibleOpen}
                        timeline
                        unmountOnExit
                        disableUntil="md">
                        <Card.Root bgColor="bg.muted" size="sm">
                            <Card.Body textStyle="sm">
                                <ScrobbleActionResult componentName={componentName} result={scrobble} collapsibleOpen={collapsibleOpen} />
                            </Card.Body>
                        </Card.Root>
                    </MSCollapsible>
                </Timeline.Title>
            </Timeline.Content>
        </Timeline.Item>
    )
}

const RetryChip = (props: { count: number }) => (<Tag.Root>
    <Tag.Label style={{textWrap: "nowrap"}}>Attempt: {props.count}</Tag.Label>
</Tag.Root>)

const BoolChip = (props: { text: string, check: boolean }) => (<Tag.Root>
    <Tag.Label style={{textWrap: "nowrap"}}>{props.text}</Tag.Label>
    <Tag.EndElement>
        {props.check ? <HiCheck /> : <XIcon />}
    </Tag.EndElement>
</Tag.Root>)
const DupeChip = (props: { check: boolean }) => <BoolChip {...props} text="Duplicate Check" />;
const TransformChip = (props: { check: boolean }) => <BoolChip {...props} text="Transform" />
const CacheChip = (props: { check: boolean }) => <BoolChip {...props} text="Use Cache" />

const QueueTimelineItem = (props: {queueState: PlayEventQueueStateChange<string>, collapsibleOpen?: boolean}) => {
    const {
        queueState: {
            data: {
                queueStatus,
                queueName,
                error,
                retries,
                context,
            },
            createdAt,
        },
        collapsibleOpen,
    } = props;

    const {
        dupeCheck,
        transform,
        useCache,
        reason
    } = context ?? {};

    let indicator: React.JSX.Element,
    text: React.JSX.Element,
    title: React.JSX.Element;

    const contextHints: React.JSX.Element[] = [];
    const tags: React.JSX.Element[] = [];

    if(retries !== undefined && retries > 0) {
        tags.push(<RetryChip key="retry" count={retries}/>);
    }
    if(dupeCheck !== undefined) {
        tags.push(<DupeChip key="dupe" check={dupeCheck}/>)
    }
    if(transform !== undefined) {
        tags.push(<TransformChip key="transform" check={transform}/>)
    }
    if(useCache !== undefined) {
        tags.push(<CacheChip key="cache" check={useCache}/>)
    }
    if(tags.length > 0) {
        contextHints.push(<Wrap key="tags">{tags}</Wrap>)
    }
    if(reason !== undefined) {
        contextHints.push(<span key="reason">Reason - {reason}</span>);
    }

    switch(queueStatus) {
        case QUEUE_STATUS_QUEUED:
            indicator = <TimelineIndicatorIconQueued {...timelineIconProps} />;
            text = <TimelineItemSummaryText>{queueName === DEAD_QUEUE ? 'Dead ' : ''}Queued <Muted>at</Muted> {shortTodayAwareFormat(dayjs(createdAt))}</TimelineItemSummaryText>;
            break;
        case QUEUE_STATUS_COMPLETED:
            indicator = <CheckIcon color="green.focusRing" {...timelineIconProps}/>;
            text = <TimelineItemSummaryText>{queueName === DEAD_QUEUE ? 'Dead ' : ''}Queue finished processing <Muted>at</Muted> {shortTodayAwareFormat(dayjs(createdAt))}</TimelineItemSummaryText>;
            break;
        case QUEUE_STATUS_FAILED:
        default:
            indicator = <ExclamationTriangleIcon color="orange.focusRing" {...timelineIconProps}/>;
            text = <TimelineItemSummaryText>{queueName === DEAD_QUEUE ? 'Dead ' : ''}Queue failed <Muted>at</Muted> {shortTodayAwareFormat(dayjs(createdAt))}</TimelineItemSummaryText>;
    }

    if(error !== undefined && error !== null && typeof error === 'object' && Object.keys(error).length > 0) {
        title = (
            <MSCollapsible 
                triggerProps={indicatorProps}
                indicator={text}
                defaultOpen={collapsibleOpen}
                disableUntil="md"
                timeline
                unmountOnExit>
                <Stack>
                <ErrorAlert error={error} />
                </Stack>
            </MSCollapsible>
        )
    } else {
        title = text;
    }

    return (
        <Timeline.Item>
                <Timeline.Connector>
                    <Timeline.Separator />
                    <Timeline.Indicator>
                        {indicator}
                    </Timeline.Indicator>
                </Timeline.Connector>
                <Timeline.Content gap="4">
                    <Timeline.Title>
                        {title}
                    </Timeline.Title>
                    {contextHints.length > 0 ? <Timeline.Description><HStack separator={<Separator orientation="vertical" height="5"/>}>{contextHints}</HStack></Timeline.Description> : undefined}
                </Timeline.Content>
            </Timeline.Item>
    );
}

const StateChangeItem = (props: {event: PlayEventPlayStateChange<string>, collapsibleOpen?: boolean}) => {
        const {
        event: {
            data: {
                state,
                error,
                reason
            },
            createdAt,
        },
        collapsibleOpen,
    } = props;

    let color: string;
    switch (state) {
        case 'discarded':
        case 'duped':
            color = 'orange';
            break;
        case 'discovered':
        case 'scrobbled':
            color = 'green';
            break;
        case 'failed':
            color = 'red';
            break;
        case 'queued':
        default:
            color = 'gray';
            break;
    }

    const text = <TimelineItemSummaryText>State <Muted>was changed to</Muted> <Span color={`${color}.solid`}>{capitalizeWords(state)}</Span> <Muted>at</Muted> {shortTodayAwareFormat(dayjs(createdAt))}</TimelineItemSummaryText>;

    let content: React.JSX.Element;
    if(error !== null && error !== undefined) {
        content = (
            <Timeline.Title>
            <MSCollapsible 
                triggerProps={indicatorProps}
                indicator={text}
                defaultOpen={collapsibleOpen}
                disableUntil="md"
                timeline
                unmountOnExit>
                {reason !== undefined && reason !== null ? <Text my={2}>{reason}</Text> : null}
                <ErrorAlert error={error} />
            </MSCollapsible>
            </Timeline.Title>
        )
    } else {
        content = (<>
        <Timeline.Title>
            {text}
        </Timeline.Title>
        {reason !== undefined && reason !== null ? <Timeline.Description>{reason}</Timeline.Description> : null}
        </>);
    }

    return (
        <Timeline.Item>
                <Timeline.Connector>
                    <Timeline.Separator />
                    <Timeline.Indicator>
                        <FaInfo color="blue.focusRing"/>
                    </Timeline.Indicator>
                </Timeline.Connector>
                <Timeline.Content gap="4">
                    {content}
                </Timeline.Content>
            </Timeline.Item>
    );

}

export const ActivityTimeline = (props: ActivityTimelineProps) => {

    const {
        activity,
        collapsibleOpen,
        componentType,
        componentName
    } = props;

    if(activity === undefined) {
        return <TimelineLoading/>;
    }

    const {
        input,
        events = [],
    } = activity;
    const {
        play: original,
    } = input || {};

    const sortedEvents = [...events].sort((a, b) => sortByNewestDate(b.createdAt, a.createdAt));

    const timelineElements: React.JSX.Element[] = [
        <NewItem key="newPlay" activity={activity} collapsibleOpen={collapsibleOpen} componentType={componentType}/>
    ];

    let lastTransformedPlay = original;
    for(const event of sortedEvents) {
        switch(event.eventName) {
            case 'transform': {
                if(lastTransformedPlay === undefined) {
                    // no original (input) play to diff transform steps against, so there is nothing meaningful to render
                    break;
                }
                //const d: TransformStepsTimelineData = {id: 'transform-steps', dt: dayjs(event.data[0].createdAt), steps: event.data, original: lastTransformedPlay};
                timelineElements.push(<TransformsItem key={event.id} steps={event.data} original={lastTransformedPlay}/>);
                const [__, finalPlay] = diffElements(lastTransformedPlay, event.data);
                lastTransformedPlay = finalPlay;
            } break;
            case 'parse':
                timelineElements.push(<ParseItem key={event.id} record={event.data} collapsibleOpen={collapsibleOpen}/>);
                break;
            case 'queueStateChange': {
                timelineElements.push(<QueueTimelineItem key={event.id} queueState={event} collapsibleOpen={collapsibleOpen}/>);
            } break;
            case 'dupeCheck': {
                timelineElements.push(<ScrobbleMatchItem key={event.id} match={event.data} collapsibleOpen={collapsibleOpen} componentName={componentName}/>);
            } break;
            case 'scrobbleResult':
                timelineElements.push(<ScrobbleResponseItem key={event.id} scrobble={event.data} componentName={componentName} collapsibleOpen={collapsibleOpen}/>);
                break;
            case 'playerReplay':
                timelineElements.push(<PlayerReplayItem key={event.id} event={event} collapsibleOpen={collapsibleOpen}/>);
                break;
            case 'playStateChange':
                timelineElements.push(<StateChangeItem key={event.id} event={event} collapsibleOpen={collapsibleOpen}/>);
                break;
            case 'updatePlay': {
                timelineElements.push(<UpdatePlayItem original={lastTransformedPlay ?? activity.play} key={event.id} event={event} collapsibleOpen={collapsibleOpen}/>);
                try {
                    const patched = patchObject(structuredClone(lastTransformedPlay), event.data.patch);
                    lastTransformedPlay = patched;
                } catch (e) {
                    // swallow this error as we should get the error in jsx form in the UpdatePlayItem
                }
            } break;
        }
    }

    return (
        <MSErrorBoundary>
        <Timeline.Root variant="subtle" size="lg">
            {timelineElements}
        </Timeline.Root>
        </MSErrorBoundary>
    )
}