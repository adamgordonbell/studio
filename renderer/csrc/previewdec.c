// The preview's decoder (src/bin/studio-preview/media.rs): libavformat + libavcodec in the process, so the file
// stays open and a seek costs only the decode from the keyframe before it. studio-render reads frames from ffmpeg
// processes instead (src/decode.rs); a process per seek is too slow to scrub with (~/sandbox/studio-next/spikes/
// preview/REPORT.md).
//
// Frames come out as the export path's decoders give them (decode::Meta): tightly packed 8-bit planes Y, U, V[, A]
// at 4:2:0; 10-bit samples cut to 8 by dropping the low two bits (decode::narrow); any other layout through
// swscale to 8-bit 4:2:0. Each frame carries its own timestamp in ms, which is what the renderer picks by.
#include <libavcodec/avcodec.h>
#include <libavformat/avformat.h>
#include <libavutil/pixdesc.h>
#include <libswscale/swscale.h>
#include <math.h>
#include <stdlib.h>
#include <string.h>

typedef struct PDec {
    AVFormatContext *fmt;
    AVCodecContext *ctx;
    AVPacket *pkt;
    AVFrame *frm;
    struct SwsContext *sws;
    int vs;
    double tb_ms;
    int eof;
    int has; // frm holds a frame not yet copied
} PDec;

void pdec_close(PDec *d) {
    if (!d) return;
    sws_freeContext(d->sws);
    av_frame_free(&d->frm);
    av_packet_free(&d->pkt);
    avcodec_free_context(&d->ctx);
    avformat_close_input(&d->fmt);
    free(d);
}

// `decoder`: a decoder by name ("libvpx-vp9" for VP9 with alpha: ffmpeg's own drops the alpha plane), or "" for the
// stream's default. `threads`: 0 lets libavcodec choose.
PDec *pdec_open(const char *path, const char *decoder, int threads) {
    PDec *d = calloc(1, sizeof(PDec));
    if (avformat_open_input(&d->fmt, path, NULL, NULL) < 0) { free(d); return NULL; }
    if (avformat_find_stream_info(d->fmt, NULL) < 0) { pdec_close(d); return NULL; }
    d->vs = av_find_best_stream(d->fmt, AVMEDIA_TYPE_VIDEO, -1, -1, NULL, 0);
    if (d->vs < 0) { pdec_close(d); return NULL; }
    for (unsigned i = 0; i < d->fmt->nb_streams; i++)
        if ((int)i != d->vs) d->fmt->streams[i]->discard = AVDISCARD_ALL;
    AVStream *st = d->fmt->streams[d->vs];
    const AVCodec *c = decoder && *decoder ? avcodec_find_decoder_by_name(decoder) : avcodec_find_decoder(st->codecpar->codec_id);
    if (!c) { pdec_close(d); return NULL; }
    d->ctx = avcodec_alloc_context3(c);
    avcodec_parameters_to_context(d->ctx, st->codecpar);
    d->ctx->thread_count = threads;
    if (avcodec_open2(d->ctx, c, NULL) < 0) { pdec_close(d); return NULL; }
    d->pkt = av_packet_alloc();
    d->frm = av_frame_alloc();
    d->tb_ms = av_q2d(st->time_base) * 1000.0;
    return d;
}

// After this, pdec_next gives frames from the keyframe at or before `ms` on.
int pdec_seek(PDec *d, double ms) {
    int64_t ts = (int64_t)floor(ms / d->tb_ms);
    int r = ms <= 0 ? av_seek_frame(d->fmt, d->vs, INT64_MIN, AVSEEK_FLAG_BACKWARD | AVSEEK_FLAG_ANY)
                    : av_seek_frame(d->fmt, d->vs, ts, AVSEEK_FLAG_BACKWARD);
    if (ms <= 0 && r < 0) r = avformat_seek_file(d->fmt, d->vs, INT64_MIN, 0, 0, 0);
    avcodec_flush_buffers(d->ctx);
    d->eof = 0;
    d->has = 0;
    return r;
}

