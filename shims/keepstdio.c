// keepstdio: LD_PRELOAD library that keeps fds 0, 1 and 2 open.
//
// Mono can close stdin and later receive fd 0 for a socket or file, then abort
// when the runtime treats it as a terminal. Turned on by PREVENT_FD=1 in the egg;
// the wrapper adds this library to LD_PRELOAD for the game process only.

#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <unistd.h>

typedef int (*close_fn)(int);
typedef int (*fclose_fn)(FILE *);
typedef int (*close_range_fn)(unsigned int, unsigned int, int);

static void *next_symbol(const char *name) {
    return dlsym(RTLD_NEXT, name);
}

static int is_stdio_fd(int fd) {
    return fd >= 0 && fd <= 2;
}

int close(int fd) {
    static close_fn real_close;
    if (!real_close) real_close = (close_fn)next_symbol("close");
    if (is_stdio_fd(fd)) return 0;
    return real_close(fd);
}

int fclose(FILE *stream) {
    static fclose_fn real_fclose;
    if (!real_fclose) real_fclose = (fclose_fn)next_symbol("fclose");
    if (stream && is_stdio_fd(fileno(stream))) {
        // Flush like fclose would, but leave the descriptor open.
        return fflush(stream);
    }
    return real_fclose(stream);
}

// close_range(first, last, flags): skip 0..2 and close the rest of the range.
int close_range(unsigned int first, unsigned int last, int flags) {
    static close_range_fn real_close_range;
    if (!real_close_range) real_close_range = (close_range_fn)next_symbol("close_range");
    if (!real_close_range) {
        errno = ENOSYS;
        return -1;
    }
    if (first > 2) return real_close_range(first, last, flags);
    if (last <= 2) return 0;
    return real_close_range(3, last, flags);
}
