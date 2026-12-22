import { Link as ChakraLink, Stack, Text } from '@chakra-ui/react';
import { DATA_ISSUES_DOCS } from "../mirrors/MirrorIssues";
import { InfoPopover } from '../ToggleTip';

/** Popovers shared by the Job create form and the Job page, so both describe the options the same way */
const Note = () => <Text textStyle="xs" color="fg.muted">Note: Changes apply to Plays exported next.</Text>;

export const SkipBadTimestampsInfo = () => <InfoPopover question>
    <Stack gap="2">
        <Text>Does not send undated Plays (1 Jan 1970), or Plays dated after they were imported.</Text>
        <Text>In a burst, the first Play with a good timestamp is still sent. Undated bursts kept whole are not skipped.</Text>
        <Text>See the <ChakraLink textDecoration="underline" href={DATA_ISSUES_DOCS} target="_blank">docs</ChakraLink>.</Text>
        <Note/>
    </Stack>
</InfoPopover>;

export const BurstsInfo = () => <InfoPopover question>
    <Stack gap="2">
        <Text><strong>Sending bursts as they are</strong> skips the duplicate checks for burst Plays.</Text>
        <Text><strong>One Play per burst</strong> only sends the first Play of each burst, in export order. Exports wait for the import to finish.</Text>
        <Text><strong>Keeping undated bursts (1 Jan 1970)</strong> sends play counts (usually copied from older software) whole, without a dupe check. Each Client is checked for undated scrobbles first. If it has some, the export waits for you to choose.</Text>
        <Text>See the <ChakraLink textDecoration="underline" href={DATA_ISSUES_DOCS} target="_blank">docs</ChakraLink>.</Text>
        <Note/>
    </Stack>
</InfoPopover>;

export const YoloInfo = () => <InfoPopover question>
    <Stack gap="2">
        <Text>Sends every Play in the range to each Client as it is in the Mirror, with no duplicate checks and no Data Issues options.</Text>
        <Text>A Job still never sends the same Mirror Play to a Client twice, so a restarted export is safe. Transforms still apply.</Text>
        <Note/>
    </Stack>
</InfoPopover>;

export const DuplicateCheckInfo = () => <InfoPopover question>
    <Stack>
        <Text>MS checks for duplicates in its own database.</Text>
        <Text>When this check is enabled MS <strong>additionally</strong> pulls scrobbles from the downstream Client to "double check" for duplicates.</Text>
        <Text>Does not apply to Plays the <strong>Data Issues</strong> options send without a check.</Text>
        <Text>If you are exporting to a Client with no prior history, or you are sure it does not have history in this Job's date range, you can disable this check to greatly speed up export speed.</Text>
        <Text textStyle="xs" color="fg.muted">Note: Changes apply to Plays exported next. Plays already in a Client's queue keep the old setting.</Text>
    </Stack>
</InfoPopover>;
