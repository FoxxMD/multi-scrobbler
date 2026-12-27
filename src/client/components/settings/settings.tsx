import { useCallback, useState } from "react"
import {
    VStack,
    SegmentGroup,
    Group,
    Box,
    Button,
    Tabs,
    Field,
    NativeSelect,
    Stack,
    Text,
    Dialog,
    Portal,
    CloseButton,
    List
} from "@chakra-ui/react"
import { useTheme } from "next-themes"
import { BsCircleHalf } from "react-icons/bs";
import { LuMoon, LuSun } from "react-icons/lu"
import { CheckIcon, makeChakraIcon } from "../icons/ChakraIcons";
import { useMutation, useQuery } from "@tanstack/react-query";
import ky from "ky";
import type { CacheClearType, OrphanedComponentJson } from "../../../core/Api";
import { EphemeralElement } from "../Badges";
import { AccountSettings } from "../auth/Auth";
import { PublicDashboardSettingsFetchable } from "./PublicDashboardSettings";
import dayjs from "dayjs";
import { DATE_FORMATS, TIME_FORMATS, dayjsTimeFormat, formatNumericDate, useDateFormat, useTimeFormat, baseUrl } from "../../utils/index";
import { toaster } from "../Toaster";
import { apiErrorMessage } from "../jobs/jobUtils";

const DarkIcon = makeChakraIcon(LuMoon);
const LightIcon = makeChakraIcon(LuSun);
const SystemIcon = makeChakraIcon(BsCircleHalf);

// day > 12 so the example makes field order unambiguous
const EXAMPLE_DATE = {year: new Date().getFullYear(), month: 12, day: 31};

const PrefSelect = <T extends string>(props: {label: string, value: T | null, onChange: (val: T | null) => void, browserExample: string, options: {value: T, label: string}[]}) => (
    <Field.Root width="max-content">
        <Field.Label>{props.label}</Field.Label>
        <NativeSelect.Root size="sm">
            <NativeSelect.Field value={props.value ?? ''} onChange={(e) => props.onChange(e.currentTarget.value === '' ? null : e.currentTarget.value as T)}>
                <option value="">Browser Default ({props.browserExample})</option>
                {props.options.map(x => <option key={x.value} value={x.value}>{x.label}</option>)}
            </NativeSelect.Field>
            <NativeSelect.Indicator />
        </NativeSelect.Root>
    </Field.Root>
);

const EXAMPLE_TIME = dayjs().hour(14).minute(5).second(0);

const DateTimeFormatSelects = () => {
    const [datePref, setDatePref] = useDateFormat();
    const [timePref, setTimePref] = useTimeFormat();
    return (
        <>
            <PrefSelect label="Date Format" value={datePref} onChange={setDatePref}
                browserExample={formatNumericDate(null, EXAMPLE_DATE)}
                options={DATE_FORMATS.map(x => ({value: x, label: `${x} (${formatNumericDate(x, EXAMPLE_DATE)})`}))}/>
            <PrefSelect label="Time Format" value={timePref} onChange={setTimePref}
                browserExample={EXAMPLE_TIME.format(dayjsTimeFormat(null))}
                options={TIME_FORMATS.map(x => ({value: x, label: `${x === '12h' ? '12 Hour' : '24 Hour'} (${EXAMPLE_TIME.format(dayjsTimeFormat(x))})`}))}/>
        </>
    );
}

const OrphanedPlaysCleanup = () => {
    const [confirming, setConfirming] = useState(false);
    const orphaned = useQuery({
        queryKey: ['orphanedComponents'],
        queryFn: () => ky.get('components/orphaned', {baseUrl}).json<OrphanedComponentJson[]>(),
    });
    const cleanup = useMutation({
        // large histories take longer than ky's default timeout
        mutationFn: (ids: number[]) => ky.post('components/orphaned/cleanup', {baseUrl, json: {ids}, timeout: false}).json<{deleted: number}>(),
        onSuccess: ({deleted}) => toaster.create({type: 'success', title: `Deleted ${deleted.toLocaleString()} Plays`}),
        onError: (e) => toaster.create({type: 'error', title: 'Could not delete Plays', description: apiErrorMessage(e)}),
        onSettled: () => {
            setConfirming(false);
            return orphaned.refetch();
        },
    });
    const items = orphaned.data ?? [];
    return (
        <Stack gap="3" alignItems="flex-start">
            <Text fontWeight="semibold">Removed Sources and Clients</Text>
            <Text textStyle="sm" color="fg.muted">Delete the history of Sources and Clients that are no longer running.</Text>
            {orphaned.isError ? <Text textStyle="sm" color="fg.warning">{apiErrorMessage(orphaned.error)}</Text> : null}
            {orphaned.isSuccess && items.length === 0 ? <Text textStyle="sm">Nothing to clean up.</Text> : null}
            <Button colorPalette="red" variant="outline" loading={orphaned.isFetching} disabled={items.length === 0} onClick={() => setConfirming(true)}>
                Delete Removed History...
            </Button>
            <Dialog.Root role="alertdialog" unmountOnExit open={confirming} onOpenChange={(e) => {
                if (!cleanup.isPending) {
                    setConfirming(e.open);
                }
            }}>
                <Portal>
                    <Dialog.Backdrop/>
                    <Dialog.Positioner>
                        <Dialog.Content>
                            <Dialog.CloseTrigger asChild>
                                <CloseButton disabled={cleanup.isPending}/>
                            </Dialog.CloseTrigger>
                            <Dialog.Header>
                                <Dialog.Title>Delete Removed History</Dialog.Title>
                            </Dialog.Header>
                            <Dialog.Body>
                                <Stack gap="3">
                                    <Text textStyle="sm">All Plays for these will be permanently deleted:</Text>
                                    <List.Root ps="5" textStyle="sm">
                                        {items.map(x => <List.Item key={x.id}>{x.name} ({x.type} {x.mode}): {x.plays.toLocaleString()} Plays</List.Item>)}
                                    </List.Root>
                                    <Text textStyle="sm" color="fg.warning">This includes any that are disabled or have a configuration error. If you want to keep one, fix it and restart first.</Text>
                                </Stack>
                            </Dialog.Body>
                            <Dialog.Footer>
                                <Button variant="outline" disabled={cleanup.isPending} onClick={() => setConfirming(false)}>Cancel</Button>
                                <Button colorPalette="red" loading={cleanup.isPending} onClick={() => cleanup.mutate(items.map(x => x.id))}>Delete</Button>
                            </Dialog.Footer>
                        </Dialog.Content>
                    </Dialog.Positioner>
                </Portal>
            </Dialog.Root>
        </Stack>
    );
}

