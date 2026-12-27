import React, { useCallback, useMemo, type ComponentProps, useEffect, type ReactNode } from "react"
import { clientJobPlaysDialog, useClientJobPlaysEvents } from './ClientJobPlays';
import { LuEraser } from 'react-icons/lu';
import { countComponentJobs, useJobEvents } from '../jobs/jobUtils.js';
import { Portal, Group, Span, Menu, Box, Heading, Skeleton, Wrap, HStack, Badge, Stack, List, Flex, Text, Card, Button, CloseButton, SkeletonText, type BadgeProps, type MenuItemProps, createOverlay, Dialog, type MenuSelectionDetails } from '@chakra-ui/react';
import { COMPONENT_STATE, type ComponentCommonApiJson, type ComponentsApiJson, type ComponentState, type ComponentStateBody, isComponentSourceApiJson, type MsSseEvent, asSseEvent } from "../../../core/Api.js";
import { capitalize, capitalizeWords } from "../../../core/StringUtils.js";
import { ChevronLeftButton, EllipsisButton, ExternalLinkIcon, EyeButton, EyeClosedIcon, EyeIcon, IdleIcon, PowerButton, PowerIcon, type PowerOffButton, PowerOffIcon, RetryButton, RetryIcon, SyncPlayIconRaw, UnlockButton, UnlockIconRaw } from "../icons/ChakraIcons.js";
import { PlayersContainer, PlayersContainerFetchable } from "../chakraPlayer/Player.js";
import { Tooltip } from "../ToggleTip.js";
import { useQuery, useQueryClient, useMutation } from '@tanstack/react-query';
import ky from "ky";
import { ErrorAlert } from "../ErrorAlert";
import {
    useSSEContext,
    useSSEAnyEvent
} from "@flamefrontend/sse-runtime-react";
import { Link } from "react-router-dom";
import { CountIndicatorStreamable, DateIndicatorStreamable, DeadLetterIndicatorStreamable, QueuedIndicatorStreamable, JobsStatStreamable, JobPlaysStatStreamable, StaticStat } from "./Stats.js";
import { ListContainerFilterable } from "../playActivity/ActivityList.js";
import { useParams } from "react-router-dom";
import { ComponentStateBadge } from "../Badges.js";
import { ActivitySummarySkeleton } from "../ActivityDetail.js";
import dayjs from "dayjs";
import { durationToHuman } from "../../../core/TimeUtils.js";
import { shortTodayAwareFormat } from "../../utils/index.js";
import { tanQueries } from "../../queries/index.js";
import { MSErrorBoundary } from "../ErrorBoundary.js";
import type {IconType} from "react-icons/lib";
import { useIsWrapped } from "../../utils/hooks/useIsWrapped.js";
import { PlaybackReportingServer } from "../icons/PlaybackReporting.js";
import { findAnyAuthError, findAuthError } from "../../utils/ComponentUtils.js";
import { COMPONENT_AUTH_TYPE } from "../../../core/Atomic.js";

export const ComponentBackButton = (props: ComponentProps<typeof ChevronLeftButton> = {}) => {
    return (
            <Link to={`/`}>
                <ChevronLeftButton variant="ghost" iconProps={{style: {width: 'unset', height:  'unset', fontSize: "2em"}}} {...props} />
            </Link>
    );
}

export const MSComponentName = (props: {data?: Pick<ComponentCommonApiJson, 'name'> & {playbackReporting?: boolean}}) => {
    if(props.data === undefined) {
        return <HStack><ComponentBackButton/><Skeleton width="5rem" height="5rem" /></HStack>;
    }
    let subsonicPlaybackReporting: React.JSX.Element | null = null;
    if(props.data.playbackReporting !== undefined) {
        subsonicPlaybackReporting = <PlaybackReportingServer playbackReporting={props.data.playbackReporting}/>
    }
    return <Heading truncate size="2xl"><ComponentBackButton/>{props.data.name}{subsonicPlaybackReporting}</Heading>;
}

