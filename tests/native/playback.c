#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

enum event_kind { MAP = 1, UNMAP, ENTER, LEAVE, BEGIN, END, RESET, SAMPLE = 8 };
static unsigned char capture[32 + 48 * 64];
static size_t records;
static uint32_t sequence;
static uintptr_t base;
static uint64_t epoch;

static void put(unsigned char *buffer, uint64_t value, size_t width) {
    for (size_t index = 0; index < width; index++) {
        buffer[index] = (unsigned char)(value >> (index * 8));
    }
}

static uint64_t now_ns(void) {
    struct timespec stamp;
    if (clock_gettime(CLOCK_MONOTONIC, &stamp) != 0) abort();
    return (uint64_t)stamp.tv_sec * 1000000000u + (uint64_t)stamp.tv_nsec;
}

static void emit(enum event_kind kind, uint32_t thread, uint64_t a, uint64_t b, uint64_t c) {
    if (records >= 64) abort();
    unsigned char *row = capture + 32 + records++ * 48;
    row[0] = (unsigned char)kind;
    put(row + 4, ++sequence, 4);
    put(row + 8, now_ns() - epoch, 8);
    put(row + 16, 1, 4);
    put(row + 20, thread, 4);
    put(row + 24, a, 8);
    put(row + 32, b, 8);
    put(row + 40, c, 8);
}

static void wait_ms(long ms) {
    struct timespec remaining = { .tv_sec = 0, .tv_nsec = ms * 1000000L };
    while (nanosleep(&remaining, &remaining) != 0) {
        if (errno != EINTR) abort();
    }
}

__attribute__((noinline)) void prepare_scene(void) {
    const uintptr_t pc = (uintptr_t)prepare_scene;
    emit(ENTER, 1, pc, 0, 0);
    wait_ms(1);
    emit(LEAVE, 1, pc, 0, 0);
}

__attribute__((noinline)) void blend_scene(long pause, int lose_return) {
    const uintptr_t pc = (uintptr_t)blend_scene;
    emit(ENTER, 1, pc, 0, 0);
    wait_ms(pause);
    if (lose_return) {
        sequence++;
    } else {
        emit(LEAVE, 1, pc, 0, 0);
    }
}

/*
 * Sampled late-show phase: only point observations of the blend PC are emitted.
 * Gaps vary (milliseconds) and one gap is deliberately long, standing in for a
 * missed sampling period; the analyzer must bound the occupancy instead of
 * turning hits into exact durations.
 */
static void sampled_blend(uintptr_t pc) {
    static const unsigned gaps_ms[] = { 7, 11, 6, 18, 8, 10, 5, 13, 9, 8 };
    emit(SAMPLE, 1, pc, 0, 0);
    for (size_t index = 0; index < sizeof(gaps_ms) / sizeof(gaps_ms[0]); index++) {
        wait_ms((long)gaps_ms[index]);
        emit(SAMPLE, 1, pc, 0, 0);
    }
}

int main(int argc, char **argv) {
    if (argc != 3) return 2;
    int slow = strcmp(argv[1], "slow") == 0;
    int lost = strcmp(argv[1], "lost") == 0;
    int sampled = strcmp(argv[1], "sample") == 0 || strcmp(argv[1], "sampled") == 0 ||
                  strcmp(argv[1], "mixed") == 0;
    int reuse = strcmp(argv[1], "reuse") == 0 || strcmp(argv[1], "sample-reuse") == 0;
    if (!slow && !lost && !sampled && !reuse && strcmp(argv[1], "normal") != 0) return 2;
    Dl_info info;
    if (!dladdr((void *)prepare_scene, &info)) return 3;
    base = (uintptr_t)info.dli_fbase;
    const uintptr_t blend_pc = (uintptr_t)blend_scene;
    epoch = now_ns();
    emit(MAP, 0, 1, base, 65536);
    emit(BEGIN, 1, 1, 40000000, 0);
    prepare_scene();
    if (sampled) {
        sampled_blend(blend_pc);
    } else if (reuse) {
        /* Two same-PC samples bracket an observed unload and address reuse. */
        emit(SAMPLE, 1, blend_pc, 0, 0);
        wait_ms(15);
        emit(UNMAP, 0, 1, base, 0);
        wait_ms(5);
        emit(MAP, 0, 1, base, 65536);
        wait_ms(15);
        emit(SAMPLE, 1, blend_pc, 0, 0);
    } else {
        blend_scene(slow || lost ? 110 : 2, lost);
    }
    emit(END, 1, 1, 0, 0);
    if (lost) {
        emit(MAP, 0, 1, base, 65536);
        emit(RESET, 1, 0, 0, 0);
    }
    emit(BEGIN, 1, 2, 40000000, 0);
    prepare_scene();
    blend_scene(2, 0);
    emit(END, 1, 2, 0, 0);
    emit(UNMAP, 0, 1, base, 0);
    memcpy(capture, "VTR1", 4);
    put(capture + 4, 1, 2);
    put(capture + 6, 32, 2);
    put(capture + 8, strtoull(argv[2], NULL, 10), 8);
    put(capture + 16, records, 4);
    return fwrite(capture, 1, 32 + 48 * records, stdout) == 32 + 48 * records ? 0 : 4;
}
