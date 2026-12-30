/* See sound.h. Which library plays what:
 *   FFmpeg         everything that is recorded sound
 *   libopenmpt     tracker modules
 *   libgme         game music
 *   libsidplayfp   Commodore 64
 *   TinySoundFont  MIDI, and DOOM's MUS, which becomes MIDI first
 * Files that hold several tunes (NSF, SID, GBS ...) are played from the first to the last.
 */
#include "sound.h"

#include <algorithm>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <exception>
#include <memory>
#include <mutex>
#include <stdexcept>
#include <string>
#include <strings.h>
#include <vector>

extern "C" {
#include <libavcodec/avcodec.h>
#include <libavformat/avformat.h>
#include <libavutil/channel_layout.h>
#include <libavutil/intreadwrite.h>
#include <libavutil/opt.h>
#include <libswresample/swresample.h>
}
#include <gme/gme.h>
#include <libopenmpt/libopenmpt.h>
#include <miniz.h>
#include <sidplayfp/SidConfig.h>
#include <sidplayfp/SidInfo.h>
#include <sidplayfp/SidTune.h>
#include <sidplayfp/SidTuneInfo.h>
#include <sidplayfp/builders/resid.h>
#include <sidplayfp/sidplayfp.h>
#define TSF_IMPLEMENTATION
#define TSF_NO_STDIO
#include <tsf.h>
#define TML_IMPLEMENTATION
#define TML_NO_STDIO
#include <tml.h>

#ifndef SF2
#error "SF2: the file with the built-in instruments"
#endif
__asm__(".section .rodata\n.global sf2_data\n.global sf2_end\nsf2_data:\n.incbin \"" SF2 "\"\nsf2_end:\n.byte 0\n.previous\n");
extern "C" const char sf2_data[], sf2_end[];

typedef std::vector<uint8_t> bytes;
static const long long kMost = (0xffffffffLL - 64) / 4;   /* frames that fit into a WAV */
static const int kRate = 48000, kUnknownSeconds = 150;    /* game music that does not say how long it is */
static const size_t kLargest = 256u << 20;                /* of the files that are read as a whole */

struct sound {
    sound_format format{ kRate, 0 };
    long long at = 0;
    virtual ~sound() {}
    virtual int read(int16_t *to, int frames) = 0;        /* how many there were, 0: the end */
    virtual void seek(long long frame) = 0;
};

static bool begins(const bytes &b, const char *magic, size_t at = 0) {
    const size_t n = strlen(magic);
    return b.size() >= at + n && !memcmp(b.data() + at, magic, n);
}
static bool ends(const char *path, const char *const *list) {
    const char *dot = strrchr(path, '.');
    if (dot && !strchr(dot, '/')) for (; *list; ++list) if (!strcasecmp(dot + 1, *list)) return true;
    return false;
}
static bytes load(const char *path, size_t most) {
    bytes b;
    FILE *f = fopen(path, "rb");
    if (!f) throw std::runtime_error("The file cannot be opened.");
    for (size_t n = 1; n && b.size() < most;) {
        const size_t had = b.size();
        b.resize(std::min(most, had ? had * 2 : size_t(65536)));
        n = fread(b.data() + had, 1, b.size() - had, f);
        b.resize(had + n);
    }
    fclose(f);
    return b;
}

/* ---- recorded sound ---- */
struct recorded : sound {
    AVFormatContext *file = nullptr; AVCodecContext *codec = nullptr; SwrContext *mix = nullptr;
    AVPacket *packet = nullptr; AVFrame *frame = nullptr;
    int stream = -1, mix_rate = 0, mix_format = -1; AVChannelLayout mix_layout{};
    bool ended = false, fresh = true;
    long long target = 0, here = 0;                       /* fresh: what lies before `target` is left out. here: where the next piece lies, -1: its time says it */
    std::vector<int16_t> ready; size_t ready_at = 0;
    std::string path;