export const MSComponentType = (props: {data?: Pick<ComponentCommonApiJson, 'mode' | 'type'>}) => {
    if(props.data === undefined) {
        return <Skeleton width="3rem" height="1rem" />;
    }
    return <Heading color="fg.subtle" size="lg">({props.data.mode}) {capitalize(props.data.type)}</Heading>;
}

const SyncedStat = (props: {data: Pick<ComponentsApiJson, 'synced' | 'syncedReason' | 'lastImport' | 'lastImportSuccess'>}) => {
    const {
        data: {
            synced,
            syncedReason,
            lastImport,
            lastImportSuccess
        } = {}
    } = props;
    let helpText: ReactNode;
    if(synced) {
        helpText = (
            <Stack margin="1">
                <Text>Last historical play sync was successful.</Text>
                {lastImportSuccess !== undefined && lastImportSuccess !== null ? <Text>Synced at {shortTodayAwareFormat(dayjs(lastImportSuccess))}</Text> : undefined}
            </Stack>
        );
    } else {
        helpText = (
            <Stack margin="1">
                <Text>Last historical play sync was unsuccessful: {syncedReason}</Text>
                {lastImport !== undefined && lastImport !== null ? <Text>Attempted at {shortTodayAwareFormat(dayjs(lastImport))}</Text> : undefined}
                {lastImportSuccess !== undefined && lastImportSuccess !== undefined ? <Text>Last successful sync was at {shortTodayAwareFormat(dayjs(lastImportSuccess))}</Text> : undefined}
            </Stack>
        );
    }
    return <StaticStat label="Synced?" helpText={helpText}>{synced ? 'Yes' : 'No'}</StaticStat>
}

export const MSComponentStats = (props: { data?: ComponentsApiJson, live?: boolean }) => {
    if (props.data === undefined) {
        return (
            <Box>
                <SkeletonText noOfLines={6} />
            </Box>
        )
    }
    const {
        data: {
            synced,
        } = {},
    } = props;
    return (
        <Wrap gap="6" rowGap="5" justify="flex-start" flexGrow="0">
            <CountIndicatorStreamable data={props.data} flexGrow="0"/>
            <QueuedIndicatorStreamable data={props.data} flexGrow="0"/>
            <DeadLetterIndicatorStreamable data={props.data} flexGrow="0"/>
            <DateIndicatorStreamable data={props.data} flexGrow="0"/>
            {props.data.mode === 'client' ? <JobPlaysStatStreamable data={props.data} flexGrow="0"/> : <JobsStatStreamable data={props.data} flexGrow="0"/>}
            {synced !== undefined ? <SyncedStat data={props.data}/> : null}
            
        </Wrap>
    )
}

type AuthDialogProps = {data: Pick<ComponentsApiJson, 'id' | 'authType' | 'errors'>};

