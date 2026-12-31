/* SPDX-License-Identifier: MIT - Copyright (c) 2026 8BiTw0LF */
/* disc-stream for the PS5: the player from ../index.html, running on the console itself.
 *
 * A payload for the ELF loader (port 9021). It answers the same requests as server.js for the local library, so index.html is
 * used as it is. It only listens on 127.0.0.1: nothing on the network can reach it.
 *
 *   GET  /                    index.html, and after it console.html, which opens the library
 *   GET  /api/library         the songs in the folders below
 *   GET  /library-track/<id>  one of them, with ranges (?wav: always as WAV). MP3 and plain WAV go out as they are; everything else becomes WAV on the
 *                             way (sound.cpp), so the browser needs no decoder of its own for it
 *   POST /quit                a newer copy asks this one to stop
 */
#include <arpa/inet.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <pthread.h>
#include <signal.h>
#include <stdarg.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/select.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <time.h>
#include <unistd.h>

#include "sound.h"

#define PORT 8084 /* also in param.json */
#define URL "http://127.0.0.1:8084/"
#define TITLE_ID "DSTR00001"
#define MAX_SONGS 20000
#define MAX_DEPTH 8

/* files that build.sh puts into the program */
#define EMBED(name, file)                                                                     \
    __asm__(".section .rodata\n.global " #name "\n.global " #name "_end\n" #name ":\n"        \
            ".incbin \"" file "\"\n" #name "_end:\n.byte 0\n.previous\n");                    \
    extern const char name[], name##_end[]
EMBED(page_html, "../index.html");
EMBED(console_html, "console.html");
EMBED(param_json, "param.json");
EMBED(icon_png, "icon0.png");

/* ---- the library ---- */
/* /data/music is where "Download track" and "Download album" put songs (PS5_DIR in server.js) */
#ifdef HOST_TEST
#define LOG "disc-stream.log"
static const char *folders[] = { "test-music", "test-usb" };
#else
#define LOG "/data/disc-stream.log"
static const char *folders[] = { "/data/music", "/mnt/usb0", "/mnt/usb1", "/mnt/usb2", "/mnt/usb3",
                                 "/mnt/usb4", "/mnt/usb5", "/mnt/usb6", "/mnt/usb7" };
#endif

typedef struct { char *path; long long size; } song;
static song *songs;
static size_t song_count;
static pthread_mutex_t library_lock = PTHREAD_MUTEX_INITIALIZER;

typedef struct { song *list; size_t count, room; } found;

static void walk(const char *dir, int depth, found *f) {
    DIR *d = depth <= MAX_DEPTH ? opendir(dir) : NULL;
    if (!d) return;
    for (struct dirent *e; (e = readdir(d)) && f->count < MAX_SONGS;) {
        char path[1024];
        struct stat st;
        if (e->d_name[0] == '.' || e->d_name[0] == '$') continue;
        if (snprintf(path, sizeof(path), "%s/%s", dir, e->d_name) >= (int)sizeof(path)) continue;
        if (lstat(path, &st)) continue;
        if (S_ISDIR(st.st_mode)) { walk(path, depth + 1, f); continue; }
        if (!S_ISREG(st.st_mode) || !sound_name(path)) continue;
        if (f->count == f->room) {
            size_t room = f->room ? f->room * 2 : 256;
            song *more = realloc(f->list, room * sizeof(*more));
            if (!more) break;
            f->list = more; f->room = room;
        }
        char *copy = strdup(path);
        if (!copy) break;
        f->list[f->count++] = (song){ copy, (long long)st.st_size };
    }
    closedir(d);
}

static int by_path(const void *a, const void *b) { return strcasecmp(((const song *)a)->path, ((const song *)b)->path); }

/* ---- answers ---- */
static int send_all(int c, const void *data, size_t size) {
    const char *p = data;
    while (size) {
        ssize_t n = send(c, p, size, 0);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) return -1;
        p += n; size -= (size_t)n;
    }
    return 0;
}

