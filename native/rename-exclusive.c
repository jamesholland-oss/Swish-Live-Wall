// Atomic, no-clobber rename. macOS only. Never falls back to copying.
#include <stdio.h>
#include <sys/stat.h>
#include <errno.h>
#include <string.h>
#ifdef __APPLE__
#include <unistd.h>
#endif
int main(int argc, char **argv) {
    if (argc != 3) { fputs("Expected source and destination\n", stderr); return 2; }
#ifdef __APPLE__
    struct stat info;
    if (lstat(argv[1], &info) != 0 || !S_ISREG(info.st_mode)) {
        fputs("Source is not a regular file\n", stderr); return 3;
    }
    if (renamex_np(argv[1], argv[2], RENAME_EXCL) != 0) {
        fprintf(stderr, "Exclusive rename failed: %s\n", strerror(errno)); return 4;
    }
    return 0;
#else
    fputs("Exclusive rename is unavailable on this platform\n", stderr); return 5;
#endif
}