    recorded(const char *p, const sound_format *know) : path(p) {
        packet = av_packet_alloc(); frame = av_frame_alloc();
        try {
            begin();
            if (know) { format = *know; return; }
            const int rate = codec->sample_rate;
            format.rate = rate > 0 && rate <= 48000 && rate >= 8000 ? rate : rate % 11025 == 0 ? 44100 : 48000;
            double seconds = length();
            if (!(seconds > 0)) throw std::runtime_error("There is no sound in this file.");
            while (seconds * format.rate > kMost) format.rate /= 2;    /* audio books */
            format.frames = std::max(1LL, std::llround(seconds * format.rate));
        } catch (...) { finish(); av_packet_free(&packet); av_frame_free(&frame); throw; }
    }
    ~recorded() override { finish(); av_packet_free(&packet); av_frame_free(&frame); }

    void finish() {
        swr_free(&mix); av_channel_layout_uninit(&mix_layout); mix_format = -1;
        avcodec_free_context(&codec); avformat_close_input(&file);
    }
    void begin() {
        AVDictionary *o = nullptr;
        av_dict_set(&o, "protocol_whitelist", "file", 0);
        const int e = avformat_open_input(&file, path.c_str(), nullptr, &o);
        av_dict_free(&o);
        if (e < 0) throw std::runtime_error("This is not an audio file that can be read.");
        if (avformat_find_stream_info(file, nullptr) < 0) throw std::runtime_error("The file is damaged.");
        const AVCodec *c = nullptr;
        stream = av_find_best_stream(file, AVMEDIA_TYPE_AUDIO, -1, -1, &c, 0);
        if (stream == AVERROR_DECODER_NOT_FOUND) {
            const int s = av_find_best_stream(file, AVMEDIA_TYPE_AUDIO, -1, -1, nullptr, 0);
            throw std::runtime_error(std::string("No decoder for ") + (s >= 0 ? avcodec_get_name(file->streams[s]->codecpar->codec_id) : "this") + ".");
        }
        if (stream < 0) throw std::runtime_error("There is no sound in this file.");
        for (unsigned i = 0; i < file->nb_streams; ++i) if (int(i) != stream) file->streams[i]->discard = AVDISCARD_ALL;
        /* FFmpeg finds a place in ADPCM by the bit rate, which some files have wrong */
        AVCodecParameters *par = file->streams[stream]->codecpar;
        const int samples = par->block_align > 0 && av_get_bits_per_sample(par->codec_id) > 0 && av_get_bits_per_sample(par->codec_id) < 8 ? av_get_audio_frame_duration2(par, par->block_align) : 0;
        if (samples > 0) par->bit_rate = int64_t(par->block_align) * 8 * par->sample_rate / samples;
        /* FFmpeg doubles the frame size in the header of Speex at 32 kHz, but there it is right already: it would play at half the speed */
        if (par->codec_id == AV_CODEC_ID_SPEEX && par->extradata_size >= 60 && !memcmp(par->extradata, "Speex   ", 8) && AV_RL32(par->extradata + 40) == 2 && AV_RL32(par->extradata + 56) == 640)
            AV_WL32(par->extradata + 56, 320);
        codec = avcodec_alloc_context3(c);
        if (!codec || avcodec_parameters_to_context(codec, file->streams[stream]->codecpar) < 0) throw std::runtime_error("The file is damaged.");
        codec->pkt_timebase = file->streams[stream]->time_base; codec->thread_count = 1;
        if (avcodec_open2(codec, c, nullptr) < 0) throw std::runtime_error(std::string("The decoder for ") + c->name + " did not start.");
        ended = false; fresh = true; target = here = 0; ready.clear(); ready_at = 0;
    }
    double length() {
        const AVStream *s = file->streams[stream];
        const bool guessed = file->duration_estimation_method == AVFMT_DURATION_FROM_BITRATE;
        if (!guessed && s->duration > 0) return s->duration * av_q2d(s->time_base);
        if (!guessed && file->duration > 0) return double(file->duration) / AV_TIME_BASE;
        /* the file does not say: go through it once */
        const double guess = file->duration > 0 ? double(file->duration) / AV_TIME_BASE : 0;
        double seconds = 0; bool told = true;
        while (seconds < 7 * 86400 && av_read_frame(file, packet) >= 0) {
            if (packet->stream_index == stream) { if (packet->duration > 0) seconds += packet->duration * av_q2d(s->time_base); else told = false; }
            av_packet_unref(packet);
        }
        if (!told || !(seconds > 0)) {
            long long samples = 0; seconds = 0;
            finish(); begin();
            while (seconds < 86400 && decode()) { samples += frame->nb_samples; seconds = double(samples) / std::max(1, frame->sample_rate); av_frame_unref(frame); }
        }
        finish(); begin();
        return seconds > 0 ? seconds : guess;
    }
    bool decode() {                                       /* the next piece of sound into `frame` */
        for (int bad = 0;;) {
            const int e = avcodec_receive_frame(codec, frame);
            if (e >= 0) return true;
            if (e == AVERROR_EOF || (e != AVERROR(EAGAIN) && ++bad > 200)) return false;
            if (ended) return false;
            const int r = av_read_frame(file, packet);
            if (r < 0) { ended = true; avcodec_send_packet(codec, nullptr); continue; }
            if (packet->stream_index == stream && avcodec_send_packet(codec, packet) < 0 && ++bad > 200) { av_packet_unref(packet); return false; }   /* a damaged piece is left out */
            av_packet_unref(packet);
        }
    }
    bool fill() {
        ready.clear(); ready_at = 0;
        if (!decode()) return false;
        if (frame->sample_rate <= 0) frame->sample_rate = codec->sample_rate;
        if (frame->ch_layout.order == AV_CHANNEL_ORDER_UNSPEC || !av_channel_layout_check(&frame->ch_layout)) {
            const int n = std::max(1, frame->ch_layout.nb_channels);
            av_channel_layout_uninit(&frame->ch_layout); av_channel_layout_default(&frame->ch_layout, n);
        }
        if (!mix || frame->sample_rate != mix_rate || frame->format != mix_format || av_channel_layout_compare(&mix_layout, &frame->ch_layout)) {
            const AVChannelLayout two = AV_CHANNEL_LAYOUT_STEREO;
            swr_free(&mix);
            if (swr_alloc_set_opts2(&mix, &two, AV_SAMPLE_FMT_S16, format.rate, &frame->ch_layout, AVSampleFormat(frame->format), frame->sample_rate, 0, nullptr) < 0 || swr_init(mix) < 0) { swr_free(&mix); av_frame_unref(frame); return true; }
            mix_rate = frame->sample_rate; mix_format = frame->format;
            av_channel_layout_uninit(&mix_layout); av_channel_layout_copy(&mix_layout, &frame->ch_layout);
        }
        const int room = swr_get_out_samples(mix, frame->nb_samples);
        if (room > 0) {
            ready.resize(size_t(room) * 2);
            uint8_t *to = reinterpret_cast<uint8_t *>(ready.data());
            const int n = swr_convert(mix, &to, room, const_cast<const uint8_t **>(frame->extended_data), frame->nb_samples);
            ready.resize(size_t(std::max(0, n)) * 2);
        }
        if (fresh) {
            const AVStream *s = file->streams[stream];
            if (here < 0) {
                if (frame->best_effort_timestamp == AV_NOPTS_VALUE) { from_start(target); return true; }
                here = std::llround((frame->best_effort_timestamp - (s->start_time != AV_NOPTS_VALUE ? s->start_time : 0)) * av_q2d(s->time_base) * format.rate);
            }
            const long long n = (long long)ready.size() / 2;
            if (here + n <= target) { ready.clear(); here += n; }
            else { ready_at = size_t(std::max(0LL, target - here)) * 2; fresh = false; }
        }
        av_frame_unref(frame);
        return true;
    }
    int read(int16_t *to, int frames) override {
        while (ready_at >= ready.size()) if (!fill()) return 0;
        const int n = int(std::min(size_t(frames), (ready.size() - ready_at) / 2));
        memcpy(to, ready.data() + ready_at, size_t(n) * 4); ready_at += size_t(n) * 2;
        return n;
    }
    void from_start(long long to) { av_frame_unref(frame); finish(); begin(); target = to; }   /* slower, but always right */
    void seek(long long to) override {
        const AVStream *s = file->streams[stream];
        /* half a second early: many decoders build on what came before. RealMedia's times are not right after a jump */
        const double early = std::max(0.0, double(to) / format.rate - 0.5);
        const int64_t ts = int64_t(early / av_q2d(s->time_base)) + (s->start_time != AV_NOPTS_VALUE ? s->start_time : 0);
        if (to < format.rate || !strcmp(file->iformat->name, "rm") || av_seek_frame(file, stream, ts, AVSEEK_FLAG_BACKWARD) < 0) { from_start(to); return; }
        avcodec_flush_buffers(codec); swr_free(&mix);
        ended = false; fresh = true; target = to; here = -1; ready.clear(); ready_at = 0;
    }
};