/* What the console's browser asked for and got, for finding errors: LOG, new at every start. It holds no names of songs. */
static pthread_mutex_t log_lock = PTHREAD_MUTEX_INITIALIZER;
static FILE *log_file;
static void note(const char *format, ...) __attribute__((format(printf, 1, 2)));
static void note(const char *format, ...) {
    va_list a;
    pthread_mutex_lock(&log_lock);
    if (log_file && ftell(log_file) < 1 << 20) {
        fprintf(log_file, "%lld ", (long long)time(NULL));
        va_start(a, format);
        vfprintf(log_file, format, a);
        va_end(a);
        fputc('\n', log_file);
        fflush(log_file);
    }
    pthread_mutex_unlock(&log_lock);
}

static int head(int c, const char *status, const char *type, long long length, const char *extra) {
    char h[512];
    int n = snprintf(h, sizeof(h), "HTTP/1.1 %s\r\nContent-Type: %s\r\nContent-Length: %lld\r\n%s"
                     "Connection: close\r\n\r\n", status, type, length, extra ? extra : "Cache-Control: no-store\r\n");
    note("  -> %s, %s, %lld bytes", status, type, length);
    return send_all(c, h, (size_t)n);
}

static void answer(int c, const char *status, const char *words, int body) {
    if (!head(c, status, "text/plain; charset=utf-8", (long long)strlen(words), NULL) && body) send_all(c, words, strlen(words));
}

/* text that grows (the console's libc has no open_memstream) */
typedef struct { char *at; size_t size, room; int failed; } text;

static void add(text *t, const char *s, size_t n) {
    if (t->failed) return;
    if (t->size + n > t->room) {
        size_t room = (t->size + n) * 2 + 4096;
        char *more = realloc(t->at, room);
        if (!more) { t->failed = 1; return; }
        t->at = more; t->room = room;
    }
    memcpy(t->at + t->size, s, n);
    t->size += n;
}

static void addf(text *t, const char *format, ...) __attribute__((format(printf, 2, 3)));
static void addf(text *t, const char *format, ...) {
    char s[128];
    va_list a;
    va_start(a, format);
    int n = vsnprintf(s, sizeof(s), format, a);
    va_end(a);
    if (n > 0) add(t, s, (size_t)n < sizeof(s) ? (size_t)n : sizeof(s) - 1);
}

static void add_json(text *t, const char *s, size_t n) {
    add(t, "\"", 1);
    for (size_t i = 0; i < n; ++i) {
        unsigned char ch = (unsigned char)s[i];
        if (ch == '"' || ch == '\\') addf(t, "\\%c", ch);
        else if (ch < 0x20) addf(t, "\\u%04x", ch);
        else add(t, s + i, 1);
    }
    add(t, "\"", 1);
}

static void send_library(int c, int body) {
    found f = { 0 };
    text json = { 0 };
    for (size_t i = 0; i < sizeof(folders) / sizeof(folders[0]); ++i) walk(folders[i], 0, &f);
    if (f.count) qsort(f.list, f.count, sizeof(*f.list), by_path);

    addf(&json, "{\"files\":[");
    for (size_t i = 0; i < f.count; ++i) {
        /* name: the file without its ending; source: the folder it lies in, which is the album */
        const char *path = f.list[i].path, *name = strrchr(path, '/') + 1, *folder = name - 1;
        while (folder > path && folder[-1] != '/') --folder;
        addf(&json, "%s{\"id\":%zu,\"name\":", i ? "," : "", i);
        add_json(&json, name, (size_t)(strrchr(name, '.') - name));
        addf(&json, ",\"source\":");
        add_json(&json, folder, (size_t)(name - 1 - folder));
        addf(&json, ",\"size\":%lld}", f.list[i].size);
    }
    addf(&json, "],\"scannedAt\":%lld}", (long long)time(NULL) * 1000);

    pthread_mutex_lock(&library_lock);
    song *old = songs;
    size_t old_count = song_count;
    songs = f.list; song_count = f.count;
    pthread_mutex_unlock(&library_lock);
    for (size_t i = 0; i < old_count; ++i) free(old[i].path);
    free(old);

    if (json.failed) answer(c, "500 Internal Server Error", "Out of memory.", body);
    else if (!head(c, "200 OK", "application/json; charset=utf-8", (long long)json.size, NULL) && body) send_all(c, json.at, json.size);
    free(json.at);
}

