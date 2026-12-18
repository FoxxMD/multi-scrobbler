import { Container, Stack, Heading, type MenuSelectionDetails, HStack, Dialog, Portal, CloseButton, Button, Text } from '@chakra-ui/react';
import { useSSEAnyEvent, useSSEContext } from '@flamefrontend/sse-runtime-react';
import { type InfiniteData, useInfiniteQuery, type UseInfiniteQueryResult, useMutation, useQueryClient } from '@tanstack/react-query';
import dayjs from 'dayjs';
import { type ComponentProps, useCallback, useMemo, useState } from "react";
import {asSseEvent, asCleanupSseEvent, type MsSseEvent, type PaginatedResponse, type PlayApiCommonDetailed, type QueryPlaysOptsJson, type QueryPlaysOptsJsonRefreshable } from '../../../core/Api.js';
import {actionContextSchema, type ComponentType, type QueueContext} from '../../../core/Atomic.js';
import { fetchPlaysPage, tanQueries, useQueryWatcher } from '../../queries/index.js';
import { ActivitySummarySkeleton } from '../ActivityDetail.js';
import { ErrorAlert } from '../ErrorAlert.js';
import { ListFilters, ListRefereshButton, getTodayRange } from './ListFilters.js';
import type { ActivityLogProps } from './ListParts.js';
import { NoPlayResults, VirtualizedListDynamic } from './VirtualListDynamic.js';
import { menuItem, type MenuItemRender } from '../buttonMenus/menuItemUtils.js';
import { RetryIcon } from '../icons/ChakraIcons.js';
import { PrimaryButtonMenu } from '../buttonMenus/ButtonMenu.js';
import ky from 'ky';
import * as z from "zod";
import { formOptions, useForm } from '@tanstack/react-form';
import { FormCheckbox, FormRadio, type RadioFormItem } from '../form/formComponents.js';
import { queryPlayOptsRefreshableToJson } from '../../utils/ComponentUtils.js';

export const ActivityList = (props: ActivityLogProps & Pick<UseInfiniteQueryResult, 'hasNextPage' | 'isFetchingNextPage' | 'fetchNextPage'>) => {

  const {
    data = [],
    sortBy = 'played',
  } = props;

  return <VirtualizedListDynamic {...props} data={data} sortBy={sortBy} />

  // if (render === 'accordian') {
  //   return <PlainAccordian data={data} sortBy={sortBy} {...props} />
  // }
  // if (render === 'virtNormal') {
  //   return <VirtualizedListNormal data={data} sortBy={sortBy} {...props} />
  // }
  // if (render === 'virtDynamic') {
  //   return <VirtualizedListDynamic {...props} data={data} sortBy={sortBy} />
  // }
  // if (render === 'virtExp') {
  //   return <VirtualizedListExp data={data} sortBy={sortBy} {...props} />
  // }
}


export const ListContainer = (props: ComponentProps<typeof ActivityList>) => {
  return <Container maxWidth="3xl"><ActivityList {...props} /></Container>
}