// Decode the next frame. Returns 1 and its timestamp (ms) and size, or 0 at the end of the stream, or < 0 on an
// error. The frame is held until the next call; pdec_copy takes its planes.
int pdec_next(PDec *d, double *pts_ms, int *w, int *h) {
    for (;;) {
        int r = avcodec_receive_frame(d->ctx, d->frm);
        if (r == 0) {
            int64_t ts = d->frm->best_effort_timestamp;
            if (ts == AV_NOPTS_VALUE) ts = d->frm->pts;
            *pts_ms = ts == AV_NOPTS_VALUE ? -INFINITY : ts * d->tb_ms;
            *w = d->frm->width;
            *h = d->frm->height;
            d->has = 1;
            return 1;
        }
        if (r == AVERROR_EOF) return 0;
        if (r != AVERROR(EAGAIN)) return r;
        if (d->eof) return 0;
        do {
            av_packet_unref(d->pkt);
            r = av_read_frame(d->fmt, d->pkt);
        } while (r >= 0 && d->pkt->stream_index != d->vs);
        if (r < 0) d->eof = 1;
        r = avcodec_send_packet(d->ctx, r >= 0 ? d->pkt : NULL);
        if (r < 0 && r != AVERROR(EAGAIN) && r != AVERROR_EOF) {
            // a damaged packet: skip it, as ffmpeg does
            continue;
        }
    }
}

static void plane8(uint8_t **out, const uint8_t *src, int stride, int w, int h, int ten) {
    for (int y = 0; y < h; y++) {
        const uint8_t *row = src + (ptrdiff_t)y * stride;
        if (ten) {
            const uint16_t *s = (const uint16_t *)row;
            uint8_t *o = *out;
            for (int x = 0; x < w; x++) o[x] = (uint8_t)(s[x] >> 2);
        } else {
            memcpy(*out, row, w);
        }
        *out += w;
    }
}

// The held frame's planes into `out` (Y, U, V[, A] when `alpha`), 8-bit 4:2:0, tightly packed. Returns the bytes
// written, or -1 when `out` is too small or the frame cannot be converted.
long pdec_copy(PDec *d, uint8_t *out, size_t cap, int alpha) {
    if (!d->has) return -1;
    const AVFrame *f = d->frm;
    int w = f->width, h = f->height, cw = (w + 1) / 2, ch = (h + 1) / 2;
    size_t need = (size_t)w * h * (alpha ? 2 : 1) + 2 * (size_t)cw * ch;
    if (need > cap) return -1;
    uint8_t *o = out;
    int fmt = f->format;
    int direct = (fmt == AV_PIX_FMT_YUV420P || fmt == AV_PIX_FMT_YUVJ420P || fmt == AV_PIX_FMT_YUV420P10LE) && !alpha;
    if (alpha && fmt == AV_PIX_FMT_YUVA420P) direct = 1;
    if (direct) {
        int ten = fmt == AV_PIX_FMT_YUV420P10LE;
        plane8(&o, f->data[0], f->linesize[0], w, h, ten);
        plane8(&o, f->data[1], f->linesize[1], cw, ch, ten);
        plane8(&o, f->data[2], f->linesize[2], cw, ch, ten);
        if (alpha) plane8(&o, f->data[3], f->linesize[3], w, h, 0);
        return (long)need;
    }
    enum AVPixelFormat want = alpha ? AV_PIX_FMT_YUVA420P : AV_PIX_FMT_YUV420P;
    d->sws = sws_getCachedContext(d->sws, w, h, fmt, w, h, want, SWS_BILINEAR, NULL, NULL, NULL);
    if (!d->sws) return -1;
    uint8_t *dst[4] = {out, out + (size_t)w * h, out + (size_t)w * h + (size_t)cw * ch,
                       alpha ? out + (size_t)w * h + 2 * (size_t)cw * ch : NULL};
    int dst_stride[4] = {w, cw, cw, alpha ? w : 0};
    sws_scale(d->sws, (const uint8_t *const *)f->data, f->linesize, 0, h, dst, dst_stride);
    return (long)need;
}
