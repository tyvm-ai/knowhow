// macOS ScreenCaptureKit persistent stream bridge.
// Compiled as an Objective-C translation unit; linked into the napi addon.
// Requires macOS 12.3+ (ScreenCaptureKit) and Screen Recording TCC permission.
//
// C API (declared in macos_stream.rs extern "C" block):
//   knowhow_stream_start(opts*) -> uint64_t  stream_id, 0 = error
//   knowhow_stream_latest_frame(stream_id, after_sequence, ...) -> int 1/0
//   knowhow_stream_diff(stream_id, after_sequence, opts*, out_result*) -> int 1/0
//   knowhow_stream_stop(stream_id)

#import <ScreenCaptureKit/ScreenCaptureKit.h>
#import <CoreMedia/CoreMedia.h>
#import <CoreGraphics/CoreGraphics.h>
#import <Accelerate/Accelerate.h>
#import <dispatch/dispatch.h>
#import <os/lock.h>
#import <stdint.h>
#import <string.h>
#import <stdlib.h>
#import <stdarg.h>
#import <stdio.h>
#import <time.h>

// ── Options struct (keep in sync with macos_stream.rs) ──────────────────────

typedef struct {
    double   region_x;
    double   region_y;
    double   region_w;
    double   region_h;
    int32_t  use_region;     // 1 = honour region_*, 0 = whole display
    uint32_t display_id;     // CGDirectDisplayID; 0 = main display
    float    scale;          // 0 < scale <= 1; 1.0 = native resolution
    float    fps;            // desired frames/sec (clamped 1..60)
    uint32_t frames_to_keep; // ring-buffer capacity  (clamped 1..256)
} KnowhowStreamOptions;

typedef struct {
    double   roi_x;
    double   roi_y;
    double   roi_w;
    double   roi_h;
    int32_t  use_roi;
    uint32_t pixel_threshold;
    uint32_t tile_size;
    uint32_t min_changed_pixels;
    double   max_changed_fraction;
    uint32_t max_regions;
} KnowhowDiffOptions;

typedef struct {
    double   x;
    double   y;
    double   width;
    double   height;
    double   cx;
    double   cy;
    uint32_t changed_pixels;
} KnowhowDiffRegion;

typedef struct {
    uint64_t          sequence;
    int64_t           captured_at_ms;
    uint32_t          width;
    uint32_t          height;
    int32_t           has_prev;
    int32_t           full_change;
    uint32_t          total_changed_pixels;
    double            changed_fraction;
    KnowhowDiffRegion *regions;       // malloc'd; caller frees via free()
    uint32_t          region_count;
} KnowhowDiffResult;

// ── Frame ring buffer ────────────────────────────────────────────────────────

typedef struct {
    uint8_t  *data;            // RGBA bytes (malloc'd); NULL = empty slot
    uint32_t  width;
    uint32_t  height;
    uint64_t  sequence;
    int64_t   captured_at_ms;
} KnowhowFrame;

typedef struct {
    KnowhowFrame  *frames;
    uint32_t       capacity;
    uint32_t       write_idx;
    uint64_t       next_seq;
    os_unfair_lock lock;
} KnowhowFrameRing;

static KnowhowFrameRing *ring_alloc(uint32_t capacity) {
    KnowhowFrameRing *r = calloc(1, sizeof(KnowhowFrameRing));
    r->frames    = calloc(capacity, sizeof(KnowhowFrame));
    r->capacity  = capacity;
    r->next_seq  = 1;
    r->lock      = OS_UNFAIR_LOCK_INIT;
    return r;
}

static void ring_free(KnowhowFrameRing *r) {
    if (!r) return;
    for (uint32_t i = 0; i < r->capacity; i++) free(r->frames[i].data);
    free(r->frames);
    free(r);
}

static void ring_push(KnowhowFrameRing *r,
                      const uint8_t *rgba, uint32_t width, uint32_t height,
                      int64_t captured_at_ms) {
    os_unfair_lock_lock(&r->lock);
    KnowhowFrame *slot = &r->frames[r->write_idx];
    uint32_t sz = width * height * 4;
    if (!slot->data || slot->width != width || slot->height != height) {
        free(slot->data);
        slot->data = malloc(sz);
    }
    if (slot->data) {
        memcpy(slot->data, rgba, sz);
        slot->width          = width;
        slot->height         = height;
        slot->sequence       = r->next_seq++;
        slot->captured_at_ms = captured_at_ms;
    }
    r->write_idx = (r->write_idx + 1) % r->capacity;
    os_unfair_lock_unlock(&r->lock);
}