const dialog = createOverlay<AuthDialogProps>((props) => {
  const { data,  ...rest } = props

    const { isPending, isError, data: url, error } = useQuery({
        enabled: data.authType === COMPONENT_AUTH_TYPE.interactive,
        staleTime: Infinity,
        ...tanQueries.components.authUrl(data.id),
    });
    const {mutate, isPending: mutateIsPending, isSuccess, isError: mutateIsError, error: mutateError} = useMutation({
        mutationKey: ['authChange', data.id],
        mutationFn: () => ky.post(`api/components/${data.id}/auth`)
    });

    useEffect(() => {
        if(isSuccess) {
            dialog.close('auth');
        }
    },[isSuccess, dialog])

    const authFailure = useMemo(() => {
        for(const e of data.errors ?? []) {
            const authState = findAnyAuthError(e);
            if(authState[0] !== undefined) {
                return authState;
            }
        }
        return [undefined, false];
    },[data.errors]);

    let content: React.JSX.Element = (
        <>
            <Text><strong>Authenticate</strong> again to renew Multi-Scrobbler's access before it expires.</Text>
            <Text>You will leave this page for the service's site, where you may need to log in or allow access. If the service already remembers you, it may send you straight back without asking anything.</Text>
            <Text>You will return to the Multi-Scrobbler dashboard. Check this component's status there to confirm it worked.</Text>
        </>
    );
    if (authFailure[0] !== undefined && authFailure[1] === true) {
        content = (
            <>
                <Text>Auth failed and the error indicated that this component <strong>cannot</strong> be recovered from this state.</Text>
                <Text>Likely this means that something is wrong with the data in your configuration which requires you to update it and restart Multi-Scrobbler.</Text>
                <Text>You can still try to <strong>Test Auth</strong> but this will probably change nothing.</Text>
            </>
        );
    } else if(data.authType !== COMPONENT_AUTH_TYPE.interactive && authFailure[0] !== undefined && authFailure[1] === false) {
        content = (
            <>
                <Text>Auth failed and the error indicated that this component <strong>can</strong> be recovered from this state.</Text>
                <Text>This is likely due to a temporary network issue or something you can fix upstream (file permission issues, user permissions, etc...) without needing to restart Multi-Scrobbler.</Text>
                <Text>Try to <strong>Test Auth</strong> after you have made upstream changes or the network issue has been resolved.</Text>
            </>
        ); 
    } else if(data.authType === COMPONENT_AUTH_TYPE.interactive && authFailure[0] !== undefined && authFailure[1] === false) {
        content = (
            <>
                <Text>Auth failed and the error indicated that this component <strong>can</strong> be recovered from this state.</Text>
                <Text>If you have just setup this component, or the error indicates auth data is now invalid, try to <strong>Authenticate</strong>.</Text>
                <Text><strong>Authenticate</strong> will redirect you to the upstream service's site where you must login and/or allow Multi-Scrobbler access to your account. After auth is complete you will be returned to the Multi-Scrobbler dashboard.</Text>
                <Text>If you have previously successfully Authenticated and the error indicates it is networking-related, try to <strong>Test Auth</strong> after the networking issue is resolved.</Text>
            </>
        ); 
    }

  return (
    <Dialog.Root {...rest}>
      <Portal>
        <Dialog.Backdrop />
        <Dialog.Positioner>
          <Dialog.Content>
            <Dialog.Header>
                <Dialog.Title>Authentication</Dialog.Title>
              </Dialog.Header>
            <Dialog.Body spaceY="4">
              {content}
              {isError && <ErrorAlert error={error}/>}
              {mutateIsError && <ErrorAlert error={mutateError}/>}
            </Dialog.Body>
            <Dialog.Footer>
            <Dialog.ActionTrigger asChild>
                <Button variant="outline">Cancel</Button>
            </Dialog.ActionTrigger>
            {COMPONENT_AUTH_TYPE.interactive === data.authType && <Button disabled={isPending || isError} asChild><a target="_self" href={url}>Authenticate <ExternalLinkIcon size="sm"/></a></Button>}
            <Button loading={mutateIsPending} onClick={() => mutate()}>Test Auth</Button>
            </Dialog.Footer>
            <Dialog.CloseTrigger asChild>
            <CloseButton size="sm" />
            </Dialog.CloseTrigger>
          </Dialog.Content>
        </Dialog.Positioner>
      </Portal>
    </Dialog.Root>
  )
});

type SyncDialogProps = {data: Pick<ComponentsApiJson, 'id' | 'type'>};