/* ---- tracker modules ---- */
struct module : sound {
    openmpt_module *m;
    explicit module(const bytes &b) {
        m = openmpt_module_create_from_memory2(b.data(), b.size(), openmpt_log_func_silent, nullptr, openmpt_error_func_ignore, nullptr, nullptr, nullptr, nullptr);
        if (!m) throw std::runtime_error("This is not a module that can be read.");
        const double seconds = openmpt_module_get_duration_seconds(m);
        format.frames = std::llround(std::min(std::max(seconds, 1.0), double(kMost) / kRate) * kRate);
    }
    ~module() override { openmpt_module_destroy(m); }
    int read(int16_t *to, int frames) override { return int(openmpt_module_read_interleaved_stereo(m, kRate, size_t(frames), to)); }
    void seek(long long to) override { openmpt_module_set_position_seconds(m, double(to) / kRate); }
};

/* ---- several tunes after another ---- */
struct tunes : sound {
    std::vector<long long> starts{ 0 };                   /* and the end */
    size_t now = size_t(-1);
    void add(double seconds) {
        const long long next = starts.back() + std::llround(std::max(1.0, seconds) * kRate);
        if (next <= kMost) starts.push_back(next);
    }
    void done() { if (starts.size() < 2) throw std::runtime_error("There is no sound in this file."); format.frames = starts.back(); }
    virtual void start(size_t tune) = 0;
    virtual void skip(long long frames) = 0;
    virtual int play(int16_t *to, int frames) = 0;
    int read(int16_t *to, int frames) override {
        if (at >= starts.back()) return 0;
        size_t tune = 0;
        while (at >= starts[tune + 1]) ++tune;
        if (tune != now) { start(tune); now = tune; }
        return play(to, int(std::min((long long)frames, starts[tune + 1] - at)));
    }
    void seek(long long to) override {
        size_t tune = 0;
        while (tune + 2 < starts.size() && to >= starts[tune + 1]) ++tune;
        start(tune); now = tune;
        if (to > starts[tune]) skip(to - starts[tune]);
    }
};