// Returns 1 and copies latest frame (sequence > after_sequence) into out_*.
// *out_data is malloc'd — caller must free().
static int ring_latest(KnowhowFrameRing *r, uint64_t after_sequence,
                       uint8_t **out_data, uint32_t *out_width, uint32_t *out_height,
                       uint64_t *out_seq, int64_t *out_ts_ms) {
    os_unfair_lock_lock(&r->lock);
    KnowhowFrame *best = NULL;
    for (uint32_t i = 0; i < r->capacity; i++) {
        KnowhowFrame *f = &r->frames[i];
        if (!f->data || f->sequence <= after_sequence) continue;
        if (!best || f->sequence > best->sequence) best = f;
    }
    if (!best) { os_unfair_lock_unlock(&r->lock); return 0; }
    uint32_t sz = best->width * best->height * 4;
    uint8_t *copy = malloc(sz);
    if (!copy)   { os_unfair_lock_unlock(&r->lock); return 0; }
    memcpy(copy, best->data, sz);
    *out_data  = copy;
    *out_width  = best->width;
    *out_height = best->height;
    *out_seq    = best->sequence;
    *out_ts_ms  = best->captured_at_ms;
    os_unfair_lock_unlock(&r->lock);
    return 1;
}

// ── Stream record ────────────────────────────────────────────────────────────

@class KnowhowStreamDelegate;

typedef struct {
    uint64_t              stream_id;
    void                 *stream_retained;  // __bridge_retained SCStream *
    KnowhowStreamDelegate *delegate;
    dispatch_queue_t       output_queue;
    KnowhowFrameRing     *ring;
    float                 scale;
    uint32_t              target_w;
    uint32_t              target_h;
    double                origin_x;     // virtual-desktop top-left X of stream
    double                origin_y;     // virtual-desktop top-left Y of stream
    double                px_per_pt_x;  // frame pixels per virtual-desktop point
    double                px_per_pt_y;
} KnowhowStreamRecord;

// ── Global registry ──────────────────────────────────────────────────────────

static os_unfair_lock        g_lock     = OS_UNFAIR_LOCK_INIT;
static KnowhowStreamRecord **g_records  = NULL;
static uint32_t              g_len      = 0;
static uint32_t              g_cap      = 0;
static uint64_t              g_next_id  = 1;

// Last start/stop diagnostic (phase + reason), readable from Rust so a timeout
// is reported with *which* phase stalled instead of a generic failure.
static char g_last_err[512] = {0};

static void set_last_error(const char *fmt, ...) __attribute__((format(printf, 1, 2)));
static void set_last_error(const char *fmt, ...) {
    char tmp[512];
    va_list ap; va_start(ap, fmt);
    vsnprintf(tmp, sizeof(tmp), fmt, ap);
    va_end(ap);
    os_unfair_lock_lock(&g_lock);
    memcpy(g_last_err, tmp, sizeof(g_last_err));
    os_unfair_lock_unlock(&g_lock);
}

// Copies the last diagnostic (NUL-terminated) into buf; returns its length.
size_t knowhow_stream_last_error(char *buf, size_t len) {
    if (!buf || len == 0) return 0;
    os_unfair_lock_lock(&g_lock);
    strncpy(buf, g_last_err, len - 1);
    buf[len - 1] = 0;
    os_unfair_lock_unlock(&g_lock);
    return strlen(buf);
}

static void registry_add(KnowhowStreamRecord *rec) {
    os_unfair_lock_lock(&g_lock);
    if (g_len == g_cap) {
        uint32_t nc = g_cap == 0 ? 4 : g_cap * 2;
        g_records = realloc(g_records, nc * sizeof(void *));
        g_cap = nc;
    }
    g_records[g_len++] = rec;
    os_unfair_lock_unlock(&g_lock);
}

// Removes record from registry and returns it (caller owns it after this).
static KnowhowStreamRecord *registry_take(uint64_t stream_id) {
    os_unfair_lock_lock(&g_lock);
    KnowhowStreamRecord *found = NULL;
    for (uint32_t i = 0; i < g_len; i++) {
        if (g_records[i]->stream_id == stream_id) {
            found = g_records[i];
            g_records[i] = g_records[--g_len];
            break;
        }
    }
    os_unfair_lock_unlock(&g_lock);
    return found;
}

static KnowhowStreamRecord *registry_find(uint64_t stream_id) {
    os_unfair_lock_lock(&g_lock);
    KnowhowStreamRecord *found = NULL;
    for (uint32_t i = 0; i < g_len; i++) {
        if (g_records[i]->stream_id == stream_id) { found = g_records[i]; break; }
    }
    os_unfair_lock_unlock(&g_lock);
    return found;
}