export const SettingsContainer = () => {
    const { resolvedTheme, setTheme, theme } = useTheme();
    const setThemeCB = useCallback((val: string) => {
        switch(val) {
            case 'system':
                setTheme('system');
                localStorage.removeItem('theme');
                break;
            case 'dark':
                setTheme('dark');
                break;
            case 'light':
                setTheme('light');
                break;
        }
    },[setTheme]);

    const {mutate, isPending, variables, isSuccess} = useMutation({
        mutationFn: (clearType: CacheClearType) => ky.delete(`api/cache/${clearType}`)
    });

    return (
        <Tabs.Root defaultValue="account" lazyMount unmountOnExit width="full">
            <Tabs.List>
                <Tabs.Trigger value="account">Account</Tabs.Trigger>
                <Tabs.Trigger value="appearance">Appearance</Tabs.Trigger>
                <Tabs.Trigger value="publicDashboard">Public Dashboard</Tabs.Trigger>
                <Tabs.Trigger value="cleanup">Cleanup</Tabs.Trigger>
            </Tabs.List>
            <Tabs.Content value="account" pt="8">
                <AccountSettings/>
            </Tabs.Content>
            <Tabs.Content value="appearance" pt="8">
            <VStack alignItems="flex-start" gap="10">
                <SegmentGroup.Root size="md" value={theme === 'system' ? 'system' : resolvedTheme} onValueChange={(val) => val.value !== null && setThemeCB(val.value)}>
                    <SegmentGroup.Indicator />
                    <SegmentGroup.Item key="dark" value="dark">
                        <SegmentGroup.ItemText>Dark <DarkIcon/></SegmentGroup.ItemText>
                        <SegmentGroup.ItemHiddenInput />
                    </SegmentGroup.Item>
                    <SegmentGroup.Indicator />
                    <SegmentGroup.Item key="light" value="light">
                        <SegmentGroup.ItemText>Light <LightIcon/></SegmentGroup.ItemText>
                        <SegmentGroup.ItemHiddenInput />
                    </SegmentGroup.Item>
                    <SegmentGroup.Indicator />
                    <SegmentGroup.Item key="system" value="system">
                        <SegmentGroup.ItemText>System <SystemIcon/></SegmentGroup.ItemText>
                        <SegmentGroup.ItemHiddenInput />
                    </SegmentGroup.Item>
                </SegmentGroup.Root>
                <DateTimeFormatSelects/>
            </VStack>
            </Tabs.Content>
            <Tabs.Content value="publicDashboard" pt="8">
                <PublicDashboardSettingsFetchable/>
            </Tabs.Content>
            <Tabs.Content value="cleanup" pt="8">
            <VStack alignItems="flex-start" gap="10">
            <Box>
            <Group attached>
                <Button colorPalette="red"
                 loading={isPending && variables === 'external-api'}
                 loadingText="Clearing..."
                 disabled={isPending}
                 onClick={() => mutate('external-api')}
                 variant="outline">
                    Clear External API Cache {isSuccess && variables === 'external-api' && <EphemeralElement expires={2000}><CheckIcon/></EphemeralElement>}
                </Button>
                <Button colorPalette="red" 
                loading={isPending && variables === 'transforms'} 
                loadingText="Clearing..."
                disabled={isPending}
                onClick={() => mutate('transforms')}
                variant="outline">
                    Clear Transform Cache {isSuccess && variables === 'transforms' && <EphemeralElement expires={2000}><CheckIcon/></EphemeralElement>}
                </Button>
            </Group>
            </Box>
            <OrphanedPlaysCleanup/>
            </VStack>
            </Tabs.Content>
        </Tabs.Root>
    )
}