struct game : tunes {
    Music_Emu *e = nullptr;
    std::vector<int> fades;                               /* ms, where a tune without an end gets quieter */
    explicit game(const bytes &b) {
        if (gme_open_data(b.data(), long(b.size()), &e, kRate) || !e) throw std::runtime_error("This game music cannot be read.");
        gme_set_autoload_playback_limit(e, 0);
        for (int i = 0; i < gme_track_count(e); ++i) {
            gme_info_t *info = nullptr; int ms = kUnknownSeconds * 1000, fade = 1;
            if (!gme_track_info(e, &info, i) && info) {
                if (info->length > 0) { ms = info->length; fade = 0; }
                else if (info->loop_length > 0) ms = std::max(0, info->intro_length) + info->loop_length * 2;
                gme_free_info(info);
            }
            fades.push_back(fade && ms > 16000 ? ms - 8000 : 0);
            add(ms / 1000.0);
        }
        try { done(); } catch (...) { gme_delete(e); throw; }
    }
    ~game() override { gme_delete(e); }
    void start(size_t tune) override {
        gme_start_track(e, int(tune));
        if (fades[tune]) gme_set_fade_msecs(e, fades[tune], 8000);
    }
    void skip(long long frames) override { gme_seek_samples(e, int(frames * 2)); }
    int play(int16_t *to, int frames) override { return gme_play(e, frames * 2, to) ? 0 : frames; }
};

