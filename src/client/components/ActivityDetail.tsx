import { Accordion, Dialog, Box, Text, Group, Portal, Collapsible, Flex, HStack, Separator, Menu, Skeleton, SkeletonText, Span, Stack, useAccordionItemContext, type BadgeProps, type MenuItemProps, type MenuSelectionDetails, useClipboard, CloseButton, Button } from '@chakra-ui/react';
import { useSSEContext, useSSEEvent } from "@flamefrontend/sse-runtime-react";
import { useMutation, useQuery, useQueryClient, type InfiniteData } from '@tanstack/react-query';
import React, { Fragment, useCallback, useEffect, useState, type ComponentProps } from "react";
import { LuChevronRight } from "react-icons/lu";
import type { MarkOptional } from "ts-essentials";
import type { ComponentsApiJson, MsSseEvent, PaginatedResponse, PlayApiCommonDetailed, QueryPlaysOptsJson, SortPlaysByProps } from "../../core/Api";
import { INGRESS_QUEUE, queueContextSchema, type ComponentType, type QueueContext } from "../../core/Atomic";
import type { Milliseconds } from "../../core/TimeUtils";
import { tanQueries, useQueryWatcher } from "../queries";
import { activityTimelineHasIssue } from "../utils/ComponentUtils";
import { ActivityTimeline } from "./ActivityTimeline";
import { EphemeralElement, PlayStateBadge } from "./Badges";
import { ShortDateDisplay } from "./DateDisplay";
import { ErrorAlert } from "./ErrorAlert";
import { ExpandCollapse } from "./ExpandCollapse";
import { DebugIcon, EllipsisButton, ExclamationCircleIcon, ExclamationTriangleIcon, FinishIconRaw, InsertedIcon, type PowerOffButton, RetryButton, RetryForceIcon, RetryIcon, ReviewIconRaw, StopButton, StopIconRaw, TrashIconRaw, UpdatedIcon } from "./icons/ChakraIcons";
import { TextMuted } from "./TextMuted";
import { capitalize } from '../../core/StringUtils';
import ky from 'ky';
import type { IconType } from 'react-icons/lib';
import { toaster } from "./Toaster"
import { useForm, formOptions} from '@tanstack/react-form'
import { FormCheckbox } from './form/formComponents';
import { creditsToNames } from '../../core/MusicMetadata';
import { PlayEditableMutable } from './play/PlayEditable';

type UseActivityQueryOptions = {
    msQuery?: QueryPlaysOptsJson
    activity?: ActivitySummaryProps['activity']
    refetchOnMount?: boolean | 'always'
}
export const useActivityQuery = (componentId: number, activityUid: string, options: UseActivityQueryOptions = {}) => {
    const {
        msQuery,
        activity: preloadedActivity,
        ...rest
    } = options;
    const queryClient = useQueryClient();

    const query = useQuery({
        ...tanQueries.activities.single(componentId, activityUid),
        ...rest,
        staleTime: Infinity,
        initialData: () => {
            if(preloadedActivity !== undefined) {
                return preloadedActivity;
            }
            if (msQuery === undefined) {
                return undefined;
            }
            const data = queryClient.getQueryData(
                tanQueries.activities.list(componentId, msQuery).queryKey
            ) as InfiniteData<PaginatedResponse<PlayApiCommonDetailed>> | undefined;

            if (data !== undefined) {
                for (const p of data.pages) {
                    const res = p.data.find(x => x.uid === activityUid);
                    if (res !== undefined) {
                        return res;
                    }
                }
                return undefined;
            }
        },
        // structuralSharing(oldData: PlayApiCommonDetailed, newData: PlayApiCommonDetailed) {
        //     if(oldData !== undefined) {
        //         console.debug(`Merging new data for Activity ${activityUid} in Component ${componentId}`);
        //         return {...newData, isUpdated: true, updatedAt: dayjs().toISOString()};
        //     }
        //     return newData;
        // },
    });

    const client = useSSEContext<MsSseEvent>();
    useSSEEvent(client, 'playUpdate', (payload) => {
        if (payload.componentId === componentId && payload.data.uid === activityUid) {
            console.debug(`Recieved playUpdate for Activity ${activityUid} in Component ${componentId}, invalidating single query`);
            queryClient.invalidateQueries({
                queryKey: tanQueries.activities.single(componentId, activityUid).queryKey,
                refetchType: 'all'
            });
        }
    });

    // return the full query result (rather than a new object) so consumers keep discriminated union narrowing on isError/isPending
    return query;
};
export interface ActivityDetailProps {
    activity: PlayApiCommonDetailed
    componentType: ComponentType
    componentName?: string
}

