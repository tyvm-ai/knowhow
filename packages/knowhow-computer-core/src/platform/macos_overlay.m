#import <AppKit/AppKit.h>
#import <dispatch/dispatch.h>
#import <QuartzCore/QuartzCore.h>

// Keep this ABI in sync with NativeOverlayPrimitive in macos_overlay.rs.
typedef struct {
  int32_t kind; // 0 rect, 1 circle, 2 line, 3 point, 4 text
  double x;
  double y;
  double width;
  double height;
  double x2;
  double y2;
  double red;
  double green;
  double blue;
  double alpha;
  double line_width;
  const char *text;
  double font_size;
} KnowhowOverlayPrimitive;

@interface KnowhowOverlayView : NSView
@property(nonatomic, copy) NSArray<NSDictionary *> *primitives;
@property(nonatomic) CGFloat desktopTop;
@property(nonatomic) NSPoint screenOrigin;
@end

@implementation KnowhowOverlayView
- (BOOL)isOpaque { return NO; }
- (BOOL)acceptsFirstResponder { return NO; }

- (void)drawRect:(NSRect)dirtyRect {
  [super drawRect:dirtyRect];
  CGContextRef context = NSGraphicsContext.currentContext.CGContext;
  CGContextClearRect(context, NSRectToCGRect(dirtyRect));
  CGContextSetLineCap(context, kCGLineCapRound);
  CGContextSetLineJoin(context, kCGLineJoinRound);

  for (NSDictionary *item in self.primitives) {
    const int kind = [item[@"kind"] intValue];
    const CGFloat x = [item[@"x"] doubleValue];
    const CGFloat y = [item[@"y"] doubleValue];
    const CGFloat width = [item[@"width"] doubleValue];
    const CGFloat height = [item[@"height"] doubleValue];
    const CGFloat x2 = [item[@"x2"] doubleValue];
    const CGFloat y2 = [item[@"y2"] doubleValue];
    const CGFloat lineWidth = MAX(1.0, [item[@"lineWidth"] doubleValue]);
    NSColor *color = [NSColor colorWithCalibratedRed:[item[@"red"] doubleValue]
                                                green:[item[@"green"] doubleValue]
                                                 blue:[item[@"blue"] doubleValue]
                                                alpha:[item[@"alpha"] doubleValue]];
    CGContextSetStrokeColorWithColor(context, color.CGColor);
    CGContextSetFillColorWithColor(context, color.CGColor);
    CGContextSetLineWidth(context, lineWidth);

    // Input uses the computer-use virtual desktop (top-left origin). AppKit's
    // global coordinate space has its origin at the primary display's bottom-left.
    const CGFloat cocoaY = self.desktopTop - y;
    if (kind == 0 || kind == 1) {
      NSRect localRect = NSMakeRect(x - self.screenOrigin.x,
                                    cocoaY - height - self.screenOrigin.y,
                                    width, height);
      if (kind == 0) CGContextStrokeRect(context, NSRectToCGRect(localRect));
      else CGContextStrokeEllipseInRect(context, NSRectToCGRect(localRect));
    } else if (kind == 2) {
      NSPoint from = NSMakePoint(x - self.screenOrigin.x, cocoaY - self.screenOrigin.y);
      NSPoint to = NSMakePoint(x2 - self.screenOrigin.x,
                               self.desktopTop - y2 - self.screenOrigin.y);
      CGContextBeginPath(context);
      CGContextMoveToPoint(context, from.x, from.y);
      CGContextAddLineToPoint(context, to.x, to.y);
      CGContextStrokePath(context);
    } else if (kind == 3) {
      NSPoint center = NSMakePoint(x - self.screenOrigin.x, cocoaY - self.screenOrigin.y);
      const CGFloat radius = MAX(2.0, width > 0 ? width / 2.0 : lineWidth * 1.5);
      CGContextFillEllipseInRect(context, CGRectMake(center.x - radius, center.y - radius,
                                                      radius * 2.0, radius * 2.0));
    } else if (kind == 4) {
      NSString *text = item[@"text"];
      const CGFloat fontSize = MAX(8.0, [item[@"fontSize"] doubleValue]);
      NSDictionary *attributes = @{NSFontAttributeName: [NSFont monospacedSystemFontOfSize:fontSize weight:NSFontWeightBold],
                                    NSForegroundColorAttributeName: color,
                                    NSStrokeColorAttributeName: NSColor.blackColor,
                                    NSStrokeWidthAttributeName: @(-3.0)};
      NSPoint point = NSMakePoint(x - self.screenOrigin.x,
                                 cocoaY - fontSize - self.screenOrigin.y);
      [text drawAtPoint:point withAttributes:attributes];
    }
  }
}
@end

static NSMutableArray<NSPanel *> *knowhowPanels;

static void knowhow_on_main(void (^block)(void)) {
  if ([NSThread isMainThread]) block();
  else dispatch_sync(dispatch_get_main_queue(), block);
}

static void knowhow_clear_panels(void) {
  // orderOut alone is not enough: this process never runs an AppKit event
  // loop, so the removal was never committed to WindowServer and old labels
  // stayed on screen until the next show. Close the panels and drain the
  // queue so the change is flushed now.
  for (NSPanel *panel in knowhowPanels) {
    [panel orderOut:nil];
    [panel close];
  }
  [knowhowPanels removeAllObjects];
}
static void knowhow_drain_events(void) {
  // Never wait for events or drain an unbounded queue on the Node thread.
  for (int i = 0; i < 16; i++) {
    NSEvent *event = [NSApp nextEventMatchingMask:NSEventMaskAny untilDate:NSDate.distantPast
                                         inMode:NSDefaultRunLoopMode dequeue:YES];
    if (!event) break;
    [NSApp sendEvent:event];
  }
  [NSApp updateWindows];
  [CATransaction flush];
}