const syncDialog = createOverlay<SyncDialogProps>((props) => {
  const { data,  ...rest } = props

    const {mutate, isPending: mutateIsPending, isSuccess} = useMutation({
        mutationKey: ['syncPlays', data.id],
        mutationFn: (body: {type: 'full' | 'recent', wipe?: boolean}) => ky.post(`api/components/${data.id}/plays/historical`, {json: body})
    });

    useEffect(() => {
        if(isSuccess) {
            syncDialog.close('syncPlays');
        }
    },[isSuccess, syncDialog])

  return (
    <Dialog.Root {...rest}>
      <Portal>
        <Dialog.Backdrop />
        <Dialog.Positioner>
          <Dialog.Content>
            <Dialog.Header>
                <Dialog.Title>Sync Local Mirror</Dialog.Title>
              </Dialog.Header>
            <Dialog.Body spaceY="4">
              <Text>This component stores a <strong>local mirror</strong> of all of your Plays/Scrobbles.</Text>
              <Text>During duplicate detection, it queries this mirror instead of making API calls to {capitalizeWords(data.type)} so it depends on this mirror being in-sync.</Text>
              <Text>The local mirror is normally synced automatically when Multi-Scrobbler is started but can be manually initiated here.</Text>
              <List.Root>
                <List.Item mt="2">Use <Badge colorPalette="yellow" variant="surface">Full Sync</Badge> to initiate a full rebuild of the local mirror
                    <List.Root mt="1" ps="5">
                        <List.Item>This is <strong>append-only</strong> behavior that fills in missing Plays</List.Item>
                        <List.Item>This can take some time if you have many Plays/Scrobbles!</List.Item>
                        <List.Item>Use this if there are errors, "Synced" is "No", or a Recent Sync does not fix your issue.</List.Item>
                    </List.Root>
                </List.Item>
                <List.Item mt="2">Use <Badge colorPalette="red" variant="surface">Wipe &amp; Full Sync</Badge> to delete the entire local mirror first, then do a Full Sync
                    <List.Root mt="1" ps="5">
                        <List.Item>Use this if the mirror contains wrong data, like duplicate Plays, and you want to "reset" the mirror with a clean data set.</List.Item>
                    </List.Root>
                </List.Item>
                <List.Item mt="2">
                    Use <Badge colorPalette="blue" variant="surface">Recent Sync</Badge> to fill in the last ~100 Plays/Scrobbles
                    <List.Root mt="1" ps="5">
                        <List.Item>Useful for "catching up" Multi-Scrobbler if an outside service added, or made changes to, your recent history.</List.Item>
                    </List.Root>
                </List.Item>
              </List.Root>
            </Dialog.Body>
            <Dialog.Footer>
            <Dialog.ActionTrigger asChild>
                <Button variant="outline">Cancel</Button>
            </Dialog.ActionTrigger>
            <Button colorPalette="blue" variant="surface" loading={mutateIsPending} onClick={() => mutate({type: 'recent'})}>Recent Sync</Button>
            <Button colorPalette="yellow" variant="surface" loading={mutateIsPending} onClick={() => mutate({type: 'full'})}>Full Sync</Button>
            <Button colorPalette="red" variant="surface" loading={mutateIsPending} onClick={() => mutate({type: 'full', wipe: true})}>Wipe &amp; Full Sync</Button>
            </Dialog.Footer>
            <Dialog.CloseTrigger asChild>
            <CloseButton size="sm" />
            </Dialog.CloseTrigger>
          </Dialog.Content>
        </Dialog.Positioner>
      </Portal>
    </Dialog.Root>
  )
})

const stateIsStarted = (state: ComponentState): boolean => state <= COMPONENT_STATE.IGNORED;

const componentStateMenuItem = (Icon: IconType, value: string, name?: string) => (props: Pick<MenuItemProps, 'disabled'> = {}) => {
    return (<Menu.Item key={value} value={value} {...props}><Icon/><Box flex="1">{name ?? capitalize(value)}</Box></Menu.Item>);
}
const MenuItemRestart = componentStateMenuItem(RetryIcon, 'restart', 'Restart');
const MenuItemStop = componentStateMenuItem(PowerOffIcon, 'stop', 'Stop');
const MenuItemStart = componentStateMenuItem(PowerIcon, 'start', 'Start');
const MenuItemIgnore = componentStateMenuItem(EyeClosedIcon, 'ignore', 'Ignore')
const MenuItemMonitor = componentStateMenuItem(EyeIcon, 'monitor', 'Monitor');
const MenuItemAuth = componentStateMenuItem(UnlockIconRaw, 'auth', 'Authenticate...');
const MenuItemSync = componentStateMenuItem(SyncPlayIconRaw, 'syncHistorical', 'Sync Plays...');
const MenuItemJobCleanup = componentStateMenuItem(LuEraser, 'jobCleanup', 'Job Cleanup');

