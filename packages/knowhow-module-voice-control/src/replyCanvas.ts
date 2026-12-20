import { defaultLayout, updateLayout } from './replyLayout';

interface ReplyOverlay {
  mountLayer(layer: { id: string; html: string; x: number; y: number; width: number;
    height: number; interactive: boolean; zIndex: number }): Promise<unknown>;
  unmountLayer(id: string): Promise<unknown>;
  /** Optional: overlay displays in global desktop coordinates (the overlay daemon provides this). */
  getStateAsync?(): Promise<{ displays?: Array<Rect & { isPrimary?: boolean }>; layers?: { id: string }[] }>;
}

// The CLI awaits module destruction on SIGINT, but not the command's finally block.
const active = new Set<ReplyCanvas>();
export async function closeVoiceCanvases() {
  await Promise.all([...active].map(canvas => canvas.close()));
}

// Recover layers left by a crash without touching other overlay clients.
async function removeOrphans(overlay: ReplyOverlay) {
  const state = await overlay.getStateAsync?.();
  for (const { id } of state?.layers ?? []) {
    const match = /^voice-reply-([1-9]\d*)(?:-status)?$/.exec(id);
    if (!match) continue;
    try {
      process.kill(Number(match[1]), 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
        await overlay.unmountLayer(id);
      }
    }
  }
}

export interface Rect { x: number; y: number; width: number; height: number }
/** Gaze point in global desktop coordinates; `monitor` is the display the tracker says it landed on. */
export interface ReplyGaze { x: number; y: number; monitor?: Rect }

const MARGIN = 16;
const STATUS_SPACE = 30 + 4; // Badge height plus gap above the reply.
const STATUS_TOP = 44; // Clear the MacBook notch and menu bar.
const FALLBACK = { x: 24, y: STATUS_TOP + STATUS_SPACE };
const GAZE_WAIT_MS = 300;

const validRect = (r: any): r is Rect => !!r && [r.x, r.y, r.width, r.height].every(Number.isFinite) && r.width > 0 && r.height > 0;
const inside = (r: Rect, x: number, y: number) => x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height;

/** Gaze selects the display only. Reserve room above the card for its status badge. */
export function placeReply(gaze: ReplyGaze | undefined, displays: Array<Rect & { isPrimary?: boolean }> = [],
  layout = defaultLayout): Rect {
  const screens = displays.filter(validRect) as Array<Rect & { isPrimary?: boolean }>;
  const target = gaze && (validRect(gaze.monitor) && inside(gaze.monitor, gaze.x, gaze.y)
    ? gaze.monitor : screens.find(d => inside(d, gaze.x, gaze.y)));
  const area = target ?? screens.find(d => d.isPrimary) ?? screens.find(d => inside(d, 0, 0)) ?? screens[0];
  const { position, offsetX, offsetY } = layout;
  if (!area) return { width: layout.width, height: layout.height, ...FALLBACK };
  const top = Math.min(FALLBACK.y, Math.floor(area.height / 4));
  const width = Math.min(layout.width, Math.max(1, area.width - 2 * MARGIN));
  const height = Math.min(layout.height, Math.max(1, area.height - top - MARGIN));
  const dx = area.width - width, dy = area.height - height;
  const anchorX = position.endsWith('left') ? MARGIN : position.endsWith('right') ? dx - MARGIN : dx / 2;
  const anchorY = position.startsWith('top') ? top : position.startsWith('bottom') ? dy - MARGIN : dy / 2;
  const x = area.x + Math.max(0, Math.min(dx, anchorX + offsetX));
  const y = area.y + Math.max(top, Math.min(dy, anchorY + offsetY));
  return { x: Math.round(x), y: Math.round(y), width, height };
}

/** Serialize replacements without holding up the voice event loop or playback. */
export class ReplyCanvas {
  private readonly id = `voice-reply-${process.pid}`;
  private pending = Promise.resolve();
  private timer?: NodeJS.Timeout;
  private version = 0;
  private closed = false;
  private mounted = false;
  private statusVersion = 0;
  private statusMounted = false;
  private layout = defaultLayout;
  private lastReply?: Parameters<ReplyCanvas['show']>;
  private lastStatus?: Parameters<ReplyCanvas['status']>;

  configure(args: Record<string, unknown>) {
    if (this.closed) throw new Error('Voice canvas closed');
    const next = updateLayout(this.layout, args);
    if (Object.keys(args).length) {
      this.layout = next;
      if (this.lastStatus) this.status(...this.lastStatus);
      if (this.lastReply) this.show(...this.lastReply);
    }
    return { ...this.layout };
  }

  constructor(private overlay: () => ReplyOverlay, private warn: (message: string) => void) {
    active.add(this);
    this.pending = this.pending.then(() => removeOrphans(overlay()))
      .catch(error => warn(`Could not check stale voice layers: ${error}`));
  }

