import { Container } from '@chakra-ui/react';
import { expect, userEvent, within } from 'storybook/test';
import preview from "../../../.storybook/preview.js";
import { Provider } from "../../client/components/Provider.js";
import { PlayerReplayViewer } from "../../client/components/playerReplay/PlayerReplayViewer.js";
import repeatAndSeek from "../fixtures/replays/repeat-and-seek.json";

const meta = preview.meta({
  title: 'Player/Replay Viewer',
  component: PlayerReplayViewer,
  parameters: {
    layout: 'padded',
  },
  tags: ['autodocs'],
  decorators: [
    (Story) => (<Provider><Container maxWidth="2xl"><Story/></Container></Provider>),
  ],
});

/** Nothing pasted yet */
export const Empty = meta.story({});

/** The replay is pasted as the whole `playerReplay` event, as it appears in a Play's debug data */
export const PastedReplay = meta.story({
  play: async ({canvasElement}) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByLabelText('Player replay JSON'));
    await userEvent.paste(JSON.stringify({eventName: 'playerReplay', data: repeatAndSeek}));
    await userEvent.click(canvas.getByRole('button', {name: 'Show replay'}));
    await expect(await canvas.findByRole('slider')).toBeInTheDocument();
  },
});

/** Text that is not a replay shows why instead of an empty page */
export const InvalidReplay = meta.story({
  play: async ({canvasElement}) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByLabelText('Player replay JSON'));
    await userEvent.paste('{"version": 1}');
    await userEvent.click(canvas.getByRole('button', {name: 'Show replay'}));
    await expect(canvas.queryByRole('slider')).not.toBeInTheDocument();
    await expect(await canvas.findByText(/not a valid player replay/)).toBeInTheDocument();
  },
});
