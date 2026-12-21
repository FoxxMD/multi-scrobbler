import { Alert, Box, Button, Card, Checkbox, Code, Collapsible, Container, Field, Fieldset, FileUpload, Flex, Heading, HStack, Input, RadioGroup, Link as ChakraLink, Progress, SkeletonText, Separator, Stack, Text } from '@chakra-ui/react';
import { formOptions, useForm } from "@tanstack/react-form";
import { useMutation, useQuery } from '@tanstack/react-query';
import dayjs from 'dayjs';
import ky from 'ky';
import { useEffect, useRef, useState } from 'react';
import { LuUpload } from 'react-icons/lu';
import { useNavigate } from "react-router-dom";
import * as z from "zod";
import { EXPORT_QUEUE_LIMIT_DEFAULT, EXPORT_QUEUE_LIMIT_MAX, JOB_IMPORT_OVERLAPS, type JobApiJson, type JobCreate, type JobExportOrder, type JobImportOverlap, type JobOptionsApiJson } from "../../../core/Job";
import { tanQueries } from "../../queries";
import { baseUrl } from "../../utils";
import { ErrorAlert } from "../ErrorAlert";
import { FormCheckbox, FormFieldErrors, FormNativeSelect, FormNumberInput, FormRadio, type RadioFormItem, type SelectFormGroup } from "../form/formComponents";
import { TextMuted } from "../TextMuted";
import { toaster } from "../Toaster";
import { JobBackButton } from "./JobList";
import { apiErrorMessage, BURST_MODE_LABELS, BURST_MODES, type BurstMode, burstModeOptions, DataIssueChecks, useSetJob, YoloAlert } from "./jobUtils";
import { BurstsInfo, DuplicateCheckInfo, SkipBadTimestampsInfo, YoloInfo } from "./jobInfo";
import { InfoPopover } from '../ToggleTip';
import { DATA_ISSUES_DOCS, MirrorIssuesPreview } from "../mirrors/MirrorIssues";

type CreatedJob = JobApiJson & { startError?: string };
type Source = 'component' | 'upload' | 'existing' | 'mirror';
type TransformsKind = 'none' | 'preset' | 'component';

export const TRANSFER_DOCS = 'docs/transfer/overview/';
export const JOB_PLAY_STATE_DOCS = 'docs/configuration/transforms/#play-state-control-jobs';

