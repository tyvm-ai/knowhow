// Manual macOS smoke test (briefly shows one click-through green rectangle).
// clang -fobjc-arc -framework AppKit -framework QuartzCore -framework CoreGraphics test/macos-overlay.m -o /tmp/overlay-test && /tmp/overlay-test
#import "../src/platform/macos_overlay.m"
#include <assert.h>
#include <unistd.h>

int main(void) {
  @autoreleasepool {
    KnowhowOverlayPrimitive marker = {.x=300, .y=300, .width=92, .height=72,
                                      .green=1, .alpha=1, .line_width=4};
    knowhow_overlay_show(&marker, 1);
    assert(knowhowPanels.count == 1);
    NSPanel *panel = knowhowPanels.firstObject;
    assert(panel.isVisible && panel.ignoresMouseEvents);
    assert(NSEqualSizes(panel.frame.size, NSMakeSize(256, 256)));
    KnowhowOverlayView *view = (KnowhowOverlayView *)panel.contentView;
    NSArray *initial = view.primitives;
    for (int i = 0; i < 3; i++) {
      usleep(200000);
      marker.x += 25;
      knowhow_overlay_show(&marker, 1);
      assert(knowhowPanels.count == 1 && knowhowPanels.firstObject == panel);
      assert([initial isEqualToArray:view.primitives]);
      assert(panel.frame.origin.x + [initial[0][@"x"] doubleValue] == marker.x);
    }
    knowhow_overlay_clear();
    assert(!panel.isVisible && knowhowPanels.count == 0);
  }
  return 0;
}