// ── Delegate ─────────────────────────────────────────────────────────────────

@interface KnowhowStreamDelegate : NSObject <SCStreamDelegate, SCStreamOutput>
@property (nonatomic, assign) KnowhowStreamRecord *record;
@end

@implementation KnowhowStreamDelegate

- (void)stream:(SCStream *)stream
    didOutputSampleBuffer:(CMSampleBufferRef)sampleBuffer
                   ofType:(SCStreamOutputType)type {
    if (type != SCStreamOutputTypeScreen) return;
    KnowhowStreamRecord *rec = self.record;
    if (!rec) return;  // record detached during teardown
    CVImageBufferRef ib = CMSampleBufferGetImageBuffer(sampleBuffer);
    if (!ib) return;

    // Presentation timestamps are monotonic within the stream. Absolute epoch
    // time is neither needed nor desirable for motion deltas.
    CMTime pts = CMSampleBufferGetPresentationTimeStamp(sampleBuffer);
    int64_t captured_at_ms;
    if (CMTIME_IS_VALID(pts) && CMTimeGetSeconds(pts) > 0) {
        captured_at_ms = (int64_t)(CMTimeGetSeconds(pts) * 1000.0);
    } else {
        struct timespec ts; clock_gettime(CLOCK_REALTIME, &ts);
        captured_at_ms = (int64_t)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
    }

    CVPixelBufferLockBaseAddress(ib, kCVPixelBufferLock_ReadOnly);
    size_t width    = CVPixelBufferGetWidth(ib);
    size_t height   = CVPixelBufferGetHeight(ib);
    size_t rowBytes = CVPixelBufferGetBytesPerRow(ib);
    uint8_t *src    = CVPixelBufferGetBaseAddress(ib);

    // ScreenCaptureKit already downscales on the GPU to target_w x target_h.
    // Only fall back to CPU vImageScale if the delivered pixel buffer differs.
    uint32_t out_w = rec->target_w > 0 ? rec->target_w : (uint32_t)width;
    uint32_t out_h = rec->target_h > 0 ? rec->target_h : (uint32_t)height;

    // Convert BGRA -> RGBA via vImage channel permutation.
    uint8_t *rgba_native = malloc(width * height * 4);
    if (!rgba_native) {
        CVPixelBufferUnlockBaseAddress(ib, kCVPixelBufferLock_ReadOnly);
        return;
    }

    OSType fmt = CVPixelBufferGetPixelFormatType(ib);
    if (fmt == kCVPixelFormatType_32BGRA) {
        vImage_Buffer vSrc = { src,         height, width, rowBytes    };
        vImage_Buffer vDst = { rgba_native, height, width, width * 4   };
        const uint8_t perm[4] = { 2, 1, 0, 3 };  // BGRA -> RGBA
        vImagePermuteChannels_ARGB8888(&vSrc, &vDst, perm, kvImageNoFlags);
    } else {
        // Assume RGBA / unknown: copy row-by-row.
        for (size_t r = 0; r < height; r++)
            memcpy(rgba_native + r * width * 4, src + r * rowBytes, width * 4);
    }
    CVPixelBufferUnlockBaseAddress(ib, kCVPixelBufferLock_ReadOnly);

    uint8_t *final_rgba = rgba_native;
    uint32_t final_w = (uint32_t)width;
    uint32_t final_h = (uint32_t)height;

    if (out_w != final_w || out_h != final_h) {
        uint8_t *scaled = malloc(out_w * out_h * 4);
        if (scaled) {
            vImage_Buffer vSrc2 = { rgba_native, final_h, final_w, final_w * 4 };
            vImage_Buffer vDst2 = { scaled,      out_h,   out_w,   out_w  * 4 };
            vImageScale_ARGB8888(&vSrc2, &vDst2, NULL, kvImageHighQualityResampling);
            free(rgba_native);
            final_rgba = scaled;
            final_w = out_w;
            final_h = out_h;
        }
    }

    ring_push(rec->ring, final_rgba, final_w, final_h, captured_at_ms);
    free(final_rgba);
}

- (void)stream:(SCStream *)stream didStopWithError:(NSError *)error {
    KnowhowStreamRecord *rec = self.record;
    if (error) {
        NSLog(@"[knowhow-stream %llu] stopped: %@",
              (unsigned long long)(rec ? rec->stream_id : 0), error);
        set_last_error("stream %llu stopped by system: %s",
                       (unsigned long long)(rec ? rec->stream_id : 0),
                       error.localizedDescription.UTF8String ?: "unknown");
    }
}