const formSchema = z.object({
    name: z.string().trim().min(1, 'Name is required').max(100),
    source: z.enum(['component', 'upload', 'existing', 'mirror']),
    /** mirror to export from, for source 'mirror' */
    exportMirror: z.string(),
    componentId: z.string(),
    file: z.instanceof(File).nullable(),
    existingFile: z.string(),
    /** 'new' or a mirror id */
    mirror: z.string(),
    mirrorName: z.string(),
    overlap: z.enum(JOB_IMPORT_OVERLAPS),
    /** replace into an existing mirror deletes Plays, the user has to say so */
    confirmReplace: z.boolean(),
    range: z.enum(['all', 'custom']),
    /** datetime-local values */
    from: z.string(),
    to: z.string(),
    /** null = the server default for the source */
    persistInputs: z.boolean().nullable(),
    /** component ids */
    targets: z.array(z.number()),
    exportOrder: z.enum(['asc', 'desc']),
    exportQueueLimit: z.number().int().min(1, 'At least 1').max(EXPORT_QUEUE_LIMIT_MAX, `At most ${EXPORT_QUEUE_LIMIT_MAX}`),
    exportYolo: z.boolean(),
    upstreamCheck: z.boolean(),
    exportDiscarded: z.boolean(),
    exportSkipBadTimestamps: z.boolean(),
    bursts: z.enum(BURST_MODES),
    transforms: z.enum(['none', 'preset', 'component']),
    preset: z.string(),
    /** `componentId:hook` */
    transformComponent: z.string(),
    start: z.boolean(),
}).superRefine((v, ctx) => {
    if (v.source === 'component' && v.componentId === '') {
        ctx.addIssue({code: 'custom', path: ['componentId'], message: 'Choose a Source or Client'});
    }
    if (v.source === 'upload' && v.file === null) {
        ctx.addIssue({code: 'custom', path: ['file'], message: 'Choose an export file'});
    }
    if (v.source === 'existing' && v.existingFile === '') {
        ctx.addIssue({code: 'custom', path: ['existingFile'], message: 'Choose a file'});
    }
    if (v.source === 'mirror' && v.exportMirror === '') {
        ctx.addIssue({code: 'custom', path: ['exportMirror'], message: 'Choose a mirror'});
    }
    if (v.source === 'mirror' && v.targets.length === 0) {
        ctx.addIssue({code: 'custom', path: ['targets'], message: 'Choose at least one Client to export to'});
    }
    if (v.source !== 'mirror' && v.mirror === 'new' && v.mirrorName.trim() === '') {
        ctx.addIssue({code: 'custom', path: ['mirrorName'], message: 'Name the new mirror'});
    }
    if (v.source !== 'mirror' && v.mirror !== 'new' && v.overlap === 'replace' && !v.confirmReplace) {
        ctx.addIssue({code: 'custom', path: ['confirmReplace'], message: 'Confirm that Plays in the mirror will be deleted'});
    }
    if (v.range === 'custom' && v.from !== '' && v.to !== '' && !dayjs(v.from).isBefore(dayjs(v.to))) {
        ctx.addIssue({code: 'custom', path: ['to'], message: 'Must be after From'});
    }
    if (v.targets.length > 0 && v.transforms === 'preset' && v.preset === '') {
        ctx.addIssue({code: 'custom', path: ['preset'], message: 'Choose a preset'});
    }
    if (v.targets.length > 0 && v.transforms === 'component' && v.transformComponent === '') {
        ctx.addIssue({code: 'custom', path: ['transformComponent'], message: 'Choose transforms to copy'});
    }
}).transform((v): { payload: JobCreate, file?: File } => {
    let importFrom: JobCreate['importFrom'];
    switch (v.source) {
        case 'component':
            importFrom = {componentId: Number.parseInt(v.componentId)};
            break;
        case 'upload':
            importFrom = {upload: true};
            break;
        case 'existing':
            importFrom = {existingFile: v.existingFile};
            break;
        default:
            importFrom = {mirrorId: Number.parseInt(v.exportMirror)};
    }
    let mirror: JobCreate['mirror'];
    if (v.source !== 'mirror') {
        mirror = v.mirror === 'new'
            ? {new: {name: v.mirrorName.trim()}}
            : {id: Number.parseInt(v.mirror)};
    }
    let transforms: JobCreate['transforms'];
    if (v.targets.length > 0 && v.transforms === 'preset') {
        transforms = {preset: v.preset};
    } else if (v.targets.length > 0 && v.transforms === 'component') {
        const [componentId, hook] = v.transformComponent.split(':');
        transforms = {componentId: Number.parseInt(componentId), hook: hook as 'preCompare' | 'postCompare'};
    }
    return {
        payload: {
            name: v.name,
            importFrom,
            mirror,
            // a new mirror has nothing to replace
            overlap: v.source === 'mirror' || v.mirror === 'new' ? undefined : v.overlap,
            range: v.range === 'all' ? 'all' : {
                from: v.from === '' ? undefined : dayjs(v.from).toISOString(),
                // datetime-local has minute precision, include the whole minute
                to: v.to === '' ? undefined : dayjs(v.to).endOf('minute').toISOString(),
            },
            persistInputs: v.source === 'mirror' ? undefined : v.persistInputs ?? undefined,
            targets: v.targets,
            exportOrder: v.exportOrder,
            exportQueueLimit: v.exportQueueLimit,
            exportYolo: v.exportYolo,
            upstreamCheck: v.upstreamCheck,
            exportDiscarded: v.exportDiscarded,
            exportSkipBadTimestamps: v.exportSkipBadTimestamps,
            ...burstModeOptions(v.bursts),
            transforms,
            start: v.start,
        },
        file: v.source === 'upload' && v.file !== null ? v.file : undefined,
    };
});
type FormOutput = z.output<typeof formSchema>;