export interface ActivitySummaryProps extends SortPlaysByProps {
    activity: PlayApiCommonDetailed & {isNew?: boolean | Milliseconds}
    componentType: ComponentType
}

/** Only needs the Play, so it can show Plays that are not a Source/Client's, IE mirror Plays */
export const ActivitySummary = (props: SortPlaysByProps & {
    activity: Pick<PlayApiCommonDetailed, 'play' | 'updatedAt'> & {isNew?: boolean | Milliseconds}
    /** replaces the short played/seen date */
    dateDisplay?: React.ReactNode
}) => {
    const {
        activity: {
            play,
            isNew,
            updatedAt
        },
        activity,
        sortBy
    } = props;
    const [updated, setUpdated] = useState<{lastUpdated?: string | null, updated: boolean}>({lastUpdated: updatedAt, updated: false});
    useEffect(() => {
        // eslint-disable-next-line react-hooks/set-state-in-effect
        setUpdated((old) => {
            if(old.lastUpdated === activity.updatedAt) {
                return {lastUpdated: activity.updatedAt, updated: false};
            }
            return {lastUpdated: activity.updatedAt, updated: true};
        });
    },[setUpdated, activity]);
    let ephemeralStatus: React.JSX.Element | undefined;
    if(isNew) {
        ephemeralStatus = <EphemeralElement key={updatedAt ?? 'now'} expires={isNew}><InsertedIcon size="xl" /></EphemeralElement>;
    } else if(updated.updated) {
        ephemeralStatus = <EphemeralElement key={updatedAt ?? 'now'} expires={true}><UpdatedIcon colorPalette="green" color="colorPalette.focusRing" size="sm" /></EphemeralElement>;
    }
    return (
        <Flex direction="column" width="100%" truncate rowGap="0.5">
            <Flex width="100%" truncate>
                <Span truncate marginEnd="auto"><HStack>{play.data.track?.name}{ephemeralStatus}</HStack></Span>
                {/* <PlayStateBadge state={activity.state} /> */}
            </Flex>
            <TextMuted textAlign="left" truncate>{creditsToNames(play.data.artists).join(' / ')}</TextMuted>
            <HStack gap="1">
                {props.dateDisplay ?? <ShortDateDisplay date={(sortBy === 'played' ? play.data.playDate : play.meta?.seenAt) ?? undefined} prefix={sortBy === 'played' ? 'Played' : 'Seen'} />}<Separator orientation="vertical" height="4" />
                <TextMuted>{play.meta?.source}</TextMuted>
                {play.meta?.parsedFrom !== undefined && <><Separator orientation="vertical" height="4" /><TextMuted>{capitalize(play.meta?.parsedFrom)}</TextMuted></>}
            </HStack>
        </Flex>
    );
}

export const ActivitySummaryFetchable = (props: MarkOptional<ActivitySummaryProps, 'activity'> & { componentId: number, activityUid: string, query: QueryPlaysOptsJson}) => {
    const {isError, error, data: activity} = useActivityQuery(props.componentId, props.activityUid, {activity: props.activity, msQuery: props.query});

    if(isError) {
        return <ErrorAlert error={error}/>
    }

    if(activity === undefined) {
        return <ActivitySummarySkeleton/>;
    }

    return <ActivitySummary {...props} activity={activity}/>
}