export const ListContainerFetchable = (props: { componentId: number, componentType: ComponentType, filters?: QueryPlaysOptsJsonRefreshable }) => {
  const {
    componentId,
    filters = {}
  } = props;
  const query: QueryPlaysOptsJsonRefreshable = filters; // { ...filters, order: 'desc', sort: 'playedAt' };
  const { 
    isPending, 
    isError, 
    data, 
    error,
    fetchNextPage,
    hasNextPage,
    isFetching,
    isFetchingNextPage,
    status
  } = useInfiniteQuery({
    queryKey: tanQueries.activities.list(componentId, query).queryKey,
    // query-key-factory types queryFn pageParam as never so we call the fetcher directly to get a typed (number) pageParam
    queryFn: (ctx) => fetchPlaysPage(componentId, query, ctx.pageParam),
    initialPageParam: 0,
  getNextPageParam: (lastPage, allPages, lastPageParam) => {
    if (lastPage.data.length < lastPage.meta.limit) {
      return undefined
    }
    return lastPage.meta.offset + lastPage.meta.limit
  },
  });

  const queryJson = queryPlayOptsRefreshableToJson(query);

  const allPlays = useMemo(() => data === undefined ? [] : data.pages.flatMap(x => x.data).filter(x => x !== null && x !== undefined),[data]);

    const queryClient = useQueryClient();
    const client = useSSEContext<MsSseEvent>();
    useSSEAnyEvent(client, (payload) => {
        const purged = asCleanupSseEvent(payload.data);
        if (purged?.event === 'playsPurged' && purged.componentId === componentId) {
            // many plays were compacted or deleted at once, refetch instead of patching
            queryClient.invalidateQueries({queryKey: tanQueries.activities.list(componentId, query).queryKey});
            return;
        }
        const event = asSseEvent(payload.data);
        if (event?.componentId === componentId) {
            switch (event.event) {
              case 'playInsert':
                { 
                  const componentData = event;
                console.debug(`[Insert Check ${componentData.data.uid}] Recieved playInsert for Component ${componentId}, checking if Play can be inserted...`);
                if(playInWindow(componentData.data, queryJson)) {
                  queryClient.setQueryData(tanQueries.activities.list(componentId, query).queryKey, (old: InfiniteData<PaginatedResponse<PlayApiCommonDetailed>, unknown> | undefined) => {
                      return old === undefined ? old : insertInfinitePlay(componentData.data, old);
                  });
                } 
              } break;
              case 'playDelete':
                {
                    queryClient.setQueryData(tanQueries.activities.list(componentId, query).queryKey, (old: InfiniteData<PaginatedResponse<PlayApiCommonDetailed>, unknown> | undefined) => {
                      if(old === undefined) {
                        return old;
                      }
                      const componentData = event;
                      // playDelete events don't happen outside of ui the except for retention cleanup
                      // and its unlikely the user would have fetched data during a retention cleanup event
                      //
                      // so its likey this data will actually be updated so we optimistically build the new data even though we don't know
                      // for sure that any page actually has our uid
                      const newQueryData: InfiniteData<PaginatedResponse<PlayApiCommonDetailed>, unknown> = {
                        pages: [],
                        pageParams: [...old.pageParams]
                      };
                      for(const p of old.pages) {
                        const newPageData = p.data.filter(x => x.uid !== componentData.data.uid);
                        if(newPageData.length !== p.data.length) {
                          newQueryData.pages.push({...p, data: newPageData});
                        } else {
                          newQueryData.pages.push(p);
                        }
                      }
                      return newQueryData;
                  });
                }
            }
        }
    });

  let rendered;
  if (isPending) {
    rendered = <Stack width="100%"><ActivitySummarySkeleton /><ActivitySummarySkeleton /><ActivitySummarySkeleton /></Stack>;
  } else if (isError) {
    rendered = <ErrorAlert error={error} />
  } else if(!isFetching && allPlays.length === 0) {
    rendered = <NoPlayResults type="empty"/>
  } else {
    rendered = <ActivityList 
    total={data?.pages.length > 0 ? data.pages[0].meta.total : undefined}
    hasNextPage={hasNextPage}
    fetchNextPage={fetchNextPage}
    isFetchingNextPage={isFetchingNextPage}
    data={allPlays}
    live
    {...props}
    sortBy="played"
    query={queryJson} />;
  }

  return rendered;
}

/** this is based on the assumption data is always playedAt descending */
const insertInfinitePlay = (data: PlayApiCommonDetailed, queryData: InfiniteData<PaginatedResponse<PlayApiCommonDetailed>, unknown>): InfiniteData<PaginatedResponse<PlayApiCommonDetailed>, unknown> => {
  const newQueryData: InfiniteData<PaginatedResponse<PlayApiCommonDetailed>, unknown> = {
    pages: [],
    pageParams: [...queryData.pageParams]
  };
  console.debug(`[Insert Page Index ${data.uid}] Trying to insert Play...`);
  const playedAt = dayjs(data.play.data.playDate);

  let pageIndex = 0;
  let inserted = false;
  for (const p of queryData.pages) {
    if(inserted === true) {
      newQueryData.pages.push(p);
      continue;
    }
    let beforeIndex: number | undefined;
    try {
      beforeIndex = p.data.findIndex(x => dayjs(x.play.data.playDate).isBefore(playedAt));
    } catch (e) {
      console.warn(new Error(`[Insert Page Index ${data.uid}] Error while trying to find index for existing data insert`, { cause: e }));
    }
    if (beforeIndex === -1 || beforeIndex === undefined) {
      if (!inserted) {
        const first = p.data[0]?.playedAt;
        const last = p.data[p.data.length - 1]?.playedAt;
        console.debug(`[Insert ${data.uid}] Play playedAt ${data.play.data.playDate} not between ranges on page ${pageIndex}: ${first} to ${last}`);
      }
      newQueryData.pages.push(p);
    } else {
      const first = p.data[0].playedAt;
      const last = p.data[p.data.length - 1].playedAt;
      console.debug(`[Insert ${data.uid}] Play playedAt ${data.play.data.playDate} between ranges on page ${pageIndex}: ${first} to ${last}, inserting at index ${beforeIndex}`);
      inserted = true;
      const {
        data: playData,
        meta
      } = p;
      newQueryData.pages.push({
        meta,
        data: [...playData.slice(0, beforeIndex),
        {
          ...data,
          // @ts-expect-error only used for inserts in this context
          isNew: true
        }
          , ...playData.slice(beforeIndex)]
      });
    }
    pageIndex++;
  }

  return newQueryData;
}