struct commodore : tunes {
    std::unique_ptr<SidTune> tune; ReSIDBuilder chips{ "disc-stream" }; std::unique_ptr<sidplayfp> machine;
    explicit commodore(const char *path) : tune(new SidTune(path)), machine(new sidplayfp) {
        if (!tune->getStatus()) throw std::runtime_error("This SID file cannot be read.");
        chips.create(machine->info().maxsids());
        if (!chips.getStatus()) throw std::runtime_error(chips.error());
        SidConfig c = machine->config();
        c.frequency = kRate; c.playback = SidConfig::STEREO; c.samplingMethod = SidConfig::INTERPOLATE; c.sidEmulation = &chips;
        c.powerOnDelay = 0;                               /* (otherwise random, and every part of the file would lie elsewhere) */
        if (!machine->config(c)) throw std::runtime_error(machine->error());
        for (unsigned i = 0; i < tune->getInfo()->songs(); ++i) add(kUnknownSeconds);
        done(); start(0); now = 0;
    }
    void start(size_t n) override {
        machine->stop(); tune->selectSong(unsigned(n) + 1);
        if (!machine->load(tune.get())) throw std::runtime_error(machine->error());
    }
    void skip(long long frames) override {
        int16_t away[4096];
        while (frames > 0) { const int n = play(away, int(std::min(frames, 2048LL))); if (!n) break; frames -= n; }
    }
    int play(int16_t *to, int frames) override { return int(machine->play(to, uint_least32_t(frames) * 2) / 2); }
};

/* ---- MIDI ---- */
static std::mutex sf2_lock;
static std::string sf2_path;
static tsf *sf2_all;

static void big(bytes &b, uint32_t v, int n) { while (n--) b.push_back(uint8_t(v >> (8 * n))); }

/* DOOM's MUS: the same messages in fewer bytes, at 140 ticks a second. Drums are channel 15 there and 9 in MIDI. */
static bytes from_mus(const bytes &m) {
    static const uint8_t control[] = { 0, 0, 1, 7, 10, 11, 91, 93, 64, 67, 120, 123, 126, 127, 121 };
    bytes t, out; uint8_t loud[16]; uint32_t wait = 0;
    memset(loud, 100, sizeof(loud));
    if (m.size() < 16) throw std::runtime_error("The MUS file is too short.");
    size_t at = m[6] | m[7] << 8;
    const auto next = [&]() -> uint8_t { return at < m.size() ? m[at++] : 0; };
    const auto send = [&](uint8_t a, uint8_t b, int c) {
        for (int k = 21; k > 0; k -= 7) if (wait >> k) t.push_back(uint8_t(wait >> k & 127) | 128);
        t.push_back(uint8_t(wait & 127)); wait = 0;
        t.push_back(a); t.push_back(b & 127); if (c >= 0) t.push_back(uint8_t(c & 127));
    };
    while (at < m.size()) {
        const uint8_t e = next(); uint8_t ch = e & 15; const int kind = e >> 4 & 7;
        ch = ch == 15 ? 9 : ch == 9 ? 15 : ch;
        if (kind == 0) send(0x80 | ch, next(), 64);
        else if (kind == 1) { const uint8_t key = next(); if (key & 128) loud[ch] = next() & 127; send(0x90 | ch, key, loud[ch]); }
        else if (kind == 2) { const int bend = next() * 64; send(0xe0 | ch, uint8_t(bend & 127), bend >> 7); }
        else if (kind == 3) { const uint8_t c = next(); if (c < sizeof(control)) send(0xb0 | ch, control[c], 0); }
        else if (kind == 4) { const uint8_t c = next(), v = next(); if (c == 0) send(0xc0 | ch, v, -1); else if (c < sizeof(control)) send(0xb0 | ch, control[c], v); }
        else if (kind == 6) break;
        if (e & 128) { uint32_t w = 0; for (int i = 0; i < 4; ++i) { const uint8_t v = next(); w = w << 7 | (v & 127); if (!(v & 128)) break; } wait = std::min(wait + w, 0x0fffffffu); }
    }
    t.insert(t.end(), { 0, 0xff, 0x2f, 0 });
    const uint8_t head[] = { 'M','T','h','d', 0,0,0,6, 0,0, 0,1, 0,140, 'M','T','r','k' }, tempo[] = { 0, 0xff, 0x51, 3, 0x0f, 0x42, 0x40 };   /* 1000000 µs for 140 ticks */
    out.assign(head, head + sizeof(head)); big(out, uint32_t(t.size() + sizeof(tempo)), 4);
    out.insert(out.end(), tempo, tempo + sizeof(tempo)); out.insert(out.end(), t.begin(), t.end());
    return out;
}