static void knowhow_render(const KnowhowOverlayPrimitive *items, size_t count) {
  // Copy across the FFI boundary before dispatching. The Rust Vec is only valid
  // for the duration of this call.
  NSMutableArray<NSDictionary *> *primitives = [NSMutableArray arrayWithCapacity:count];
  for (size_t i = 0; i < count; i++) {
    const KnowhowOverlayPrimitive p = items[i];
    [primitives addObject:@{
      @"kind": @(p.kind), @"x": @(p.x), @"y": @(p.y),
      @"width": @(p.width), @"height": @(p.height),
      @"x2": @(p.x2), @"y2": @(p.y2),
      @"red": @(p.red), @"green": @(p.green), @"blue": @(p.blue),
      @"alpha": @(p.alpha), @"lineWidth": @(p.line_width),
      @"text": p.text ? [NSString stringWithUTF8String:p.text] : @"",
      @"fontSize": @(p.font_size)
    }];
  }

  knowhow_on_main(^{
    if (primitives.count == 0) {
      if (knowhowPanels.count) {
        knowhow_clear_panels();
        knowhow_drain_events();
      }
      return;
    }

    if (!knowhowPanels) {
      knowhowPanels = [NSMutableArray array];
      NSApplication *application = [NSApplication sharedApplication];
      [application setActivationPolicy:NSApplicationActivationPolicyAccessory];
      if (!application.isRunning) [application finishLaunching];
    }
    NSArray<NSScreen *> *screens = NSScreen.screens;
    const CGFloat desktopTop = NSMaxY(screens.firstObject.frame);

    // A gaze marker needs one tiny backing store, not a desktop per sample.
    // Normalize to local coordinates so motion alone never requires repainting.
    const KnowhowOverlayPrimitive p = items[0];
    BOOL marker = count == 1 && p.kind == 0 && p.width <= 224 && p.height <= 224;
    NSRect tile = NSMakeRect(floor(p.x) - 16, desktopTop - floor(p.y) - 240, 256, 256);
    if (marker) {
      NSMutableDictionary *local = [primitives.firstObject mutableCopy];
      local[@"x"] = @(p.x - tile.origin.x);
      local[@"y"] = @(p.y - floor(p.y) + 16);
      local[@"x2"] = @0;
      local[@"y2"] = @0;
      primitives[0] = local;
    }
    NSUInteger needed = marker && screens.count ? 1 : screens.count;
    while (knowhowPanels.count > needed) {
      [knowhowPanels.lastObject close];
      [knowhowPanels removeLastObject];
    }

    while (knowhowPanels.count < needed) {
      NSPanel *panel = [[NSPanel alloc]
        initWithContentRect:(marker ? tile : screens[knowhowPanels.count].frame)
                  styleMask:NSWindowStyleMaskBorderless | NSWindowStyleMaskNonactivatingPanel
                    backing:NSBackingStoreBuffered
                      defer:NO];
      panel.releasedWhenClosed = NO;
      panel.animationBehavior = NSWindowAnimationBehaviorNone;
      panel.opaque = NO;
      panel.backgroundColor = NSColor.clearColor;
      panel.hasShadow = NO;
      panel.ignoresMouseEvents = YES;
      panel.level = NSScreenSaverWindowLevel;
      panel.collectionBehavior = NSWindowCollectionBehaviorCanJoinAllSpaces |
                                 NSWindowCollectionBehaviorFullScreenAuxiliary |
                                 NSWindowCollectionBehaviorStationary;
      // Keep annotations out of normal screen capture so perception cannot
      // recursively detect its own debug geometry.
      panel.sharingType = NSWindowSharingNone;

      KnowhowOverlayView *view = [[KnowhowOverlayView alloc] initWithFrame:panel.contentView.bounds];
      view.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
      panel.contentView = view;
      [knowhowPanels addObject:panel];
    }

    for (NSUInteger i = 0; i < needed; i++) {
      NSPanel *panel = knowhowPanels[i];
      KnowhowOverlayView *view = (KnowhowOverlayView *)panel.contentView;
      NSRect frame = marker ? tile : screens[i].frame;
      BOOL resized = !NSEqualSizes(panel.frame.size, frame.size);
      if (resized) [panel setFrame:frame display:NO];
      else if (!NSEqualPoints(panel.frame.origin, frame.origin)) [panel setFrameOrigin:frame.origin];
      BOOL repaint = !marker || resized || ![view.primitives isEqualToArray:primitives];
      view.desktopTop = marker ? frame.size.height : desktopTop;
      view.screenOrigin = marker ? NSZeroPoint : frame.origin;
      view.primitives = primitives;
      if (!panel.isVisible) [panel orderFrontRegardless];
      if (repaint) [view display];
    }
    knowhow_drain_events();
  });
}

void knowhow_overlay_show(const KnowhowOverlayPrimitive *items, size_t count) {
  @autoreleasepool { knowhow_render(items, count); }
}

void knowhow_overlay_clear(void) {
  knowhow_overlay_show(NULL, 0);
}