const primaryActionProps: ComponentProps<typeof PowerOffButton> = {
    margin: "1px",
    variant: "subtle",
    size: 'xs'
}

export const ComponentStateBadgeActionable = (props: Omit<ComponentProps<typeof ComponentStateBadge>, 'suffix' | 'data' | 'componentId'> & {
    componentId: number,
    data: ComponentProps<typeof ComponentStateBadge>['data'] & Pick<ComponentsApiJson, 'synced' | 'type' | 'mode'>}) => {
    const {
        componentId,
        live,
        ...rest
    } = props; 
    let suffix: React.JSX.Element | undefined;
    let primaryAction: React.JSX.Element | undefined;
    let menuElm: React.JSX.Element | undefined;
    let menuItems: React.JSX.Element[] = [];
    const badgeProps: BadgeProps = {};

    const {mutate, isPending, variables, isSuccess} = useMutation({
        mutationKey: ['stateChange', componentId],
        mutationFn: (action: ComponentStateBody['state']) => ky.post(`api/components/${componentId}/state`,{
            json: {state: action, reason: 'User initiated from UI'}
        })
    });

    const authFailure = useMemo(() => {
        for(const e of props.data.errors ?? []) {
            const authState = findAnyAuthError(e);
            if(authState[0] !== undefined) {
                return authState;
            }
        }
        return [undefined, false];
    },[props.data.errors]);

    switch(props.data.state) {
        case COMPONENT_STATE.RUNNING:
            primaryAction = <RetryButton onClick={() => mutate('restart')} disabled={isPending} {...primaryActionProps}/>
            menuItems = [<MenuItemStop/>,<MenuItemIgnore/>];
            break;
        case COMPONENT_STATE.IDLE:
            primaryAction = <PowerButton onClick={() => mutate('start')} disabled={isPending} {...primaryActionProps}/>
            menuItems = [<MenuItemStop/>,<MenuItemRestart/>,<MenuItemIgnore/>];
            break;
        case COMPONENT_STATE.IGNORED:
            primaryAction = <EyeButton onClick={() => mutate('monitor')} disabled={isPending} {...primaryActionProps}/>;
            menuItems = [<MenuItemStop/>,<MenuItemRestart/>,<MenuItemMonitor/>];
            break;
        case COMPONENT_STATE.STOPPED:
            primaryAction = <PowerButton onClick={() => mutate('start')} disabled={isPending} {...primaryActionProps}/>
            menuItems = [<MenuItemRestart/>];
            break;
        case COMPONENT_STATE.INITIALIZING:
            // no actions while init is occurring
            break;
        case COMPONENT_STATE.NOT_READY:
        case COMPONENT_STATE.ERROR:
            if(authFailure[0] !== undefined) {
                primaryAction = <UnlockButton onClick={() => dialog.open('auth', {data: {id: componentId, errors: props.data.errors, authType: props.data.authType}})}  disabled={isPending} {...primaryActionProps}/>;
                menuItems = [<MenuItemRestart/>];
            } else {
                primaryAction = <RetryButton onClick={() => mutate('restart')}  disabled={isPending} {...primaryActionProps}/>;
            }
            // no actions while init is occurring
            break;
        default:
            // otherwise generic start action for all non-running states
            primaryAction = <RetryButton onClick={() => mutate('restart')}  disabled={isPending} {...primaryActionProps}/>;
    }

    // NOT_READY/ERROR with an auth failure already have an unlock button
    const hasUnlockButton = authFailure[0] !== undefined && ([COMPONENT_STATE.NOT_READY,COMPONENT_STATE.ERROR] as ComponentState[]).includes(props.data.state);
    // interactive auth can be renewed before it fails
    const canAuth = authFailure[0] !== undefined || props.data.authType === COMPONENT_AUTH_TYPE.interactive;
    if(canAuth && !hasUnlockButton && props.data.state !== COMPONENT_STATE.INITIALIZING) {
        menuItems.push(<MenuItemAuth/>)
    }

    if(props.data.synced !== undefined) {
        menuItems.push(<MenuItemSync/>)
    }

    // job scrobble records only exist in Clients
    const isClient = props.data.mode === 'client';
    const {data: jobs} = useQuery({...tanQueries.jobs.list(), enabled: isClient});
    // records of deleted jobs can be left over after the Client has no jobs
    const {data: jobPlays} = useQuery({...tanQueries.mirrors.clientJobPlays(componentId), enabled: isClient});
    const hasJobs = jobs !== undefined && countComponentJobs(jobs, componentId) > 0;
    const hasJobPlays = jobPlays !== undefined && (jobPlays.total > 0 || jobPlays.task !== null);
    if(isClient && (hasJobs || hasJobPlays)) {
        menuItems.push(<MenuItemJobCleanup/>)
    }

    const menuCb = useCallback((select: MenuSelectionDetails) => {
        switch(select.value) {
            case 'auth':
                dialog.open('auth', {data: {id: componentId, errors: props.data.errors, authType: props.data.authType}});
                break;
            case 'syncHistorical':
                syncDialog.open('syncPlays', {data: {id: componentId, type: props.data.type}});
                break;
            case 'jobCleanup':
                clientJobPlaysDialog.open('jobCleanup', {componentId});
                break;
            default:
                mutate(select.value as ComponentStateBody['state']);
                break;
        }
    },[mutate, props.data.errors, componentId, props.data.authType]);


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

    return <ComponentStateBadge size="lg" maxWidth="fit-content" {...badgeProps} loading={isPending} separator suffix={suffix} {...rest}/>;
}