// defined at module level so it isn't a new component type (remounted) on every ActivityDetails render
const ExpandCollapseContext = (props: {onClick: (val: boolean) => void}) => {
    const item = useAccordionItemContext();
    return <ExpandCollapse hideBelow="sm" display={item?.expanded ? 'flex' : 'none'} onClick={props.onClick} />
}

export const ActivityDetails = (props: ActivityDetailProps) => {
    const {
        activity,
        componentType,
        componentName,
        activity: {
            error,
            input: {
                play: original,
            } = {}
        }
    } = props;

    const [collapsibleOpen, setCollapsibleOpen] = useState<boolean | undefined>(undefined);

    let timelineStatusIcon: React.JSX.Element | undefined;
    const timelineIssue = activityTimelineHasIssue(activity);
    if(timelineIssue === 'error') {
        timelineStatusIcon = <ExclamationCircleIcon size="sm" color="red.focusRing"/>;
    } else if(timelineIssue === 'warn') {
        timelineStatusIcon = <ExclamationTriangleIcon size="sm" color="yellow.focusRing"/>;
    }

    return (
        <Stack gap="2">
        {error !== undefined && error !== null ? <ErrorAlert error={error}/> : null}
        <Accordion.Root width="full" variant="enclosed" collapsible multiple>
            <Accordion.Item value="info">
                <Accordion.ItemTrigger>
                    <Accordion.ItemIndicator />
                    Play Data
                </Accordion.ItemTrigger>
                <Accordion.ItemContent>
                    <Accordion.ItemBody>
                        <PlayEditableMutable editable uid={activity.uid} componentId={activity.componentId!} compareDefault='Final' play={original ?? activity.play} final={activity.play} />
                    </Accordion.ItemBody>
                </Accordion.ItemContent>
            </Accordion.Item>
            <Accordion.Item value="timeline">
                <Flex justify="flex-start">
                    <Accordion.ItemTrigger>
                        <Accordion.ItemIndicator />
                        Timeline  {timelineStatusIcon}
                    </Accordion.ItemTrigger>
                    <Stack style={{
                        paddingBlock: "var(--accordion-padding-y)",
                        paddingInline: "var(--accordion-padding-x)"
                    }} justify="flex-start" alignItems="flex-end">
                    </Stack>
                    <ExpandCollapseContext onClick={setCollapsibleOpen}/>
                </Flex>
                <Accordion.ItemContent>
                    <Accordion.ItemBody>
                        <ActivityTimeline activity={activity} collapsibleOpen={collapsibleOpen} componentType={componentType} componentName={componentName} />
                    </Accordion.ItemBody>
                </Accordion.ItemContent>
            </Accordion.Item>
        </Accordion.Root>
        </Stack>
    )
}

export interface ActivityDetailFetchableProps {
    uid: string
    componentId: number
    componentType: ComponentType
    activity?: ActivitySummaryProps['activity']
}

export const ActivityDetailFetchable = (props: ActivityDetailFetchableProps) => {
    const {isError, error, isPending, data: activity} = useActivityQuery(props.componentId, props.uid, {activity: props.activity, refetchOnMount: 'always'});

    const { data } = useQueryWatcher<ComponentsApiJson>(tanQueries.components.single(props.componentId).queryKey);

    if(isPending) {
        return <Fragment><Skeleton height="100px"/><Skeleton height="100px"/></Fragment>
    }

    if(isError) {
        return <ErrorAlert error={error}/>
    }

    return <ActivityDetails componentType={props.componentType} componentName={data?.type} key={props.uid} activity={activity}/>
}

const opts = formOptions.strictSchema(queueContextSchema, {
        defaultValues: {
            transform: true,
            dupeCheck: true,
            upstreamCheck: true,
            useCache: true,
            ignoreActions: false
        },
        validators: [{
            run: queueContextSchema,
            triggers: [],
        }],
});