/** XMLHttpRequest because fetch can't report upload progress in every browser */
const uploadJob = (payload: JobCreate, file: File, onProgress: (fraction: number) => void, signal: AbortSignal): Promise<CreatedJob> => new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    signal.addEventListener('abort', () => xhr.abort());
    xhr.onabort = () => reject(new Error('Upload cancelled'));
    // relative to <base href>, like ky's baseUrl
    xhr.open('POST', `${baseUrl}jobs`);
    xhr.upload.onprogress = (e) => {
        if (e.lengthComputable) {
            onProgress(e.loaded / e.total);
        }
    };
    xhr.onload = () => {
        let body: unknown;
        try {
            body = JSON.parse(xhr.responseText);
        } catch {
            body = undefined;
        }
        if (xhr.status >= 200 && xhr.status < 300 && body !== undefined) {
            resolve(body as CreatedJob);
            return;
        }
        if (xhr.status === 413) {
            reject(new Error('The file is larger than the server (or a reverse proxy in front of it) accepts. Place it in the imports folder instead.'));
            return;
        }
        const msg = body !== null && typeof body === 'object' && 'error' in body && typeof body.error === 'string' ? body.error : `Upload failed (HTTP ${xhr.status})`;
        reject(new Error(msg));
    };
    xhr.onerror = () => reject(new Error('Upload failed: the connection was interrupted'));
    const data = new FormData();
    data.append('payload', JSON.stringify(payload));
    data.append('file', file);
    xhr.send(data);
});

/** Stages the transforms choice would copy, undefined when nothing is chosen */
const chosenStages = (options: JobOptionsApiJson, kind: TransformsKind, preset: string, transformComponent: string): unknown[] | undefined => {
    if (kind === 'preset') {
        return options.presets.find(x => x.name === preset)?.stages;
    }
    if (kind === 'component') {
        const [id, hook] = transformComponent.split(':');
        return options.componentTransforms.find(x => x.componentId.toString() === id)?.[hook as 'preCompare' | 'postCompare'];
    }
    return undefined;
}