export const ComponentDetailedDesktop = (props: {data: ComponentsApiJson, live?: boolean}) => {
    let sleepingRender: React.JSX.Element | null = null;
    const {
        data,
        data: {
            warnings = [],
            errors = [],
            authed,
            authType,
            syncError
        }
    } = props;
    if(syncError !== undefined && syncError !== null) {
        warnings.push(syncError);
    }
    const isSource = isComponentSourceApiJson(data)
    if(isSource) {
        const {
            sleeping,
            wakeAt
        } = data;
        if(sleeping) {
            if(sleeping && wakeAt !== undefined) {
                const wakeDay = dayjs(wakeAt);
                const now = dayjs();
                sleepingRender = (
                    <Tooltip content={<Span>Will next poll Source for activity at {shortTodayAwareFormat(wakeDay)} (in {durationToHuman(dayjs.duration(wakeDay.diff(now, 'ms')))})</Span>}>
                        <IdleIcon animated cursor="pointer"/>
                    </Tooltip>
                )
            } else {
                sleepingRender = <IdleIcon/>;
            }
        }
    }
    const authFailure = useMemo(() => {
        if(authed) {
            return false;
        }
        for(const e of errors) {
            const aError = findAuthError(e);
            if(aError !== undefined && 'unrecoverable' in aError && aError.unrecoverable === true) {
                return true;
            }
        }
    },[errors, authed]);
    const target = React.useRef<HTMLDivElement>(null);
    const isWrapped = useIsWrapped(target);
    // reports a finished cleanup of job records even when its dialog is closed
    useClientJobPlaysEvents(data.id, data.mode === 'client');
    // keeps job counts current
    useJobEvents();
    return (
        <MSErrorBoundary>
        <dialog.Viewport />
        <syncDialog.Viewport />
        <clientJobPlaysDialog.Viewport />
        <Flex direction="row" wrap="wrap" style={{whiteSpace: 'break-spaces'}} truncate rowGap="4">
            <Wrap width="100%" ref={target}>
                <Box marginEnd="auto" truncate>
                    <MSComponentName data={data}/>
                    <MSComponentType data={data}/>
                </Box>
                <Stack alignItems={isWrapped ? 'flex-start' : 'flex-end'}>
                    <ComponentStateBadgeActionable size="lg" maxWidth="fit-content" componentId={data.id} data={data} />
                    <HStack style={{whiteSpace: 'break-spaces'}}>{sleepingRender}{data.status}</HStack>
                </Stack>
            </Wrap>
            <Flex justifyContent="flex-end" rowGap="6" flexDirection="row-reverse" wrap="wrap">
                <Box marginEnd="auto"><MSComponentStats {...props}/></Box>
            </Flex>
            {errors.length > 0 ? <>{errors.map(x => <ErrorAlert error={x}/>)}</> : undefined }
            {warnings.length > 0 ? <>{warnings.map(x => <ErrorAlert error={x} status="warning"/>)}</> : undefined }
            <MSErrorBoundary>{props.live ? <PlayersContainerFetchable nowPlaying={isSource ? undefined : true} data={data}/> : <PlayersContainer nowPlaying={isSource ? undefined : true} data={data} live={props.live}/>}</MSErrorBoundary>
            <MSErrorBoundary><ListContainerFilterable componentType={data.mode} componentId={data.id}/></MSErrorBoundary>
        </Flex>
        </MSErrorBoundary>
    )
}