/* What the browser plays by itself: MP3, and WAV with 16 bits in one or two channels. NULL: it has to be decoded here */
static const char *plain_type(const char *path) {
    unsigned char h[36];
    const char *dot = strrchr(path, '.');
    if (dot && !strcasecmp(dot, ".mp3")) return "audio/mpeg";
    if (!dot || strcasecmp(dot, ".wav")) return NULL;
    int fd = open(path, O_RDONLY);
    ssize_t n = fd >= 0 ? read(fd, h, sizeof(h)) : -1;
    if (fd >= 0) close(fd);
    if (n != (ssize_t)sizeof(h) || memcmp(h, "RIFF", 4) || memcmp(h + 8, "WAVEfmt ", 8)) return NULL;
    unsigned rate = h[24] | h[25] << 8 | (unsigned)h[26] << 16 | (unsigned)h[27] << 24;
    return h[20] == 1 && !h[21] && (h[22] == 1 || h[22] == 2) && !h[23] && h[34] == 16 && !h[35] && rate <= 48000 ? "audio/wav" : NULL;
}

/* The length of a file that does not tell it takes a while to find: it is kept for the browser's next question. */
static struct known { char path[1024]; long long size; long when; sound_format format; } known[32];
static int known_next;
static pthread_mutex_t known_lock = PTHREAD_MUTEX_INITIALIZER;

static int recall(const char *path, const struct stat *st, sound_format *format) {
    int yes = 0;
    pthread_mutex_lock(&known_lock);
    for (int i = 0; i < 32 && !yes; ++i)
        if (!strcmp(known[i].path, path) && known[i].size == (long long)st->st_size && known[i].when == (long)st->st_mtime) { *format = known[i].format; yes = 1; }
    pthread_mutex_unlock(&known_lock);
    return yes;
}
static void remember(const char *path, const struct stat *st, sound_format format) {
    pthread_mutex_lock(&known_lock);
    struct known *k = &known[known_next++ % 32];
    snprintf(k->path, sizeof(k->path), "%s", path);
    k->size = (long long)st->st_size; k->when = (long)st->st_mtime; k->format = format;
    pthread_mutex_unlock(&known_lock);
}

static void number(unsigned char *to, unsigned long v, int n) { while (n--) { *to++ = (unsigned char)v; v >>= 8; } }
static void wav_head(unsigned char h[44], sound_format f) {
    unsigned long data = (unsigned long)(f.frames * 4);
    memcpy(h, "RIFF....WAVEfmt ", 16); memcpy(h + 36, "data", 4);
    number(h + 4, data + 36, 4); number(h + 16, 16, 4); number(h + 20, 1, 2); number(h + 22, 2, 2);
    number(h + 24, (unsigned long)f.rate, 4); number(h + 28, (unsigned long)f.rate * 4, 4); number(h + 32, 4, 2); number(h + 34, 16, 2);
    number(h + 40, data, 4);
}