@end

// ── C API ────────────────────────────────────────────────────────────────────

// Safely discard a record whose stream failed/timed out during startup. The
// record is freed only after ScreenCaptureKit confirms stop AND the output queue
// has drained, so a late-starting stream can never call into freed memory.
// If stop never completes the record is intentionally leaked (bounded, safe).
static void discard_record_async(KnowhowStreamRecord *rec, SCStream *stream) {
    dispatch_queue_t q = rec->output_queue;
    rec->delegate.record = NULL;  // callbacks become no-ops immediately
    [stream stopCaptureWithCompletionHandler:^(NSError *err) {
        (void)err;
        (void)stream;  // keep SCStream alive until stop is confirmed
        dispatch_async(q, ^{
            rec->delegate = nil;
            rec->output_queue = nil;
            ring_free(rec->ring);
            free(rec);
        });
    }];
}

void knowhow_stream_stop(uint64_t stream_id);

uint64_t knowhow_stream_start(const KnowhowStreamOptions *opts_in) {
    if (!opts_in) return 0;
    // Copy: completion handlers can run after this call returns (timeouts), so
    // they must never dereference the caller's stack-allocated options.
    const KnowhowStreamOptions opts_copy = *opts_in;
    const KnowhowStreamOptions *opts = &opts_copy;
    set_last_error("");

    float    scale    = (opts->scale > 0 && opts->scale <= 1.0f) ? opts->scale : 1.0f;
    float    fps      = (opts->fps   > 0 && opts->fps   <= 60.0f) ? opts->fps  : 10.0f;
    uint32_t capacity = (opts->frames_to_keep >= 1 && opts->frames_to_keep <= 256)
                        ? opts->frames_to_keep : 4;
    uint32_t req_display = opts->display_id;

    __block uint64_t result_id = 0;
    dispatch_semaphore_t outer_sem = dispatch_semaphore_create(0);

    dispatch_queue_t setup_q = dispatch_queue_create(
        "com.knowhow.stream_setup", DISPATCH_QUEUE_SERIAL);

    dispatch_async(setup_q, ^{
        // Capture the struct by value, not the caller's stack pointer.
        const KnowhowStreamOptions *opts = &opts_copy;
        // ── 1. Discover SCDisplay ──────────────────────────────────────────
        __block SCDisplay *scDisplay = nil;
        __block BOOL denied = NO;
        dispatch_semaphore_t content_sem = dispatch_semaphore_create(0);

        [SCShareableContent getShareableContentWithCompletionHandler:
         ^(SCShareableContent *content, NSError *err) {
            const KnowhowStreamOptions *opts = &opts_copy;
            if (!err) {
                CGDirectDisplayID want = req_display ? (CGDirectDisplayID)req_display
                                                     : CGMainDisplayID();
                if (!req_display && opts->use_region) {
                    CGPoint center = CGPointMake(opts->region_x + opts->region_w / 2.0,
                                                 opts->region_y + opts->region_h / 2.0);
                    for (SCDisplay *d in content.displays) {
                        if (CGRectContainsPoint(CGDisplayBounds((CGDirectDisplayID)d.displayID), center)) {
                            want = (CGDirectDisplayID)d.displayID;
                            break;
                        }
                    }
                }
                for (SCDisplay *d in content.displays) {
                    if ((CGDirectDisplayID)d.displayID == want) { scDisplay = d; break; }
                }
                if (!scDisplay) scDisplay = content.displays.firstObject;
            } else {
                denied = err.code == -3801 && [err.domain hasSuffix:@"SCStreamErrorDomain"];
                NSLog(@"[knowhow-stream] SCShareableContent: %@", err);
                set_last_error("SCShareableContent failed: %s (code %ld)",
                               err.localizedDescription.UTF8String ?: "?", (long)err.code);
            }
            dispatch_semaphore_signal(content_sem);
        }];
        if (dispatch_semaphore_wait(content_sem, dispatch_time(DISPATCH_TIME_NOW, 5 * NSEC_PER_SEC))) {
            set_last_error("phase=SCShareableContent timed out after 5s (replayd/ScreenCaptureKit did not respond; no stream was created)");
            dispatch_semaphore_signal(outer_sem); return;
        }
        if (denied) result_id = UINT64_MAX; // Permission denial, distinct from generic startup failure.

        if (!scDisplay) {
            if (!denied) set_last_error("phase=SCShareableContent returned no displays");
            dispatch_semaphore_signal(outer_sem); return;
        }

        // ── 2. Build filter + config ───────────────────────────────────────
        SCContentFilter *filter =
            [[SCContentFilter alloc] initWithDisplay:scDisplay excludingWindows:@[]];

        SCStreamConfiguration *cfg = [[SCStreamConfiguration alloc] init];
        cfg.minimumFrameInterval = CMTimeMake(1, (int32_t)fps);
        cfg.pixelFormat          = kCVPixelFormatType_32BGRA;
        cfg.showsCursor          = NO;

        CGDirectDisplayID cgDisp = (CGDirectDisplayID)scDisplay.displayID;
        CGRect logBounds = CGDisplayBounds(cgDisp);
        size_t native_w = CGDisplayPixelsWide(cgDisp);
        size_t native_h = CGDisplayPixelsHigh(cgDisp);

        double origin_x = logBounds.origin.x;
        double origin_y = logBounds.origin.y;
        double logical_w = logBounds.size.width > 0 ? logBounds.size.width : (double)native_w;
        double logical_h = logBounds.size.height > 0 ? logBounds.size.height : (double)native_h;
        size_t base_w = native_w;
        size_t base_h = native_h;

        if (opts->use_region && opts->region_w > 0 && opts->region_h > 0) {
            double sf = logBounds.size.width > 0
                        ? (double)native_w / logBounds.size.width : 1.0;
            size_t cw = (size_t)(opts->region_w * sf + 0.5);
            size_t ch = (size_t)(opts->region_h * sf + 0.5);
            base_w = cw > 0 ? cw : 1;
            base_h = ch > 0 ? ch : 1;
            origin_x = opts->region_x;
            origin_y = opts->region_y;
            logical_w = opts->region_w;
            logical_h = opts->region_h;
            // sourceRect is in display-local logical points; cfg width/height
            // are output pixels. SDK regions use virtual-desktop coordinates.
            cfg.sourceRect = CGRectMake(opts->region_x - logBounds.origin.x,
                                        opts->region_y - logBounds.origin.y,
                                        opts->region_w, opts->region_h);
        }

        // Ask ScreenCaptureKit to downscale on the GPU directly to the scaled size.
        uint32_t scaled_w = (uint32_t)((double)base_w * scale + 0.5);
        uint32_t scaled_h = (uint32_t)((double)base_h * scale + 0.5);
        if (scaled_w < 1) scaled_w = 1;
        if (scaled_h < 1) scaled_h = 1;
        cfg.width  = scaled_w;
        cfg.height = scaled_h;

        // ── 3. Allocate record ─────────────────────────────────────────────
        KnowhowStreamRecord *rec = calloc(1, sizeof(KnowhowStreamRecord));
        rec->ring  = ring_alloc(capacity);
        rec->scale = scale;
        rec->target_w    = scaled_w;
        rec->target_h    = scaled_h;
        rec->origin_x    = origin_x;
        rec->origin_y    = origin_y;
        rec->px_per_pt_x = logical_w > 0 ? (double)scaled_w / logical_w : 1.0;
        rec->px_per_pt_y = logical_h > 0 ? (double)scaled_h / logical_h : 1.0;

        os_unfair_lock_lock(&g_lock);
        rec->stream_id = g_next_id++;
        os_unfair_lock_unlock(&g_lock);

        KnowhowStreamDelegate *delegate = [[KnowhowStreamDelegate alloc] init];
        delegate.record = rec;
        rec->delegate   = delegate;

        // ── 4. Create SCStream ─────────────────────────────────────────────
        SCStream *stream = [[SCStream alloc] initWithFilter:filter
                                              configuration:cfg
                                                   delegate:delegate];

        dispatch_queue_t out_q = dispatch_queue_create(
            "com.knowhow.stream_output", DISPATCH_QUEUE_SERIAL);
        rec->output_queue = out_q;
        NSError *addErr = nil;
        if (![stream addStreamOutput:delegate
                                type:SCStreamOutputTypeScreen
                  sampleHandlerQueue:out_q
                               error:&addErr]) {
            NSLog(@"[knowhow-stream] addStreamOutput: %@", addErr);
            set_last_error("phase=addStreamOutput failed: %s", addErr.localizedDescription.UTF8String ?: "?");
            rec->delegate = nil;
            rec->output_queue = nil;
            ring_free(rec->ring);
            free(rec);
            dispatch_semaphore_signal(outer_sem);
            return;
        }

        // Retain SCStream across the ARC boundary so it survives in the record.
        rec->stream_retained = (__bridge_retained void *)stream;

        // ── 5. Start capture ──────────────────────────────────────────────
        dispatch_semaphore_t start_sem = dispatch_semaphore_create(0);
        __block BOOL ok = NO;
        [stream startCaptureWithCompletionHandler:^(NSError *err) {
            if (err) {
                denied = err.code == -3801 && [err.domain hasSuffix:@"SCStreamErrorDomain"];
                NSLog(@"[knowhow-stream] startCapture: %@", err);
                set_last_error("phase=startCapture failed: %s (code %ld)",
                               err.localizedDescription.UTF8String ?: "?", (long)err.code);
            } else ok = YES;
            dispatch_semaphore_signal(start_sem);
        }];
        long timed_out = dispatch_semaphore_wait(start_sem,
            dispatch_time(DISPATCH_TIME_NOW, 5 * NSEC_PER_SEC));

        if (timed_out || !ok) {
            if (timed_out) set_last_error("phase=startCapture timed out after 5s (replayd accepted the stream but never completed start; stream is being stopped asynchronously)");
            if (!timed_out && denied) result_id = UINT64_MAX;
            // Stop + free only after SCK confirms (never free under a live stream).
            SCStream *failed = (__bridge_transfer SCStream *)rec->stream_retained;
            rec->stream_retained = NULL;
            discard_record_async(rec, failed);
            dispatch_semaphore_signal(outer_sem);
            return;
        }

        registry_add(rec);
        result_id = rec->stream_id;
        dispatch_semaphore_signal(outer_sem);
    });

    if (dispatch_semaphore_wait(outer_sem,
            dispatch_time(DISPATCH_TIME_NOW, 12 * NSEC_PER_SEC))) {
        set_last_error("phase=setup watchdog timed out after 12s (setup queue stalled)");
        // Only read the result after the setup block exits. Reclaim any
        // late success that no longer has a caller to own it.
        dispatch_async(setup_q, ^{
            if (result_id && result_id != UINT64_MAX) knowhow_stream_stop(result_id);
        });
        return 0;
    }
    return result_id;
}

