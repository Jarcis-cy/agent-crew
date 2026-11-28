import { getSupportedThinkingLevels } from '@earendil-works/pi-ai/compat';
import { makeHandler } from './routing.mjs';

export default function (pi: { on: (name: 'tool_call', handler: ReturnType<typeof makeHandler>) => void }) {
  pi.on('tool_call', makeHandler(getSupportedThinkingLevels, process.env.CREW_ROUTING_ROOT));
}