const playInWindow = (data: PlayApiCommonDetailed, query: QueryPlaysOptsJson): boolean => {
  if (query.jobId === 'null' || query.jobId === null) {
    const jobId = (data as {jobId?: number | null}).jobId ?? (data.play.meta as {jobId?: number}).jobId;
    if (jobId !== undefined && jobId !== null) {
      console.debug(`[Insert Check ${data.uid}] Play is from an import/export job, which are hidden`);
      return false;
    }
  }
  if (query.state !== undefined && !query.state.includes(data.state)) {
    console.debug(`[Insert Check ${data.uid}] Play is in state ${data.state} not included in current filters of ${query.state.join(',')}`);
    return false;
  }
  if (query.text !== undefined) {
    let someFound = false;
    for (const t of query.text) {
      if (data.play.data.track?.name.toLocaleLowerCase().includes(t)) {
        someFound = true;
        break;
      }
      if ((data.play.data.artists ?? []).some(x => x.name.toLocaleLowerCase().includes(t))) {
        someFound = true;
      }
    }
    if (!someFound) {
      console.debug(`[Insert Check ${data.uid}] Play does not match current phrase filters`);
      return false;
    }
  }
  const played = dayjs(data.play.data.playDate);
  if (query.playedAt?.type === 'between' && (
    !played.isAfter(dayjs(query.playedAt.range[0]))
    || !played.isBefore(dayjs(query.playedAt.range[1])))) {
      console.debug(`[Insert Check ${data.uid}] Play playedAt ${data.play.data.playDate} is not between filter date range of ${query.playedAt.range[0]} and ${query.playedAt.range[1]}`);
    return false;
  }
  // TODO playedAt with comparisons that aren't between
  return true;
}

// each Play may have been queued with its own dupe checks (IE an export without one), so the default keeps them
const ownOrSet = z.enum(['own', 'yes', 'no']);
const bulkContextSchema = actionContextSchema.extend({dupeCheck: ownOrSet, upstreamCheck: ownOrSet});
const ownOrSetItems: RadioFormItem[] = [
  {value: 'own', label: "Each Play's own"},
  {value: 'yes', label: 'Yes'},
  {value: 'no', label: 'No'},
];
const ownOrSetValue = (x: z.infer<typeof ownOrSet>): boolean | undefined => x === 'own' ? undefined : x === 'yes';

const opts = formOptions.strictSchema(bulkContextSchema, {
        defaultValues: {
            transform: true,
            dupeCheck: 'own',
            upstreamCheck: 'own',
            useCache: true,
            action: 'failures'
        },
        validators: [{
            run: bulkContextSchema,
            triggers: [],
        }],
});

const playTypeRadioItems: RadioFormItem[] = [
  {value: 'all', label: 'All Plays'},
  {value: 'failures', label: 'Only Unsuccessful Plays'}
];