static void send_song(int c, const char *id, const char *range, int body, int decode) {
    char path[1024] = "", extra[160], why[200] = "", *end;
    unsigned long i = strtoul(id, &end, 10);
    pthread_mutex_lock(&library_lock);
    if (end != id && !*end && i < song_count) snprintf(path, sizeof(path), "%s", songs[i].path);
    pthread_mutex_unlock(&library_lock);

    struct stat st;
    if (!path[0] || stat(path, &st)) { answer(c, "404 Not Found", "Track not found. Rescan the library.", body); return; }

    const char *type = decode ? NULL : plain_type(path);
    sound *decoded = NULL;
    int fd = -1;
    long long size = (long long)st.st_size;
    unsigned char h[44];
    if (type) {
        if ((fd = open(path, O_RDONLY)) < 0) { answer(c, "404 Not Found", "Track not found. Rescan the library.", body); return; }
    } else {
        sound_format format;
        int before = recall(path, &st, &format);
        if (!(decoded = sound_open(path, before ? &format : NULL, why, sizeof(why)))) {
            printf("[disc-stream] %s: %s\n", path, why);
            fflush(stdout);
            answer(c, "415 Unsupported Media Type", why, body);
            return;
        }
        format = sound_format_of(decoded);
        if (!before) remember(path, &st, format);
        wav_head(h, format);
        type = "audio/wav"; size = 44 + format.frames * 4;
    }

    long long from = 0, to = size - 1;
    int part = 0;
    if (range && !strncasecmp(range, "bytes=", 6)) {
        const char *p = range + 6, *dash = strchr(p, '-');
        if (dash && dash > p) { from = strtoll(p, NULL, 10); if (dash[1] >= '0' && dash[1] <= '9') to = strtoll(dash + 1, NULL, 10); part = 1; }
        else if (dash && dash[1] >= '0' && dash[1] <= '9') { from = size - strtoll(dash + 1, NULL, 10); if (from < 0) from = 0; part = 1; }
        if (to > size - 1) to = size - 1;
    }
    if (part && (from < 0 || from > to)) {
        snprintf(extra, sizeof(extra), "Content-Range: bytes */%lld\r\n", size);
        head(c, "416 Range Not Satisfiable", "text/plain", 0, extra);
    } else {
        if (part) snprintf(extra, sizeof(extra), "Accept-Ranges: bytes\r\nContent-Range: bytes %lld-%lld/%lld\r\n", from, to, size);
        else snprintf(extra, sizeof(extra), "Accept-Ranges: bytes\r\n");
        long long left = to - from + 1;
        if (!head(c, part ? "206 Partial Content" : "200 OK", type, left, extra) && body) {
            _Alignas(int16_t) char block[32768];
            if (decoded && from < 44) {
                long long n = 44 - from < left ? 44 - from : left;
                if (send_all(c, h + from, (size_t)n)) left = 0; else { left -= n; from += n; }
            }
            if (fd >= 0) lseek(fd, (off_t)from, SEEK_SET);
            size_t skip = decoded ? (size_t)((from - 44) % 4) : 0;    /* a range may begin inside a sample */
            if (decoded && left > 0 && from >= 48) sound_seek(decoded, (from - 44) / 4);
            while (left > 0) {
                ssize_t n = (ssize_t)sizeof(block);
                if (decoded) sound_read(decoded, (int16_t *)(void *)block, (int)(sizeof(block) / 4));
                else if ((n = read(fd, block, sizeof(block))) <= 0) break;
                n -= (ssize_t)skip;
                if (n > left) n = (ssize_t)left;
                if (send_all(c, block + skip, (size_t)n)) break;
                left -= n; skip = 0;
            }
        }
    }
    if (decoded) sound_close(decoded);
    if (fd >= 0) close(fd);
}

static atomic_int quit;

static void *serve(void *arg) {
    int c = (int)(intptr_t)arg;
    char request[8192], *range = NULL, *host = NULL, *agent = NULL;
    size_t got = 0;
    request[0] = 0;
    while (got < sizeof(request) - 1 && !strstr(request, "\r\n\r\n")) {
        ssize_t n = recv(c, request + got, sizeof(request) - 1 - got, 0);
        if (n <= 0) { close(c); return NULL; }
        got += (size_t)n; request[got] = 0;
    }
    char *save = NULL, *line = strtok_r(request, "\r\n", &save);
    char method[8] = "", url[1024] = "";
    if (line) sscanf(line, "%7s %1023s", method, url);
    while ((line = strtok_r(NULL, "\r\n", &save))) {
        if (!strncasecmp(line, "Range:", 6)) range = line + 6 + strspn(line + 6, " ");
        if (!strncasecmp(line, "Host:", 5)) host = line + 5 + strspn(line + 5, " ");
        if (!strncasecmp(line, "User-Agent:", 11)) agent = line + 11 + strspn(line + 11, " ");
    }
    note("%s %s, host %s, range %s, %s", method, url, host ? host : "-", range ? range : "-", agent ? agent : "-");
    int decode = strstr(url, "?wav") != NULL;    /* the page's own player (index.html) wants everything as WAV */
    url[strcspn(url, "?")] = 0;
    int body = strcmp(method, "HEAD") != 0;

    /* only our own address, so that no other web page can read the library through a name that points here */
    /* (a player inside the system may leave out the port, or the whole line) */
    size_t named = host ? strcspn(host, ":") : 0;
    if (host && !(named == 9 && (!strncmp(host, "127.0.0.1", 9) || !strncasecmp(host, "localhost", 9)))) answer(c, "403 Forbidden", "Use " URL, body);
    else if (!strcmp(method, "POST") && !strcmp(url, "/quit")) { answer(c, "200 OK", "bye", 1); quit = 1; }
    else if (strcmp(method, "GET") && body) answer(c, "405 Method Not Allowed", "Not on the console.", 1);
    else if (!strcmp(url, "/")) {
        size_t a = (size_t)(page_html_end - page_html), b = (size_t)(console_html_end - console_html);
        if (!head(c, "200 OK", "text/html; charset=utf-8", (long long)(a + b), NULL) && body && !send_all(c, page_html, a))
            send_all(c, console_html, b);
    }
    else if (!strcmp(url, "/api/library")) send_library(c, body);
    else if (!strncmp(url, "/library-track/", 15)) send_song(c, url + 15, range, body, decode);
    else if (!strcmp(url, "/player")) answer(c, "200 OK", "", body);    /* what the page says about its player is in the log now */
    else if (!strcmp(url, "/progress")) answer(c, "200 OK", "", body);
    else if (!strcmp(url, "/api/disc")) answer(c, "503 Service Unavailable", "CDs are played from the PC.", body);
    else answer(c, "404 Not Found", "Not found.", body);
    shutdown(c, SHUT_WR);
    close(c);
    return NULL;
}