  /** Independent lifetime: expiring a reply must never erase the listening indicator. */
  status(label: string, gaze: () => Parameters<ReplyCanvas['show']>[1]): void {
    if (this.closed) return;
    this.lastStatus = [label, gaze];
    const version = ++this.statusVersion;
    this.pending = this.pending.then(async () => {
      if (version !== this.statusVersion) return;
      const point = await this.resolveGaze(gaze());
      if (version !== this.statusVersion) return;
      const overlay = this.overlay();
      const displays = point && validRect(point.monitor) && inside(point.monitor, point.x, point.y)
        ? [] : await overlay.getStateAsync?.().then(s => s.displays ?? [], () => []);
      if (version !== this.statusVersion) return;
      const place = placeReply(point, displays, this.layout);
      const safe = label.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      const color = label.startsWith('Asleep') ? '#a5aec0' : label.includes('Thinking') ? '#ffcc72' : '#65e4cf';
      await overlay.mountLayer({
        id: `${this.id}-status`, interactive: false, ...place, y: place.y - STATUS_SPACE, height: 30, zIndex: 1001,
        html: `<div style="display:flex;justify-content:center;pointer-events:none"><div style="background:rgba(17,22,32,.94);border-radius:15px;color:white;font:600 14px/30px -apple-system,sans-serif;padding:0 14px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis"><span style="color:${color}">●</span> &nbsp;${safe}</div></div>`,
      });
      this.statusMounted = true;
    }).catch(error => this.warn(`Voice status unavailable: ${error}`));
  }

  /** `gaze` may be a promise; it is awaited briefly (and ignored on timeout/error) so replies never stall. */
  show(text: string, gaze?: ReplyGaze | Promise<ReplyGaze | undefined | null> | null): void {
    if (this.closed || !text.trim()) return;
    clearTimeout(this.timer);
    this.lastReply = [text, gaze];
    const version = ++this.version;
    this.pending = this.pending.then(async () => {
      if (version !== this.version) return;
      const reply = text.trim();
      const excerpt = reply.length > 420 ? reply.slice(0, 417) + '…' : reply;
      const safe = excerpt.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      const point = await this.resolveGaze(gaze);
      if (version !== this.version) return;
      const overlay = this.overlay();
      const known = !!point && validRect(point.monitor) && inside(point.monitor, point.x, point.y);
      const displays = known ? [] : await overlay.getStateAsync?.().then(s => s.displays ?? [], () => []);
      if (version !== this.version) return;
      const place = placeReply(point, displays, this.layout);
      const { fontSize, durationSeconds } = this.layout;
      const lineHeight = Math.round(fontSize * 1.37);
      const lines = Math.max(1, Math.floor((place.height - 28) / lineHeight));
      await overlay.mountLayer({
        id: this.id, interactive: false, ...place, zIndex: 1000,
        html: `<div style="pointer-events:none;background:rgba(17,22,32,.94);color:white;border-left:4px solid #65e4cf;border-radius:14px;padding:14px 18px;font:500 ${fontSize}px/${lineHeight}px -apple-system,sans-serif;white-space:pre-line;overflow-wrap:anywhere;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:${lines};overflow:hidden">${safe}</div>`,
      });
      this.mounted = true;
      if (version === this.version) {
        this.timer = setTimeout(() => this.clear(), durationSeconds * 1000 || Math.max(5000, excerpt.length * 60));
        this.timer.unref();
      }
    }).catch(error => this.warn(`Reply canvas unavailable: ${error}`));
  }

  private async resolveGaze(gaze: Parameters<ReplyCanvas['show']>[1]): Promise<ReplyGaze | undefined> {
    if (!gaze) return undefined;
    let timer: NodeJS.Timeout | undefined;
    try {
      const timeout = new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), GAZE_WAIT_MS); });
      return (await Promise.race([Promise.resolve(gaze), timeout])) ?? undefined;
    } catch {
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }

  private clear(): Promise<void> {
    clearTimeout(this.timer);
    this.lastReply = undefined;
    ++this.version;
    this.pending = this.pending.then(async () => {
      if (this.mounted) await this.overlay().unmountLayer(this.id);
      this.mounted = false;
    }).catch(error => this.warn(`Could not remove reply: ${error}`));
    return this.pending;
  }

  close(): Promise<void> {
    if (this.closed) return this.pending;
    this.closed = true;
    ++this.statusVersion;
    this.pending = this.clear().then(async () => {
      if (this.statusMounted) await this.overlay().unmountLayer(`${this.id}-status`);
      this.statusMounted = false;
    }).catch(error => this.warn(`Could not remove voice status: ${error}`))
      .finally(() => { active.delete(this); });
    return this.pending;
  }
}