/** @param props.context how the Play was last queued, its dupe checks are shown as they were (IE an export without one) */
const RetryWithDialog = (props: { open: boolean, setOpen: (open: boolean) => void, onSubmit: (vals: QueueContext) => void, context?: QueueContext | null }) => {
    const form = useForm({
        ...opts,
        defaultValues: {
            ...opts.defaultValues,
            ...(props.context?.dupeCheck !== undefined ? {dupeCheck: props.context.dupeCheck} : {}),
            ...(props.context?.upstreamCheck !== undefined ? {upstreamCheck: props.context.upstreamCheck} : {}),
        },
        onSubmit: ({ validatorOutputs }) => {
            props.onSubmit(validatorOutputs[0]);
            props.setOpen(false);
        }
    });
    return (<Dialog.Root
        role="alertdialog"
        closeOnInteractOutside
        unmountOnExit
        open={props.open}
        size="sm"
        onOpenChange={(e) => props.setOpen(e.open)}
    >
        <Portal>
            <Dialog.Backdrop />
            <Dialog.Positioner>
                <Dialog.Content>
                    <Dialog.CloseTrigger asChild>
                        <CloseButton />
                    </Dialog.CloseTrigger>
                    <Dialog.Header>
                        <Dialog.Title>Retry With...</Dialog.Title>
                    </Dialog.Header>
                    <form
                        onSubmit={(e) => {
                            e.preventDefault()
                            e.stopPropagation()
                            form.handleSubmit()
                        }}>
                        <Dialog.Body>
                            <Stack>
                            <Text>
                                Retry the Play using the options below:
                            </Text>
                                <form.Field
                                    name="transform"
                                    children={(field) => (<FormCheckbox field={field} label="Transform?"/>)}
                                />
                                <form.Field
                                    name="dupeCheck"
                                    children={(field) => (<FormCheckbox field={field} label="Check for Duplicate?"/>)}
                                />
                                <form.Field
                                    name="upstreamCheck"
                                    children={(field) => (<FormCheckbox field={field} label="Check the service for Duplicates?"/>)}
                                />
                                <form.Field
                                    name="useCache"
                                    children={(field) => (<FormCheckbox field={field} label="Use Cache?"/>)}
                                />
                                <form.Field
                                    name="ignoreActions"
                                    children={(field) => (<FormCheckbox field={field} label="Ignore Stage Actions?"/>)}
                                />
                            </Stack>
                        </Dialog.Body>
                        <Dialog.Footer>
                            <Button variant="outline" onClick={() => props.setOpen(false)}>
                                Cancel
                            </Button>
                            <Button colorPalette="blue" type="submit">Retry</Button>
                        </Dialog.Footer>
                    </form>
                </Dialog.Content>
            </Dialog.Positioner>
        </Portal>
    </Dialog.Root>
    )
}

const DeleteDialog = (props: { open: boolean, setOpen: (open: boolean) => void, onSubmit: (withChildren?: boolean) => void, source?: boolean }) => {
    const [children, setChildren] = useState(false);
    return (<Dialog.Root
        role="alertdialog"
        closeOnInteractOutside
        unmountOnExit
        open={props.open}
        size="sm"
        onOpenChange={(e) => props.setOpen(e.open)}
    >
        <Portal>
            <Dialog.Backdrop />
            <Dialog.Positioner>
                <Dialog.Content>
                    <Dialog.CloseTrigger asChild>
                        <CloseButton />
                    </Dialog.CloseTrigger>
                    <Dialog.Header>
                        <Dialog.Title>Confirm Deletion</Dialog.Title>
                    </Dialog.Header>
                        <Dialog.Body>
                            <Stack>
                            <Text>
                                Are you sure you want to delete this Play?
                            </Text>
                             {/* Placeholder until deleting child Plays is implemented. When re-enabling:
                                 pass withChildren through mutate({action: 'delete', children}) -> ky.delete(..., {searchParams: {children}})
                                 and implement child deletion in the backend (DELETE /api/components/:id/plays/:uid ignores `children`)
                                 and re-add Checkbox to the @chakra-ui/react import
                             {props.source === true && <Checkbox.Root checked={children} onCheckedChange={(val) => setChildren(!!val.checked)}>
                                <Checkbox.HiddenInput />
                                <Checkbox.Control />
                                <Checkbox.Label>and delete Play in Clients</Checkbox.Label>
                            </Checkbox.Root>} */}
                            </Stack>
                        </Dialog.Body>
                        <Dialog.Footer>
                            <Button variant="outline" onClick={() => props.setOpen(false)}>
                                Cancel
                            </Button>
                            <Button colorPalette="red" onClick={() => {
                                props.onSubmit(children);
                                props.setOpen(false);
                            }}>Delete</Button>
                        </Dialog.Footer>
                </Dialog.Content>
            </Dialog.Positioner>
        </Portal>
    </Dialog.Root>
    )
}

