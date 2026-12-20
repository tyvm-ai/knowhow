const integer = (minimum: number, maximum: number) => ({ type: 'integer', minimum, maximum });
const positions = ['top-left', 'top-center', 'top-right', 'center-left', 'center', 'center-right',
  'bottom-left', 'bottom-center', 'bottom-right'];
const ranges = {
  width: integer(220, 2400), height: integer(100, 1200), fontSize: integer(12, 48),
  offsetX: integer(-8000, 8000), offsetY: integer(-8000, 8000),
  durationSeconds: integer(0, 120),
};
export const replyLayoutTool = {
  type: 'function',
  function: {
    name: 'voiceReplyLayout',
    description: 'Adjust your own voice reply overlay for this session on request. Call with {} to read current settings first for relative changes. Sizes and offsets are pixels; positive offsets move right/down from position. Height is a maximum. Duration 0 is automatic. Reset restores defaults before applying changes.',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: { position: { type: 'string', enum: positions }, ...ranges, reset: { type: 'boolean' } },
    },
  },
};

export const defaultLayout = {
  position: 'top-center', width: 560, height: 260, fontSize: 19,
  offsetX: 0, offsetY: 0, durationSeconds: 0,
};
export type ReplyLayout = typeof defaultLayout;

export function updateLayout(current: ReplyLayout, args: Record<string, unknown>): ReplyLayout {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Expected reply settings');
  const next = { ...(args.reset === true ? defaultLayout : current) };
  for (const [key, value] of Object.entries(args)) {
    if (key === 'reset' && typeof value === 'boolean') continue;
    if (key === 'position' && typeof value === 'string' && positions.includes(value)) {
      next.position = value;
    } else if (Object.prototype.hasOwnProperty.call(ranges, key)) {
      const field = key as keyof typeof ranges;
      const { minimum, maximum } = ranges[field];
      if (typeof value !== 'number' || !Number.isInteger(value) || value < minimum || value > maximum) {
        throw new Error(`${field} must be an integer from ${minimum} to ${maximum}`);
      }
      next[field] = value;
    } else throw new Error(`Invalid reply setting: ${key}`);
  }
  return next;
}