/* ---- the console ---- */
#ifdef HOST_TEST
static void toast(const char *words) { printf("[toast] %s\n", words); fflush(stdout); }
static int add_tile(void) { return 1; }
static int sceUserServiceInitialize(void *p) { (void)p; return 0; }
static void open_browser(void) { }
#else
#include <ps5/kernel.h>
typedef struct { char unused[45]; char message[3075]; } notification;
int sceKernelSendNotificationRequest(int, notification *, size_t, int);
int sceUserServiceInitialize(void *);
int sceSystemServiceLaunchWebBrowser(const char *, void *);
int sceAppInstUtilInitialize(void);
int sceAppInstUtilAppInstallAll(void *);

static void toast(const char *words) {
    static notification n;
    memset(&n, 0, sizeof(n));
    snprintf(n.message, sizeof(n.message), "%s", words);
    sceKernelSendNotificationRequest(0, &n, sizeof(n), 0);
    printf("[disc-stream] %s\n", words);
    fflush(stdout);
}

static int put(const char *path, const char *data, const char *end) {
    FILE *f = fopen(path, "wb");
    if (!f) return -1;
    size_t size = (size_t)(end - data);
    int ok = fwrite(data, 1, size, f) == size;
    return fclose(f) == 0 && ok ? 0 : -1;
}

/* Not every firmware has sceAppInstUtilAppInstallTitleDir. Linked in, its absence would keep the whole program from starting,
 * so it is looked up; without it the system goes through all of /user/app instead. */
static int install_tile(void) {
    int (*install)(const char *, const char *, void *) = NULL;
    uint32_t library = 0;
    int e = sceAppInstUtilInitialize();
    if (e) return e;
    if (!kernel_dynlib_handle(-1, "libSceAppInstUtil.sprx", &library)) install = (int (*)(const char *, const char *, void *))kernel_dynlib_resolve(-1, library, "Wudg3Xe3heE");
    return install ? install(TITLE_ID, "/user/app/", NULL) : sceAppInstUtilAppInstallAll(NULL);
}

static int tile_is_ours(void) {
    char at[1024];
    size_t size = (size_t)(param_json_end - param_json);
    FILE *f = fopen("/user/appmeta/" TITLE_ID "/param.json", "rb");
    if (!f) return 0;
    size_t n = fread(at, 1, sizeof(at), f);
    fclose(f);
    return n == size && !memcmp(at, param_json, size);
}