const playStateMenuItem = (Icon: IconType, value: string, name?: string) => (props: Omit<MenuItemProps, 'value'> = {}) => (
    <Menu.Item key={value} value={value} {...props}><Box flex="1">{name ?? capitalize(value)}</Box><Icon /></Menu.Item>
)

const MenuItemRetry = playStateMenuItem(RetryIcon, 'retry');
const MenuItemRetryWith = playStateMenuItem(RetryIcon, 'retryWith', 'Retry With...');
const MenuItemRetryIgnoreActions = playStateMenuItem(RetryForceIcon, 'retryIgnoreActions', 'Retry Ignoring Actions');
const MenuItemCancel = playStateMenuItem(StopIconRaw, 'cancel');
const MenuItemTrash = playStateMenuItem(TrashIconRaw, 'delete');
const MenuItemDebug = playStateMenuItem(DebugIcon, 'debug');
const MenuItemFinish = playStateMenuItem(FinishIconRaw, 'finish', 'Mark Completed');
const MenuItemReview = playStateMenuItem(ReviewIconRaw, 'review', 'Mark For Review');

const primaryActionProps: ComponentProps<typeof PowerOffButton> = {
    margin: "1px",
    variant: "subtle",
    size: 'xs'
}

export const ActivityStateActions = (props: {activity: PlayApiCommonDetailed, componentType: ComponentType}) => {
    let suffix: React.JSX.Element | undefined;
    let primaryAction: React.JSX.Element | undefined;
    let menuElm: React.JSX.Element | undefined;
    let menuItems: React.JSX.Element[];
    const badgeProps: BadgeProps = {};

    const [retryOpen, setRetryOpen] = useState(false);
    const [deleteOpen, setDeleteOpen] = useState(false);

    const clipboard = useClipboard({value: JSON.stringify(props.activity)});

    const {mutate, isPending, variables, isSuccess} = useMutation({
        mutationKey: ['playAction', props.activity.uid],
        mutationFn: (data: {action: string, context?: QueueContext, state?: string}) => {
            if(data.action === 'queue') {
                return ky.post(`api/components/${props.activity.componentId}/plays/${props.activity.uid}/queue`,{
                    json: data.context ?? {}
                });
            }
            if(data.action === 'delete') {
                return ky.delete(`api/components/${props.activity.componentId}/plays/${props.activity.uid}`);
            }
            if(data.action === 'cancel') {
                return ky.delete(`api/components/${props.activity.componentId}/plays/${props.activity.uid}/queue`);
            }
            if(data.action === 'finish') {
                return ky.post(`api/components/${props.activity.componentId}/plays/${props.activity.uid}/state`, {
                    json: {state: data.state}
                });
            }
            if(data.action === 'review') {
                return ky.post(`api/components/${props.activity.componentId}/plays/${props.activity.uid}/state`, {
                    json: {state: 'review'}
                });
            }
            throw new Error(`Unknown play action '${data.action}'`);
        }
    });

    const menuCb = useCallback((select: MenuSelectionDetails) => {
        switch(select.value) {
            case 'debug':
                clipboard.copy();
                toaster.create({
                    title: 'Copied debug data to clipboard',
                    type: 'success'
                });
                break;
            case 'retry':
                mutate({action: 'queue'});
                break;
            case 'retryWith':
                setRetryOpen(true);
                break;
            case 'retryIgnoreActions':
                mutate({action: 'queue', context: {ignoreActions: true}});
                break;
            case 'cancel':
                mutate({action: 'cancel'});
                break;
            case 'finish':
                mutate({action: 'finish', state: 'discarded'});
                break;
            case 'delete':
                setDeleteOpen(true);
                break;
        }
    },[mutate,clipboard, setRetryOpen, setDeleteOpen]);

    const {
        activity: {
            queueStates = []
        } = {}
    } = props;
    const hasDeadQueue = queueStates.some(x => x.queueName === INGRESS_QUEUE && x.retries > 0);
    switch(props.activity.state) {
        case 'queued':
            primaryAction = <StopButton size={{base: '2xs', smTo2xl: 'xs'}} color="red.400" margin="1px" variant="subtle" onClick={() => mutate({action: 'cancel'})}/>;
            menuItems = [<MenuItemDebug/>,<MenuItemTrash disabled={isPending} color="fg.error" _hover={{ bg: "bg.error", color: "fg.error" }}/>];
            break;
        case 'failed':
            primaryAction = <RetryButton size={{base: '2xs', smTo2xl: 'xs'}} margin="1px" variant="subtle" onClick={() => mutate({action: 'queue'})}/>;
            menuItems = [
                <MenuItemDebug/>,
                <MenuItemRetryWith disabled={isPending} />,
                <MenuItemReview disabled={isPending} />,
                <MenuItemFinish disabled={isPending}/>,
                <MenuItemTrash disabled={isPending}  color="fg.error" _hover={{ bg: "bg.error", color: "fg.error" }}/>
            ];
            if(hasDeadQueue) {
                menuItems.unshift(<MenuItemCancel disabled={isPending}/>)
                //primaryAction = <StopButton size={{base: '2xs', smTo2xl: 'xs'}} color="red.400" margin="1px" variant="subtle" onClick={() => mutate({action: 'cancel'})}/>;
            }
            break
        case 'review':
            primaryAction = <RetryButton size={{base: '2xs', smTo2xl: 'xs'}} margin="1px" variant="subtle" onClick={() => mutate({action: 'queue'})}/>;
            menuItems = [<MenuItemRetryIgnoreActions disabled={isPending} />,<MenuItemRetryWith disabled={isPending} />,<MenuItemFinish disabled={isPending}/>,<MenuItemDebug/>,<MenuItemTrash disabled={isPending}  color="fg.error" _hover={{ bg: "bg.error", color: "fg.error" }}/>];
            break
        case 'duped':
        case 'discarded':
            primaryAction = <RetryButton size={{base: '2xs', smTo2xl: 'xs'}} margin="1px" variant="subtle" onClick={() => mutate({action: 'queue'})}/>;
            menuItems = [
            <MenuItemRetryWith disabled={isPending} />,
            <MenuItemReview disabled={isPending} />,
            <MenuItemTrash disabled={isPending}  color="fg.error" _hover={{ bg: "bg.error", color: "fg.error" }}/>
        ];
            break
        default:
            primaryAction = <RetryButton size={{base: '2xs', smTo2xl: 'xs'}} margin="1px" variant="subtle" onClick={() => mutate({action: 'queue'})}/>;
            menuItems = [
            <MenuItemRetryWith disabled={isPending} />,
            <MenuItemTrash disabled={isPending}  color="fg.error" _hover={{ bg: "bg.error", color: "fg.error" }}/>,
            <MenuItemDebug/>
        ];
            break

    }
    if(menuItems.length > 0) {
            menuElm = (
        <Menu.Root positioning={{ placement: "bottom-end" }} onSelect={menuCb}>
            <Group attached>
            {primaryAction}
            <Menu.Trigger asChild>
                <EllipsisButton disabled={isPending} {...primaryActionProps}/>
            </Menu.Trigger>
            </Group>
            <Portal>
            <Menu.Positioner>
                <Menu.Content>
                {menuItems}
                </Menu.Content>
            </Menu.Positioner>
            </Portal>
        </Menu.Root>
            );
            suffix = menuElm;
        } else if(primaryAction !== undefined) {
            suffix = primaryAction;
        }
        if(suffix !== undefined || primaryAction !== undefined) {
            badgeProps.paddingRight = 0;
        }
    return (
        <Stack>
            <RetryWithDialog open={retryOpen} setOpen={setRetryOpen} onSubmit={(vals) => mutate({action: 'queue', context: vals})} context={queueStates.find(x => x.queueName === INGRESS_QUEUE)?.context}/>
            <DeleteDialog open={deleteOpen} setOpen={setDeleteOpen} onSubmit={() => mutate({action: 'delete'})} source={props.componentType === 'source'}/>
            <HStack>
                <PlayStateBadge {...badgeProps} minH="32px" alignItems="anchor-center" size={{base: 'xs', sm: 'lg', mdTo2xl: 'lg'}} hasDeadQueue={hasDeadQueue} state={props.activity.state} suffix={suffix} />
            </HStack>
        </Stack>
    )
}