const formatSize = (bytes: number) => bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.ceil(bytes / 1024)} KB`;

export interface JobCreateFormProps {
    options: JobOptionsApiJson
    onSubmit: (vals: FormOutput) => void
    isSubmitting?: boolean
    uploadProgress?: number
}

export const JobCreateForm = (props: JobCreateFormProps) => {
    const {options, onSubmit, isSubmitting = false, uploadProgress} = props;
    const firstComponent = options.importComponents[0];

    const form = useForm({
        ...formOptions.strictSchema(formSchema, {
            defaultValues: {
                name: firstComponent !== undefined ? `${firstComponent.name} import` : 'Last.fm import',
                source: (firstComponent !== undefined ? 'component' : 'upload') as Source,
                componentId: firstComponent?.componentId.toString() ?? '',
                file: null as File | null,
                existingFile: options.importFiles[0]?.name ?? '',
                exportMirror: options.mirrors[0]?.id.toString() ?? '',
                mirror: 'new',
                mirrorName: firstComponent?.name ?? 'Last.fm',
                overlap: 'skip' as JobImportOverlap,
                confirmReplace: false,
                range: 'all' as 'all' | 'custom',
                from: '',
                to: '',
                persistInputs: null as boolean | null,
                targets: [] as number[],
                exportOrder: 'desc' as JobExportOrder,
                exportQueueLimit: EXPORT_QUEUE_LIMIT_DEFAULT,
                exportYolo: false,
                upstreamCheck: true,
                exportDiscarded: false,
                exportSkipBadTimestamps: false,
                bursts: 'send' as BurstMode,
                transforms: 'none' as TransformsKind,
                preset: options.presets[0]?.name ?? '',
                transformComponent: options.componentTransforms[0] !== undefined ? `${options.componentTransforms[0].componentId}:${options.componentTransforms[0].preCompare !== undefined ? 'preCompare' : 'postCompare'}` : '',
                start: true,
            },
            validators: [{
                run: formSchema,
                triggers: [{trigger: 'change', when: ({formApi}) => formApi.state.submissionAttempts > 0}],
            }],
        }),
        onSubmit: ({ validatorOutputs }) => onSubmit(validatorOutputs[0]),
    });

    // job and mirror names follow the chosen component, unless the user has typed their own
    const syncNames = (componentId: string, current: {name: string, mirrorName: string}) => {
        const chosen = options.importComponents.find(x => x.componentId.toString() === componentId);
        if (chosen === undefined) {
            return;
        }
        if (options.importComponents.some(x => current.name === `${x.name} import`)) {
            form.setFieldValue('name', `${chosen.name} import`);
        }
        if (options.importComponents.some(x => current.mirrorName === x.name)) {
            form.setFieldValue('mirrorName', chosen.name);
        }
    };

    const sourceItems: RadioFormItem<Source>[] = [
        {value: 'component', label: 'Source/Client'},
        {value: 'upload', label: 'Upload a file'},
        {value: 'existing', label: 'File in imports folder'},
        ...(options.mirrors.length > 0 ? [{value: 'mirror' as const, label: 'Existing mirror'}] : []),
    ];
    const componentGroups: SelectFormGroup[] = [{items: options.importComponents.map(x => ({
        value: x.componentId.toString(),
        label: `${x.name} (${x.type === 'koito' ? 'Koito ' : x.type === 'listenbrainz' ? 'Listenbrainz ' : ''}${x.mode}${x.account !== null ? `, ${x.account}` : ''})${x.ready ? '' : ' - not ready'}`
    }))}];
    const fileGroups: SelectFormGroup[] = [{items: options.importFiles.map(x => ({value: x.name, label: `${x.name} (${formatSize(x.size)})`}))}];
    const exportMirrorGroups: SelectFormGroup[] = [{items: options.mirrors.map(x => ({
        value: x.id.toString(),
        label: `${x.name}${x.account !== null ? ` (${x.account})` : ''} - ${x.playCount.toLocaleString()} Plays`
    }))}];
    const presetGroups: SelectFormGroup[] = [{items: options.presets.map(x => ({value: x.name, label: x.name}))}];
    const transformComponentGroups: SelectFormGroup[] = [{items: options.componentTransforms.flatMap(x => (['preCompare', 'postCompare'] as const)
        .filter(hook => x[hook] !== undefined)
        .map(hook => ({value: `${x.componentId}:${hook}`, label: `${x.name} (${x.mode}) - ${hook}`})))}];
    const transformItems: RadioFormItem<TransformsKind>[] = [
        {value: 'none', label: 'None'},
        ...(options.presets.length > 0 ? [{value: 'preset' as const, label: 'Preset'}] : []),
        ...(options.componentTransforms.length > 0 ? [{value: 'component' as const, label: 'Copy from a Source/Client'}] : []),
    ];
    const overlapItems: RadioFormItem<JobImportOverlap>[] = [
        {value: 'skip', label: 'Keep'},
        {value: 'replace', label: 'Replace'},
    ];
    // locked mirrors only take scrobbles from their own service
    const importMirrors = options.mirrors.filter(x => !x.locked);
    const mirrorGroups: SelectFormGroup[] = [
        {items: [{value: 'new', label: 'New mirror'}]},
        ...(importMirrors.length > 0 ? [{label: 'Existing', items: importMirrors.map(x => ({
            value: x.id.toString(),
            label: `${x.name}${x.account !== null ? ` (${x.account})` : ''} - ${x.playCount.toLocaleString()} Plays`
        }))}] : []),
    ];

    return (
        <form onSubmit={(e) => {
            e.preventDefault();
            e.stopPropagation();
            form.handleSubmit();
        }}>
            <Stack gap="5" maxWidth="xl">
                <form.Field
                    name="name"
                    children={(field) => <Field.Root invalid={field.errors.length > 0} required>
                        <Field.Label>Name</Field.Label>
                        <Input value={field.value} maxLength={100} onChange={(e) => field.handleChange(e.currentTarget.value)} onBlur={field.handleBlur}/>
                        <FormFieldErrors field={field}/>
                    </Field.Root>}
                />
                <Stack my="2">
                <Heading mb="2">Import</Heading>
                <form.Field
                    name="source"
                    children={(field) => <FormRadio field={field} label="Import From" items={sourceItems} helperText="Import data into a Mirror"/>}
                />
                <form.Subscribe
                    selector={(state) => state.values.source}
                    children={(source) => <Stack gap="5">
                        {source === 'component' ? <form.Field
                            name="componentId"
                            listeners={[{triggers: ['change'], run: ({value, formApi}) => syncNames(value, formApi.state.values)}]}
                            children={(field) => options.importComponents.length === 0
                                ? <Field.Root invalid={field.errors.length > 0}><Text color="fg.warning">No Last.fm, Koito or Listenbrainz Sources or Clients are available to import from. Import from an export file instead.</Text><FormFieldErrors field={field}/></Field.Root>
                                : <FormNativeSelect field={field} label="Source/Client" groups={componentGroups} helperText="Imports the listening history of this component's account or server"/>}
                        /> : undefined}
                        {source === 'upload' ? <form.Field
                            name="file"
                            children={(field) => <Field.Root invalid={field.errors.length > 0}>
                                <Field.Label>Export File</Field.Label>
                                <FileUpload.Root accept={['.csv', '.json', '.zip', 'text/csv', 'application/json', 'application/zip']} maxFiles={1} onFileAccept={(details) => field.handleChange(details.files[0] ?? null)} onFileReject={(details) => details.files.length > 0 && toaster.create({type: 'error', title: 'File not accepted', description: 'Choose a .csv, .json or .zip export file'})}>
                                    <FileUpload.HiddenInput/>
                                    <FileUpload.Trigger asChild>
                                        <Button variant="outline" size="sm"><LuUpload/> Choose file</Button>
                                    </FileUpload.Trigger>
                                    <FileUpload.List showSize/>
                                </FileUpload.Root>
                                <Field.HelperText>
                                    A CSV or JSON export from lastfm.ghan.nl, a CSV from benjaminbenben, a JSON export from Koito, or the ZIP export from Listenbrainz (upload the whole ZIP). Very large files may be refused by a reverse proxy, place those in the imports folder instead. See the <ChakraLink textDecoration="underline" href={TRANSFER_DOCS} target="_blank">import docs</ChakraLink>.
                                </Field.HelperText>
                                <FormFieldErrors field={field}/>
                            </Field.Root>}
                        /> : undefined}
                        {source === 'existing' ? <form.Field
                            name="existingFile"
                            children={(field) => options.importFiles.length === 0
                                ? <Field.Root invalid={field.errors.length > 0}><Text color="fg.warning">No unused files are in the imports folder (<code>imports</code> in the data directory).</Text><FormFieldErrors field={field}/></Field.Root>
                                : <FormNativeSelect field={field} label="File" groups={fileGroups} helperText="Files in the imports folder of the data directory. They are kept when the job is deleted."/>}
                        /> : undefined}
                        {source === 'mirror' ? <form.Field
                            name="exportMirror"
                            children={(field) => <FormNativeSelect field={field} label="Mirror" groups={exportMirrorGroups} helperText="Nothing is imported. The job exports Plays already in this mirror."/>}
                        /> : undefined}
                        {source !== 'mirror' ? <Stack gap="3">
                            <form.Field
                                name="mirror"
                                children={(field) => <FormNativeSelect field={field} label="Mirror" groups={mirrorGroups} helperText="Where imported Plays are stored. A mirror can hold Plays from different sources, IE Last.fm, Listenbrainz or Koito for older years and a file for the rest."/>}
                            />
                            <form.Subscribe
                                selector={(state) => state.values.mirror}
                                children={(mirror) => mirror === 'new' ? <form.Field
                                    name="mirrorName"
                                    children={(field) => <Field.Root invalid={field.errors.length > 0}>
                                        <Field.Label>Mirror Name</Field.Label>
                                        <Input value={field.value} maxLength={200} onChange={(e) => field.handleChange(e.currentTarget.value)} onBlur={field.handleBlur}/>
                                        <FormFieldErrors field={field}/>
                                    </Field.Root>}
                                /> : <Stack gap="3">
                                    <form.Field
                                        name="overlap"
                                        children={(field) => <FormRadio field={field} label="Plays Already in the Mirror" items={overlapItems} helperText={<>
                                            {field.value === 'skip' ? <><strong>Keep</strong> skips Plays from the time ranges the mirror already has.</> : <><strong>Replace</strong> deletes the mirror's Plays that in the same time range as this job's range, then imports from this job.</>}
                                        </>}/>}
                                    />
                                    <form.Subscribe
                                        selector={(state) => state.values.overlap}
                                        children={(overlap) => overlap === 'replace' ? <form.Field
                                            name="confirmReplace"
                                            children={(field) => <FormCheckbox
                                                field={field}
                                                label={<><strong>Confirm:</strong> Delete the Plays in <strong>{importMirrors.find(x => x.id.toString() === mirror)?.name ?? 'the mirror'}</strong> within this job's range before importing</>}
                                                helperText="Other jobs using this mirror and range will export the new Plays if they run again."
                                            />}
                                        /> : undefined}
                                    />
                                </Stack>}
                            />
                        </Stack> : undefined}
                        {source !== 'mirror' ? <form.Field
                            name="persistInputs"
                            children={(field) => <Field.Root>
                                <Checkbox.Root
                                    // unset follows the server default: on for Source/Client imports, off for files
                                    checked={field.value ?? source === 'component'}
                                    onCheckedChange={(details) => field.handleChange(!!details.checked)}
                                    onBlur={field.handleBlur}
                                >
                                    <Checkbox.HiddenInput/>
                                    <Checkbox.Control/>
                                    <Checkbox.Label>Save raw import data</Checkbox.Label>
                                </Checkbox.Root>
                                <Field.HelperText>Keeps the original data of every imported Play. Uses more disk space.
                                    <InfoPopover question>
                                        <Text>This is equivalent to the <strong>Source Data</strong> tab found in the Discovered event on a normal Play's Timeline.</Text>
                                        <Text>There is nothing you can do with the raw data in this current release, but in a future release you will be able to export the original data.</Text>
                                    </InfoPopover>
                                    </Field.HelperText>
                            </Field.Root>}
                        /> : undefined}
                    </Stack>}
                />
                <form.Field
                    name="range"
                    children={(field) => <FormRadio field={field} 
                    label="Range" 
                    items={[{value: 'all', label: 'Everything'}, {value: 'custom', label: 'Between dates'}]}
                    helperText="Plays with 'played at' timestamps within this range will be imported"
                    />}
                />
                <form.Subscribe
                    selector={(state) => state.values.range}
                    children={(range) => range === 'custom' ? <Flex gap="3" wrap="wrap">
                        <form.Field
                            name="from"
                            children={(field) => <Field.Root invalid={field.errors.length > 0} flex="1" minWidth="12rem">
                                <Field.Label>From</Field.Label>
                                <Input type="datetime-local" value={field.value} onChange={(e) => field.handleChange(e.currentTarget.value)} onBlur={field.handleBlur}/>
                                <Field.HelperText>Empty for the beginning</Field.HelperText>
                                <FormFieldErrors field={field}/>
                            </Field.Root>}
                        />
                        <form.Field
                            name="to"
                            children={(field) => <Field.Root invalid={field.errors.length > 0} flex="1" minWidth="12rem">
                                <Field.Label>To</Field.Label>
                                <Input type="datetime-local" value={field.value} onChange={(e) => field.handleChange(e.currentTarget.value)} onBlur={field.handleBlur}/>
                                <Field.HelperText>Empty for now. Includes the whole minute.</Field.HelperText>
                                <FormFieldErrors field={field}/>
                            </Field.Root>}
                        />
                    </Flex> : undefined}
                />
                </Stack>
                <Stack gap="4" my="2">
                    <Heading mb="2">Export</Heading>
                    <form.Field
                        name="targets"
                        // a Fieldset, not a Field: checkboxes in one Field share its input id so every label toggles the first
                        children={(field) => <Fieldset.Root invalid={field.errors.length > 0}>
                            <Fieldset.Legend>Export To</Fieldset.Legend>
                            <Fieldset.HelperText>Clients that get the imported Plays. Leave empty to only import. See the <ChakraLink textDecoration="underline" href={`${TRANSFER_DOCS}#export`} target="_blank">Export docs</ChakraLink>.</Fieldset.HelperText>
                            {options.targets.length === 0 ? <Text color="fg.muted" textStyle="sm">No Clients are configured.</Text> : <Fieldset.Content gap="2" mt="1">
                                {options.targets.map(t => <Checkbox.Root
                                    key={t.componentId}
                                    checked={field.value.includes(t.componentId)}
                                    onCheckedChange={(details) => field.handleChange(details.checked === true ? [...field.value, t.componentId] : field.value.filter(x => x !== t.componentId))}
                                >
                                    <Checkbox.HiddenInput/>
                                    <Checkbox.Control/>
                                    <Checkbox.Label>{t.name} ({t.type}){t.ready ? '' : ' - not ready'}</Checkbox.Label>
                                </Checkbox.Root>)}
                            </Fieldset.Content>}
                            {field.errors.length > 0 ? <Fieldset.ErrorText>{field.errors.map(e => typeof e === 'string' ? e : (e as {message?: string})?.message).join(', ')}</Fieldset.ErrorText> : undefined}
                        </Fieldset.Root>}
                    />
                    <form.Subscribe
                        selector={(state) => state.values}
                        children={(values) => {
                            if (values.targets.length === 0) {
                                return undefined;
                            }
                            const rejecting = options.targets.filter(t => t.rejectsOldScrobbles && values.targets.includes(t.componentId));
                            const stages = chosenStages(options, values.transforms, values.preset, values.transformComponent);
                            const existingMirror = values.source === 'mirror' ? values.exportMirror : values.mirror === 'new' ? '' : values.mirror;
                            const issueRange: [number, number] | undefined = values.range === 'all' ? undefined : [
                                values.from === '' ? Number.MIN_SAFE_INTEGER : dayjs(values.from).valueOf(),
                                values.to === '' ? Number.MAX_SAFE_INTEGER : dayjs(values.to).endOf('minute').valueOf(),
                            ];
                            return <Stack gap="4">
                                {rejecting.length > 0 ? <Alert.Root status="warning">
                                    <Alert.Indicator/>
                                    <Alert.Content>
                                        <Alert.Description>{rejecting.map(x => x.name).join(', ')}: Last.fm and Libre.fm refuse to scrobble data timestamped as older than about 14 days, so most imported Plays will fail to export there.</Alert.Description>
                                    </Alert.Content>
                                </Alert.Root> : undefined}
                                <form.Field
                                    name="exportOrder"
                                    children={(field) => <FormRadio field={field} label="Order" items={[{value: 'desc', label: 'Newest first'}, {value: 'asc', label: 'Oldest first'}]}
                                        helperText={values.exportOrder === 'desc' ? 'Starts exporting while the import is still running.' : 'Starts exporting once the oldest Plays are imported.'}/>}
                                />
                                <form.Field
                                    name="transforms"
                                    children={(field) => <FormRadio field={field} label="Transforms" items={transformItems} helperText="Change Plays before they are sent to each Client. Applied before the Client's own transforms."/>}
                                />
                                {values.transforms === 'preset' ? <form.Field
                                    name="preset"
                                    children={(field) => <FormNativeSelect field={field} label="Preset" groups={presetGroups} helperText="From transformersPresets in the config"/>}
                                /> : undefined}
                                {values.transforms === 'component' ? <form.Field
                                    name="transformComponent"
                                    children={(field) => <FormNativeSelect field={field} label="Copy From" groups={transformComponentGroups} helperText="A copy is saved with the job. Later changes to the config don't affect it."/>}
                                /> : undefined}
                                {stages !== undefined ? <Code as="pre" display="block" whiteSpace="pre-wrap" p="2" textStyle="xs">{JSON.stringify(stages, null, 2)}</Code> : undefined}
                                {values.transforms !== 'none' ? <form.Field
                                    name="exportDiscarded"
                                    children={(field) => <FormCheckbox field={field} label="Keep discarded Plays in the Client"
                                        helperText={<>If a Stage discards a Play, the Play is added to each Client as Discarded and is not scrobbled. When off, the Play is not sent. Can be changed later. See the <ChakraLink textDecoration="underline" href={JOB_PLAY_STATE_DOCS} target="_blank">docs</ChakraLink>.</>}/>}
                                /> : undefined}
                                <form.Field
                                    name="exportYolo"
                                    children={(field) => <FormCheckbox size="sm" field={field} label={<>YOLO mode<YoloInfo/></>}/>}
                                />
                                {values.exportYolo ? <YoloAlert/> : undefined}
                                <form.Field
                                    name="upstreamCheck"
                                    children={(field) => <FormCheckbox size="sm" field={field} disabled={values.exportYolo} label={<>Check downstream services for duplicates<DuplicateCheckInfo/></>}/>}
                                />
                                <Stack gap="1">
                                    <Text textStyle="sm" fontWeight="medium">Data Issues</Text>
                                    {existingMirror !== '' ? <MirrorIssuesPreview mirrorId={Number.parseInt(existingMirror)} range={issueRange}/> : undefined}
                                    <Stack gap="1" borderWidth="1px" borderRadius="md" p="3">
                                        <form.Field
                                            name="exportSkipBadTimestamps"
                                            children={(field) => <FormCheckbox size="sm" field={field} disabled={values.exportYolo} label={<>Skip bad timestamps<SkipBadTimestampsInfo/></>}/>}
                                        />
                                        <HStack gap="1">
                                            <Text textStyle="sm">Bursts</Text>
                                            <BurstsInfo/>
                                        </HStack>
                                        <form.Field
                                            name="bursts"
                                            children={(field) => <RadioGroup.Root size="sm" value={field.value} disabled={values.exportYolo} onValueChange={(d) => field.handleChange(d.value as BurstMode)}>
                                                <Stack gap="1" ps="2">
                                                    {BURST_MODES.map(x => <RadioGroup.Item key={x} value={x}>
                                                        <RadioGroup.ItemHiddenInput/><RadioGroup.ItemIndicator/><RadioGroup.ItemText>{BURST_MODE_LABELS[x]}</RadioGroup.ItemText>
                                                    </RadioGroup.Item>)}
                                                </Stack>
                                            </RadioGroup.Root>}
                                        />
                                        <Separator my="1"/>
                                        <DataIssueChecks job={{exportYolo: values.exportYolo, exportCollapseBursts: values.bursts !== 'send', exportKeepEpochBursts: values.bursts === 'keepEpoch', exportSkipBadTimestamps: values.exportSkipBadTimestamps, exportUpstreamCheck: values.upstreamCheck}}/>
                                    </Stack>
                                </Stack>
                                <Collapsible.Root>
                                    <Collapsible.Trigger asChild><Button size="xs" variant="ghost" alignSelf="flex-start">Advanced</Button></Collapsible.Trigger>
                                    <Collapsible.Content>
                                        <form.Field
                                            name="exportQueueLimit"
                                            children={(field) => <FormNumberInput field={field} label="Queue Limit" min={1} max={EXPORT_QUEUE_LIMIT_MAX} empty={1} maxWidth="10rem"
                                                helperText="More Plays are only sent while a Client's queue, live Plays included, holds fewer than this. Can be changed later."/>}
                                        />
                                    </Collapsible.Content>
                                </Collapsible.Root>
                            </Stack>;
                        }}
                    />
                </Stack>
                <form.Field
                    name="start"
                    children={(field) => <FormCheckbox field={field} label="Start now"/>}
                />
                {uploadProgress !== undefined ? <Stack gap="1">
                    <TextMuted textStyle="sm">Uploading {Math.floor(uploadProgress * 100)}%</TextMuted>
                    <Progress.Root size="sm" value={uploadProgress * 100}><Progress.Track><Progress.Range/></Progress.Track></Progress.Root>
                </Stack> : undefined}
                <Box>
                    <Button loading={isSubmitting} type="submit" variant="subtle" colorPalette="blue">Create</Button>
                </Box>
            </Stack>
        </form>
    );
}