/* A tile on the home screen that is nothing but a link (deeplinkUri) to this server. 1: it is there */
static int add_tile(void) {
    if (tile_is_ours()) return 1;    /* another release of disc-stream has a tile of the same name that opens a PC */
    mkdir("/user/app/" TITLE_ID, 0755);
    mkdir("/user/app/" TITLE_ID "/sce_sys", 0755);
    if (put("/user/app/" TITLE_ID "/sce_sys/param.json", param_json, param_json_end) ||
        put("/user/app/" TITLE_ID "/sce_sys/icon0.png", icon_png, icon_png_end)) { toast("disc-stream: could not write the home screen tile"); return 0; }
    uint64_t before = kernel_get_ucred_authid(-1);
    kernel_set_ucred_authid(-1, 0x4801000000000013L); /* the installer only listens to system programs */
    int e = install_tile();
    if (before) kernel_set_ucred_authid(-1, before);
    if (e) { char why[96]; snprintf(why, sizeof(why), "disc-stream: no home screen tile (0x%08x)", (unsigned)e); toast(why); return 0; }
    if (!tile_is_ours()) { /* the system kept the old one */
        put("/user/appmeta/" TITLE_ID "/param.json", param_json, param_json_end);
        note("the tile of another release was replaced");
        toast("disc-stream: if the tile opens a wrong page, delete it and send disc-stream.elf again");
    }
    return 1;
}

static void open_browser(void) {
    int e = sceSystemServiceLaunchWebBrowser(URL, NULL);
    if (e) printf("[disc-stream] browser: 0x%08x\n", (unsigned)e);
}
#endif

static int listen_here(void) {
    struct sockaddr_in a;
    int s = socket(AF_INET, SOCK_STREAM, 0), yes = 1;
    memset(&a, 0, sizeof(a));
    a.sin_family = AF_INET; a.sin_port = htons(PORT); a.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    if (s < 0) return -1;
    setsockopt(s, SOL_SOCKET, SO_REUSEADDR, &yes, sizeof(yes));
    if (!bind(s, (struct sockaddr *)&a, sizeof(a)) && !listen(s, 16)) return s;
    close(s);

    /* an older copy is there: ask it to stop */
    s = socket(AF_INET, SOCK_STREAM, 0);
    if (s >= 0 && !connect(s, (struct sockaddr *)&a, sizeof(a))) {
        static const char bye[] = "POST /quit HTTP/1.1\r\nHost: 127.0.0.1:8084\r\n\r\n";
        char rest[256];
        struct timeval tv = { 2, 0 };
        setsockopt(s, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
        if (!send_all(s, bye, sizeof(bye) - 1)) while (recv(s, rest, sizeof(rest), 0) > 0) { }
    }
    if (s >= 0) close(s);
    return -1;
}

int main(void) {
    signal(SIGPIPE, SIG_IGN);
    signal(SIGHUP, SIG_IGN);
    int s = -1;
    for (int i = 0; i < 6 && s < 0; ++i) if ((s = listen_here()) < 0) sleep(1);
    if (s < 0) { toast("disc-stream: port 8084 is in use"); return 1; }

    log_file = fopen(LOG, "w");
    note("disc-stream 1.2.0");
    sound_instruments(folders, (int)(sizeof(folders) / sizeof(folders[0])));
    sceUserServiceInitialize(NULL); /* the installer and the browser both need it */
    toast(add_tile() ? "disc-stream is running. Open it from the home screen." : "disc-stream is running. Open " URL " in the browser.");
    open_browser();

    pthread_attr_t attr;
    pthread_attr_init(&attr);
    pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED);
    pthread_attr_setstacksize(&attr, 4 * 1024 * 1024);
    while (!quit) {
        fd_set set;
        struct timeval tv = { 0, 500000 };
        FD_ZERO(&set); FD_SET(s, &set);
        if (select(s + 1, &set, NULL, NULL, &tv) <= 0) continue;
        int c = accept(s, NULL, NULL);
        if (c < 0) continue;
        struct timeval slow = { 10, 0 }; /* only for reading the request: a paused song may leave the connection waiting */
        setsockopt(c, SOL_SOCKET, SO_RCVTIMEO, &slow, sizeof(slow));
        pthread_t t;
        if (pthread_create(&t, &attr, serve, (void *)(intptr_t)c)) close(c);
    }
    close(s);
    return 0;
}