const ComponentDetailedSkeleton = () => {
    return (
        <Flex direction="column" gap="6">
            <Flex justifyContent="flex-end" rowGap="6" wrap="wrap">
                <Box marginEnd="auto"><SkeletonText noOfLines={2}/></Box>
                <Stack alignItems="flex-end">
                <Skeleton height="2"/>
                </Stack>
            </Flex>
            <Flex justifyContent="flex-end" rowGap="6" flexDirection="row-reverse" wrap="wrap">
                <Card.Root bgColor="bg.subtle" size="sm">
                <Card.Header>Actions</Card.Header>
                <Card.Body>
                    <Skeleton height="2"/>
                    </Card.Body>
                    </Card.Root>
                <Box marginEnd="auto"><SkeletonText noOfLines={2}/></Box>
            </Flex>
            <ActivitySummarySkeleton/>
        </Flex>
    )
}

export const ComponentDetailedFetchable = (props: { componentId: number }) => {
    const { isPending, isError, data, error } = useQuery({
        ...tanQueries.components.single(props.componentId),
    });

    let rendered;
    if (data !== undefined) {
        rendered = <ComponentDetailedDesktop data={data} live />;
    } else if (isError) {
        rendered = <ErrorAlert error={error} />
    } else {
        rendered = <ComponentDetailedSkeleton />
    }

    const queryClient = useQueryClient();
    const client = useSSEContext<MsSseEvent>();
    useSSEAnyEvent(client, (payload) => {
        const event = asSseEvent(payload.data);
        if (event?.componentId === props.componentId) {
            switch (event.event) {
                case 'componentUpdate':
                    queryClient.setQueryData(tanQueries.components.single(props.componentId).queryKey, (old: ComponentCommonApiJson | undefined) => {
                        if(old === undefined) {
                            // don't create partial data if the full component hasn't been fetched yet
                            return old;
                        }
                        return { ...old, ...event.data };
                    });
            }
        }
    });

    return rendered;
}

export const ComponentDetailedRoutable = () => {
  const params = useParams();
  if(params.componentId === undefined) {
    return <ErrorAlert error={{message: 'Component is on a route with :componentId, cannot rendering anything!'}} />
  }

  return <ComponentDetailedFetchable componentId={Number.parseInt(params.componentId)}/>
}