int knowhow_stream_latest_frame(uint64_t  stream_id,
                                uint64_t  after_sequence,
                                uint8_t **out_data,
                                uint32_t *out_width,
                                uint32_t *out_height,
                                uint64_t *out_sequence,
                                int64_t  *out_captured_at_ms) {
    KnowhowStreamRecord *rec = registry_find(stream_id);
    if (!rec) return 0;
    return ring_latest(rec->ring, after_sequence,
                       out_data, out_width, out_height,
                       out_sequence, out_captured_at_ms);
}

typedef struct {
    uint32_t count;
    double   sum_x;
    double   sum_y;
    uint32_t min_x;
    uint32_t min_y;
    uint32_t max_x;
    uint32_t max_y;
} DiffTileStat;

static int cmp_diff_region_desc(const void *a, const void *b) {
    const KnowhowDiffRegion *ra = (const KnowhowDiffRegion *)a;
    const KnowhowDiffRegion *rb = (const KnowhowDiffRegion *)b;
    if (rb->changed_pixels > ra->changed_pixels) return 1;
    if (rb->changed_pixels < ra->changed_pixels) return -1;
    return 0;
}

int knowhow_stream_diff(uint64_t                stream_id,
                        uint64_t                after_sequence,
                        const KnowhowDiffOptions *opts,
                        KnowhowDiffResult      *out_res) {
    if (!out_res) return 0;
    memset(out_res, 0, sizeof(KnowhowDiffResult));

    KnowhowStreamRecord *rec = registry_find(stream_id);
    if (!rec || !rec->ring) return 0;

    uint32_t thresh = (opts && opts->pixel_threshold > 0 && opts->pixel_threshold <= 255)
                      ? opts->pixel_threshold : 18;
    uint32_t tile_sz = (opts && opts->tile_size >= 4 && opts->tile_size <= 128)
                       ? opts->tile_size : 16;
    uint32_t min_px = (opts && opts->min_changed_pixels >= 1)
                      ? opts->min_changed_pixels : 2;
    double max_frac = (opts && opts->max_changed_fraction > 0.0 && opts->max_changed_fraction <= 1.0)
                      ? opts->max_changed_fraction : 0.25;
    uint32_t max_reg = (opts && opts->max_regions >= 1 && opts->max_regions <= 256)
                       ? opts->max_regions : 16;

    KnowhowFrameRing *r = rec->ring;
    os_unfair_lock_lock(&r->lock);

    KnowhowFrame *latest = NULL;
    for (uint32_t i = 0; i < r->capacity; i++) {
        KnowhowFrame *f = &r->frames[i];
        if (!f->data || f->sequence <= after_sequence) continue;
        if (!latest || f->sequence > latest->sequence) latest = f;
    }
    if (!latest) {
        os_unfair_lock_unlock(&r->lock);
        return 0;
    }

    KnowhowFrame *prev = NULL;
    for (uint32_t i = 0; i < r->capacity; i++) {
        KnowhowFrame *f = &r->frames[i];
        if (!f->data || f->sequence >= latest->sequence) continue;
        if (f->width != latest->width || f->height != latest->height) continue;
        if (!prev || f->sequence > prev->sequence) prev = f;
    }

    out_res->sequence       = latest->sequence;
    out_res->captured_at_ms = latest->captured_at_ms;
    out_res->width          = latest->width;
    out_res->height         = latest->height;

    if (!prev) {
        out_res->has_prev = 0;
        os_unfair_lock_unlock(&r->lock);
        return 1;
    }
    out_res->has_prev = 1;

    uint32_t fw = latest->width;
    uint32_t fh = latest->height;
    double ox = rec->origin_x;
    double oy = rec->origin_y;
    double sx = rec->px_per_pt_x > 0.0 ? rec->px_per_pt_x : 1.0;
    double sy = rec->px_per_pt_y > 0.0 ? rec->px_per_pt_y : 1.0;

    uint32_t x0 = 0, y0 = 0, x1 = fw, y1 = fh;
    if (opts && opts->use_roi && opts->roi_w > 0.0 && opts->roi_h > 0.0) {
        int64_t rx0 = (int64_t)((opts->roi_x - ox) * sx);
        int64_t ry0 = (int64_t)((opts->roi_y - oy) * sy);
        int64_t rx1 = (int64_t)((opts->roi_x + opts->roi_w - ox) * sx + 0.5);
        int64_t ry1 = (int64_t)((opts->roi_y + opts->roi_h - oy) * sy + 0.5);
        if (rx0 < 0) rx0 = 0;
        if (ry0 < 0) ry0 = 0;
        if (rx1 > (int64_t)fw) rx1 = fw;
        if (ry1 > (int64_t)fh) ry1 = fh;
        if (rx0 >= rx1 || ry0 >= ry1) {
            os_unfair_lock_unlock(&r->lock);
            return 1;
        }
        x0 = (uint32_t)rx0;
        y0 = (uint32_t)ry0;
        x1 = (uint32_t)rx1;
        y1 = (uint32_t)ry1;
    }

    uint32_t rw = x1 - x0;
    uint32_t rh = y1 - y0;
    uint32_t gw = (rw + tile_sz - 1) / tile_sz;
    uint32_t gh = (rh + tile_sz - 1) / tile_sz;
    uint32_t grid_n = gw * gh;

    DiffTileStat *tiles = calloc(grid_n, sizeof(DiffTileStat));
    if (!tiles) {
        os_unfair_lock_unlock(&r->lock);
        return 1;
    }

    const uint8_t *cur  = latest->data;
    const uint8_t *old  = prev->data;
    uint32_t total_changed = 0;

    for (uint32_t y = y0; y < y1; y++) {
        uint32_t gy = (y - y0) / tile_sz;
        size_t row_off = (size_t)y * fw * 4;
        for (uint32_t x = x0; x < x1; x++) {
            size_t off = row_off + (size_t)x * 4;
            int dr = (int)cur[off]     - (int)old[off];     if (dr < 0) dr = -dr;
            int dg = (int)cur[off + 1] - (int)old[off + 1]; if (dg < 0) dg = -dg;
            int db = (int)cur[off + 2] - (int)old[off + 2]; if (db < 0) db = -db;
            if ((uint32_t)dr > thresh || (uint32_t)dg > thresh || (uint32_t)db > thresh) {
                total_changed++;
                DiffTileStat *t = &tiles[gy * gw + (x - x0) / tile_sz];
                if (t->count == 0) {
                    t->min_x = x; t->max_x = x;
                    t->min_y = y; t->max_y = y;
                } else {
                    if (x < t->min_x) t->min_x = x;
                    if (x > t->max_x) t->max_x = x;
                    if (y < t->min_y) t->min_y = y;
                    if (y > t->max_y) t->max_y = y;
                }
                t->count++;
                t->sum_x += (double)x;
                t->sum_y += (double)y;
            }
        }
    }
    os_unfair_lock_unlock(&r->lock);

    double roi_area = (double)rw * (double)rh;
    double frac = roi_area > 0.0 ? (double)total_changed / roi_area : 0.0;
    out_res->total_changed_pixels = total_changed;
    out_res->changed_fraction     = frac;

    if (total_changed == 0 || frac > max_frac) {
        out_res->full_change = (frac > max_frac) ? 1 : 0;
        free(tiles);
        return 1;
    }

    uint8_t  *visited = calloc(grid_n, sizeof(uint8_t));
    uint32_t *queue   = malloc(grid_n * sizeof(uint32_t));
    KnowhowDiffRegion *regs = malloc(grid_n * sizeof(KnowhowDiffRegion));
    uint32_t reg_count = 0;

    if (visited && queue && regs) {
        for (uint32_t idx = 0; idx < grid_n; idx++) {
            if (visited[idx] || tiles[idx].count == 0) continue;
            uint32_t qh = 0, qt = 0;
            queue[qt++] = idx;
            visited[idx] = 1;

            uint32_t c_count = 0;
            double c_sum_x = 0.0, c_sum_y = 0.0;
            uint32_t c_min_x = fw, c_min_y = fh, c_max_x = 0, c_max_y = 0;

            while (qh < qt) {
                uint32_t cur_idx = queue[qh++];
                DiffTileStat *t = &tiles[cur_idx];
                c_count += t->count;
                c_sum_x += t->sum_x;
                c_sum_y += t->sum_y;
                if (t->min_x < c_min_x) c_min_x = t->min_x;
                if (t->min_y < c_min_y) c_min_y = t->min_y;
                if (t->max_x > c_max_x) c_max_x = t->max_x;
                if (t->max_y > c_max_y) c_max_y = t->max_y;

                uint32_t gx = cur_idx % gw;
                uint32_t gy = cur_idx / gw;
                for (int dy = -1; dy <= 1; dy++) {
                    int ny = (int)gy + dy;
                    if (ny < 0 || ny >= (int)gh) continue;
                    for (int dx = -1; dx <= 1; dx++) {
                        if (dx == 0 && dy == 0) continue;
                        int nx = (int)gx + dx;
                        if (nx < 0 || nx >= (int)gw) continue;
                        uint32_t nidx = (uint32_t)ny * gw + (uint32_t)nx;
                        if (!visited[nidx] && tiles[nidx].count > 0) {
                            visited[nidx] = 1;
                            queue[qt++] = nidx;
                        }
                    }
                }
            }

            if (c_count >= min_px) {
                KnowhowDiffRegion *dr = &regs[reg_count++];
                dr->x      = ox + (double)c_min_x / sx;
                dr->y      = oy + (double)c_min_y / sy;
                dr->width  = (double)(c_max_x - c_min_x + 1) / sx;
                dr->height = (double)(c_max_y - c_min_y + 1) / sy;
                dr->cx     = ox + (c_sum_x / (double)c_count) / sx;
                dr->cy     = oy + (c_sum_y / (double)c_count) / sy;
                dr->changed_pixels = c_count;
            }
        }

        if (reg_count > 1) {
            qsort(regs, reg_count, sizeof(KnowhowDiffRegion), cmp_diff_region_desc);
        }
        if (reg_count > max_reg) reg_count = max_reg;
        if (reg_count > 0) {
            out_res->regions = malloc(reg_count * sizeof(KnowhowDiffRegion));
            if (out_res->regions) {
                memcpy(out_res->regions, regs, reg_count * sizeof(KnowhowDiffRegion));
                out_res->region_count = reg_count;
            }
        }
    }

    free(regs);
    free(queue);
    free(visited);
    free(tiles);
    return 1;
}

