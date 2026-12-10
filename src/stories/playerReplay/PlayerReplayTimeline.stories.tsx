import { Container } from '@chakra-ui/react';
import { expect, userEvent, within } from 'storybook/test';
import preview from "../../../.storybook/preview.js";
import { Provider } from "../../client/components/Provider.js";
import { PlayerReplayTimeline } from "../../client/components/playerReplay/PlayerReplayTimeline.js";
import { buildReplayModel, parseReplay } from "../../client/components/playerReplay/replayModel.js";
import inferredWebscrobbler from "../fixtures/replays/inferred-webscrobbler.json";
import repeatAndSeek from "../fixtures/replays/repeat-and-seek.json";
import staleThenGone from "../fixtures/replays/stale-then-gone.json";

// Fixtures are real tracker output, regenerate them with `node src/stories/fixtures/replays/generate.ts`
const meta = preview.meta({
  title: 'Player/Replay Timeline',
  component: PlayerReplayTimeline,
  parameters: {
    layout: 'padded',
  },
  tags: ['autodocs'],
  decorators: [
    (Story) => (<Provider><Container maxWidth="2xl"><Story/></Container></Provider>),
  ],
});

/** Clicking an entry in the timeline moves the scrubber to that moment */
const clickEntryMovesScrubber = (replayJson: unknown, entryIndex: number) => async ({canvasElement}: {canvasElement: HTMLElement}) => {
  const entry = buildReplayModel(parseReplay(replayJson)).entries[entryIndex];
  const item = canvasElement.querySelector<HTMLElement>(`[data-entry="${entryIndex}"]`);
  await userEvent.click(item!);
  await expect(within(canvasElement).getByRole('slider')).toHaveAttribute('aria-valuenow', String(entry.offsetSeconds));
};

/** A player that reports positions. The user seeks back, pauses, and the track then reaches its end and starts over, which begins a new listen */
export const RepeatAndSeek = meta.story({
  args: {replay: parseReplay(repeatAndSeek)},
  play: clickEntryMovesScrubber(repeatAndSeek, 3),
});

/** A Source that only sends events (WebScrobbler) with inferred progress: pause and resume come from events, not from positions */
export const InferredProgress = meta.story({
  args: {replay: parseReplay(inferredWebscrobbler)},
  play: clickEntryMovesScrubber(inferredWebscrobbler, 2),
});

/** A player that stops answering: it goes stale, then orphaned, and its listen ends with what was seen */
export const StaleThenGone = meta.story({
  args: {replay: parseReplay(staleThenGone)},
  play: clickEntryMovesScrubber(staleThenGone, 3),
});

/** Older steps were dropped to keep the replay small */
export const Truncated = meta.story({
  args: {replay: {...parseReplay(repeatAndSeek), truncated: true}},
});