export const JobCreateFetchable = () => {
    const navigate = useNavigate();
    // cancel an upload in progress, and don't navigate, when the user leaves this page
    const abort = useRef(new AbortController());
    useEffect(() => {
        const controller = new AbortController();
        abort.current = controller;
        return () => controller.abort();
    }, []);
    const setJob = useSetJob();
    const [uploadProgress, setUploadProgress] = useState<number | undefined>();
    // always fresh: files and mirrors change outside this page
    const optionsQuery = useQuery({...tanQueries.jobs.options(), staleTime: 0});

    const {mutate, isPending, error} = useMutation({
        mutationFn: async (vals: FormOutput): Promise<CreatedJob> => {
            if (vals.file !== undefined) {
                setUploadProgress(0);
                try {
                    return await uploadJob(vals.payload, vals.file, setUploadProgress, abort.current.signal);
                } finally {
                    setUploadProgress(undefined);
                }
            }
            return ky.post('jobs', {baseUrl, json: vals.payload}).json<CreatedJob>();
        },
        onSuccess: ({startError, ...job}) => {
            setJob(job);
            if (startError !== undefined) {
                toaster.create({type: 'warning', title: 'Job created but not started', description: startError});
            }
            if (!abort.current.signal.aborted) {
                navigate(`/jobs/${job.id}`);
            }
        },
    });

    let body;
    if (optionsQuery.isPending) {
        body = <SkeletonText noOfLines={6}/>;
    } else if (optionsQuery.isError) {
        body = <ErrorAlert error={optionsQuery.error}/>;
    } else {
        body = <JobCreateForm options={optionsQuery.data} onSubmit={(vals) => mutate(vals)} isSubmitting={isPending} uploadProgress={uploadProgress}/>;
    }

    return (
        <Container boxSize="full" p="0" maxWidth="4xl">
            <Stack gap="4">
                <JobBackButton/>
                <Heading size="2xl">New Job <InfoPopover
                 iconProps={{size: 'xl'}}
                buttonProps={{size: 'md'}} question>
                    <Stack>
                        <Text>Import data from your existing Clients, or files, and export them as <strong>Plays</strong> to one or more Clients.</Text>
                        <Text>Learn more in the <ChakraLink textDecoration="underline" href={TRANSFER_DOCS} target="_blank">Import/Export docs</ChakraLink>.</Text>
                    </Stack>
                </InfoPopover>
                </Heading>
                {error !== null ? <ErrorAlert error={{name: 'Could not create job', message: apiErrorMessage(error)}}/> : undefined}
                <Card.Root variant="subtle"><Card.Body>{body}</Card.Body></Card.Root>
            </Stack>
        </Container>
    );
}