struct midi : sound {
    tsf *synth = nullptr; tml_message *all = nullptr, *next = nullptr; double ms = 0;
    explicit midi(bytes b) {
        if (begins(b, "MUS\x1a")) b = from_mus(b);
        else if (begins(b, "RIFF"))                       /* RMI: MIDI in a RIFF file */
            for (size_t i = 12; i + 8 < b.size(); ++i) if (begins(b, "MThd", i)) { b.erase(b.begin(), b.begin() + long(i)); break; }
        all = tml_load_memory(b.data(), int(b.size()));
        unsigned length = 0;
        if (all) tml_get_info(all, nullptr, nullptr, nullptr, nullptr, &length);
        if (!length) { tml_free(all); throw std::runtime_error("This MIDI file cannot be read."); }
        {
            std::lock_guard<std::mutex> hold(sf2_lock);
            if (!sf2_all && !sf2_path.empty()) try { const bytes own = load(sf2_path.c_str(), 1u << 30); sf2_all = tsf_load_memory(own.data(), int(own.size())); } catch (const std::exception &) { }
            if (!sf2_all) sf2_all = tsf_load_memory(sf2_data, int(sf2_end - sf2_data));
            synth = sf2_all ? tsf_copy(sf2_all) : nullptr;
        }
        if (!synth) { tml_free(all); throw std::runtime_error("The instruments for MIDI cannot be read."); }
        tsf_set_output(synth, TSF_STEREO_INTERLEAVED, kRate, -6); tsf_set_max_voices(synth, 256);
        format.frames = std::min(kMost, (length + 3000LL) * kRate / 1000);
        rewind();
    }
    ~midi() override { std::lock_guard<std::mutex> hold(sf2_lock); tsf_close(synth); tml_free(all); }
    void rewind() {
        tsf_reset(synth); next = all; ms = 0;
        for (int i = 0; i < 16; ++i) tsf_channel_set_presetnumber(synth, i, 0, i == 9);
    }
    void send(const tml_message *m, bool notes) {
        switch (m->type) {
        case TML_PROGRAM_CHANGE: tsf_channel_set_presetnumber(synth, m->channel, m->program, m->channel == 9); break;
        case TML_NOTE_ON: if (notes) { if (m->velocity) tsf_channel_note_on(synth, m->channel, m->key, m->velocity / 127.0f); else tsf_channel_note_off(synth, m->channel, m->key); } break;
        case TML_NOTE_OFF: tsf_channel_note_off(synth, m->channel, m->key); break;
        case TML_PITCH_BEND: tsf_channel_set_pitchwheel(synth, m->channel, m->pitch_bend); break;
        case TML_CONTROL_CHANGE: tsf_channel_midi_control(synth, m->channel, m->control, m->control_value); break;
        default: break;
        }
    }
    int read(int16_t *to, int frames) override {
        const int n = std::min(frames, 64);
        for (ms += n * 1000.0 / kRate; next && next->time <= ms; next = next->next) send(next, true);
        tsf_render_short(synth, to, n, 0);
        return n;
    }
    void seek(long long to) override { rewind(); ms = to * 1000.0 / kRate; for (; next && next->time < ms; next = next->next) send(next, false); }
};