void knowhow_stream_free_diff_regions(KnowhowDiffRegion *regions) {
    free(regions);
}

void knowhow_stream_stop(uint64_t stream_id) {
    KnowhowStreamRecord *rec = registry_take(stream_id);
    if (!rec) return;
    SCStream *stream = (__bridge_transfer SCStream *)rec->stream_retained;
    rec->stream_retained = NULL;
    dispatch_semaphore_t stop_sem = dispatch_semaphore_create(0);
    const uint64_t stopping_id = rec->stream_id;
    rec->delegate.record = NULL;
    [stream stopCaptureWithCompletionHandler:^(NSError *err) {
        if (err) NSLog(@"[knowhow-stream %llu] stopCapture: %@",
                       (unsigned long long)stopping_id, err);
        dispatch_async(rec->output_queue, ^{
            rec->delegate = nil;
            rec->output_queue = nil;
            ring_free(rec->ring);
            free(rec);
            dispatch_semaphore_signal(stop_sem);
        });
    }];
    // The completion owns cleanup even if the bounded wait expires.
    if (dispatch_semaphore_wait(stop_sem, dispatch_time(DISPATCH_TIME_NOW, 5 * NSEC_PER_SEC))) {
        set_last_error("stream %llu stopCapture timed out after 5s; teardown deferred",
                       (unsigned long long)stopping_id);
    }
}