const RetryWithDialog = (props: { open: boolean, setOpen: (open: boolean) => void, onSubmit: (vals: QueueContext & {action: 'all' | 'failures'}) => void }) => {
    const form = useForm({
        ...opts,
        onSubmit: ({ validatorOutputs }) => {
            const {dupeCheck, upstreamCheck, ...rest} = validatorOutputs[0];
            props.onSubmit({...rest, dupeCheck: ownOrSetValue(dupeCheck), upstreamCheck: ownOrSetValue(upstreamCheck)});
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
                            <Stack gap="3">
                            <Text mb="3">
                                Retry <strong>all Plays shown</strong> using the options below:
                            </Text>
                                <form.Field
                                    name="action"
                                    // @ts-expect-error don't know how to fix this yet
                                    children={(field) => (<FormRadio field={field} label="Plays to Retry" items={playTypeRadioItems}/>)}
                                />
                                <form.Field
                                    name="transform"
                                    children={(field) => (<FormCheckbox field={field} label="Transform?"/>)}
                                />
                                <form.Field
                                    name="dupeCheck"
                                    // @ts-expect-error same as action
                                    children={(field) => (<FormRadio field={field} label="Check for Duplicate?" items={ownOrSetItems}/>)}
                                />
                                <form.Field
                                    name="upstreamCheck"
                                    // @ts-expect-error same as action
                                    children={(field) => (<FormRadio field={field} label="Check the service for Duplicates?" items={ownOrSetItems}/>)}
                                />
                                <form.Field
                                    name="useCache"
                                    children={(field) => (<FormCheckbox field={field} label="Use Cache?"/>)}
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


const MenuRetryFailures = menuItem(RetryIcon, 'failures', 'Retry All Unsuccessful');
const MenuRetryAll = menuItem(RetryIcon, 'all', 'Retry All');
const MenuRetryWith = menuItem(RetryIcon, 'allWith', 'Retry All With...');
const menuItems: MenuItemRender[] = [
  (extra) => <MenuRetryFailures {...extra}/>,
  (extra) => <MenuRetryAll color="fg.error" _hover={{ bg: "bg.error", color: "fg.error" }} {...extra}/>,
  (extra) => <MenuRetryWith {...extra}/>
];

// instanced so that today's range is updated on component mount
const defaultFilter = (): QueryPlaysOptsJsonRefreshable => ({
    playedAt: {
      type: 'between',
      range: getTodayRange(),
      inclusive: true
    },
    order: 'desc',
    sort: 'playedAt',
    // scrobbles from import/export jobs can flood a client's list, hidden until asked for
    jobId: 'null'
});

export const ListContainerFilterable = (props: { componentId: number, componentType: ComponentType }) => {
  const { componentType } = props;
  const [filters, setFilter] = useState<QueryPlaysOptsJsonRefreshable>(defaultFilter);
  const primaryRefresh = <ListRefereshButton size="md" componentId={props.componentId} filters={filters} variant="subtle" />;
  const { isFetching: isListFetching } = useQueryWatcher(tanQueries.activities.list(props.componentId, filters).queryKey)
  const [retryOpen, setRetryOpen] = useState(false);

  const { mutate, isPending, variables, isSuccess } = useMutation({
    mutationKey: ['retryBulk', props.componentId, filters],
    // eslint-disable-next-line arrow-body-style
    mutationFn: (data: { action: string, context?: QueueContext }) => {
      // server expects real query opts, not UI-only states like 'failed TBR' (same conversion used when listing plays)
      const derived = queryPlayOptsRefreshableToJson(filters);
      return ky.post<{ filters: QueryPlaysOptsJson, context?: QueueContext }>(`api/components/${props.componentId}/plays/queue`, {
        json: {
          filters: {
            ...derived,
            state: data.action === 'failures' ? ['failed'] : derived.state
          },
          context: data.context
        }
      });
    }
  });

  const menuCb = useCallback((value: MenuSelectionDetails) => { 
    switch(value.value) {
      case 'failures':
        mutate({action: 'failures'});
        break;
      case 'all':
        mutate({action: 'all'});
        break;
      case 'allWith':
        setRetryOpen(true);
        break;
    }
  }, [mutate]);

  return (
    <Stack width="100%" gap="4">
      <RetryWithDialog open={retryOpen} setOpen={setRetryOpen} onSubmit={(vals) => mutate({action: vals.action, context: vals})}/>
      <Heading size="3xl" width="100%">
        <HStack>
          {componentType === 'source' ? 'Plays' : 'Scrobbles'}
          <PrimaryButtonMenu primary={primaryRefresh} menuItems={menuItems} menuCallback={menuCb} menuButtonProps={{ size: 'md' }} disabled={isListFetching || isPending} />
        </HStack>
      </Heading>
      <ListFilters componentType={componentType} filters={filters} onChange={setFilter} />
      <ListContainerFetchable {...props} filters={filters} />
    </Stack>
  )
}