export const ActivityStateActionsFetchable = (props: ActivityDetailFetchableProps) => {
    const {isError, isPending, data: activity} = useActivityQuery(props.componentId, props.uid, {activity: props.activity});

    if(!isPending && !isError) {
        return <ActivityStateActions activity={activity} componentType={props.componentType}/>;
    }
}

export const ActivityCollapsible = (props: ActivitySummaryProps & { live?: boolean, componentId: number, query: QueryPlaysOptsJson }) => {
    const {
        activity: {
            play
        } = {},
        activity,
        sortBy,
        live = false
    } = props;
    return (
        <Collapsible.Root unmountOnExit

            lazyMount
            _open={{
                background: "var(--chakra-colors-bg-subtle)"
            }}
            style={{
                borderColor: "var(--chakra-colors-border)",
                borderWidth: '1px',
            }}
        >
            <HStack                     style={{
                        paddingBlock: "var(--chakra-spacing-2)",
                        paddingInline: "var(--chakra-spacing-4)"
                    }}>
                <Collapsible.Trigger
                    userSelect="text"
                    w="full"

                    display="flex"
                    gap="2"
                    alignItems="center"
                    truncate cursor="pointer"

                >
                    <Collapsible.Indicator
                        transition="transform 0.2s"
                        _open={{ transform: "rotate(90deg)" }}
                    >
                        <LuChevronRight />
                    </Collapsible.Indicator>
                    <ActivitySummaryFetchable activityUid={activity.uid} {...props}/>
                </Collapsible.Trigger>
                <ActivityStateActionsFetchable activity={activity} componentId={props.componentId} componentType={props.componentType} uid={activity.uid}/>
                </HStack>
            <Collapsible.Content borderTopColor="gray.border"
                style={{
                    paddingBlock: "var(--chakra-spacing-4)",
                    paddingInline: "var(--chakra-spacing-4)"
                }}>
                <ActivityDetailFetchable componentId={props.componentId} componentType={props.componentType} uid={activity.uid} activity={activity} />
            </Collapsible.Content>
        </Collapsible.Root>
    )
}

export const ActivitySummarySkeleton = () => (
        <Collapsible.Root key="skeleton" disabled>
            <Collapsible.Trigger
                userSelect="text"
                w="full"
                paddingY="3"
                display="flex"
                gap="2"
                alignItems="center"
                truncate cursor="pointer"
                style={{
                    paddingBlock: "var(--chakra-spacing-2)",
                    paddingInline: "var(--chakra-spacing-4)"
                }}
            >
                <Collapsible.Indicator
                    transition="transform 0.2s"
                    _open={{ transform: "rotate(90deg)" }}
                >
                    <LuChevronRight />
                </Collapsible.Indicator>
                <Stack>
                    <Skeleton height="2rem" width="20rem" />
                    <SkeletonText noOfLines={3} />
                </Stack>
            </Collapsible.Trigger>
            <Collapsible.Content borderTopColor="gray.border"
                style={{
                    paddingBlock: "var(--chakra-spacing-4)",
                    paddingInline: "var(--chakra-spacing-4)"
                }}>
                <SkeletonText noOfLines={2} />
            </Collapsible.Content>
        </Collapsible.Root>
    )