/* ---- */
/* VLC's own list of audio files (EXTENSIONS_AUDIO), then more that the same libraries read */
static const char *const kNames[] = {
    "3ga", "669", "a52", "aac", "ac3", "adt", "adts", "aif", "aifc", "aiff", "alac", "amb", "amr", "aob", "ape", "au", "awb", "caf", "dts", "dsf", "dff", "flac",
    "it", "kar", "m4a", "m4b", "m4p", "m5p", "mid", "mka", "mlp", "mod", "mpa", "mp1", "mp2", "mp3", "mpc", "mpga", "mus", "oga", "ogg", "oma", "opus", "qcp", "ra",
    "rmi", "s3m", "sid", "spx", "tak", "thd", "tta", "voc", "vqf", "w64", "wav", "wma", "wv", "xa", "xm",
    "aa", "aa3", "aax", "adx", "at3", "at9", "ast", "bfstm", "brstm", "dtshd", "eac3", "ec3", "gsm", "hca", "m4r", "midi", "mp+", "mpp", "qoa", "rf64", "shn", "snd", "sph", "wve", "xwma",
    "ay", "gbs", "gym", "hes", "kss", "nsf", "nsfe", "sap", "spc", "vgm", "vgz", "psid", "rsid",
    "amf", "ams", "dbm", "dmf", "dsm", "far", "mdl", "med", "mo3", "mptm", "mt2", "mtm", "okt", "psm", "ptm", "stm", "ult", "umx", nullptr };
static const char *const kModules[] = { "669", "it", "mod", "s3m", "xm", "amf", "ams", "dbm", "dmf", "dsm", "far", "mdl", "med", "mo3", "mptm", "mt2", "mtm", "okt", "psm", "ptm", "stm", "ult", "umx", nullptr };
static const char *const kGames[] = { "ay", "gbs", "gym", "hes", "kss", "nsf", "nsfe", "sap", "spc", "vgm", "vgz", nullptr };
static const char *const kSids[] = { "sid", "psid", "rsid", nullptr };

static sound *open_any(const char *path, const sound_format *know) {
    const bytes head = load(path, 4096);
    if (head.empty()) throw std::runtime_error("The file is empty.");
    if (begins(head, "PSID") || begins(head, "RSID") || ends(path, kSids)) return new commodore(path);
    if (begins(head, "MThd") || begins(head, "MUS\x1a") || (begins(head, "RIFF") && begins(head, "RMID", 8))) return new midi(load(path, kLargest));
    if (ends(path, kGames)) {
        bytes b = load(path, kLargest);
        if (b.size() > 18 && b[0] == 0x1f && b[1] == 0x8b) {   /* VGZ: gzip around it */
            size_t from = 10, size = 0; const uint8_t flags = b[3];
            if (flags & 4) from += 2u + b[10] + b[11] * 256u;
            for (int name = 0; name < 2; ++name) if (flags & (name ? 16 : 8)) { while (from < b.size() && b[from]) ++from; ++from; }
            if (flags & 2) from += 2;
            void *plain = from < b.size() ? tinfl_decompress_mem_to_heap(b.data() + from, b.size() - from, &size, 0) : nullptr;
            if (!plain) throw std::runtime_error("The file is damaged.");
            b.assign(static_cast<uint8_t *>(plain), static_cast<uint8_t *>(plain) + size); mz_free(plain);
        }
        return new game(b);
    }
    const bool likely = ends(path, kModules);
    if (likely) try { return new module(load(path, kLargest)); } catch (const std::runtime_error &) { }
    return new recorded(path, know);
}

extern "C" int sound_name(const char *path) { return ends(path, kNames); }
extern "C" void sound_instruments(const char *path) { sf2_path = path; }
extern "C" sound *sound_open(const char *path, const sound_format *know, char *why, size_t size) {
    static const int quiet = (av_log_set_level(AV_LOG_QUIET), 0); (void)quiet;
    try { return open_any(path, know); }
    catch (const std::exception &e) { snprintf(why, size, "%s", e.what()); }
    catch (...) { snprintf(why, size, "The file cannot be read."); }
    return nullptr;
}
extern "C" sound_format sound_format_of(const sound *s) { return s->format; }
extern "C" void sound_seek(sound *s, long long frame) { try { s->seek(frame); } catch (...) { } s->at = frame; }
extern "C" void sound_read(sound *s, int16_t *to, int frames) {
    while (frames > 0) {
        int n = 0;
        try { n = s->read(to, frames); } catch (...) { }
        if (n <= 0) { memset(to, 0, size_t(frames) * 4); n = frames; }
        s->at += n; to += n * 2; frames -= n;
    }
}
extern "C" void sound_close(sound *s) { delete s; }
