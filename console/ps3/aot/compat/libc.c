// The few POSIX calls the tsn runtime links to and this console's newlib lacks.
#include <errno.h>
#include <sys/types.h>
#include <time.h>
#include <unistd.h>

ssize_t readlink(const char *path, char *to, size_t n) { (void)path; (void)to; (void)n; errno = ENOSYS; return -1; }
int nanosleep(const struct timespec *t, struct timespec *left) {
  (void)left;
  return usleep((useconds_t)(t->tv_sec * 1000000 + t->tv_nsec / 1000));
}
ssize_t pread(int fd, void *to, size_t n, off_t at) {
  off_t was = lseek(fd, 0, SEEK_CUR);
  if (was < 0 || lseek(fd, at, SEEK_SET) < 0) return -1;
  ssize_t got = read(fd, to, n);
  lseek(fd, was, SEEK_SET);
  return got;
}
ssize_t pwrite(int fd, const void *from, size_t n, off_t at) {
  off_t was = lseek(fd, 0, SEEK_CUR);
  if (was < 0 || lseek(fd, at, SEEK_SET) < 0) return -1;
  ssize_t put = write(fd, from, n);
  lseek(fd, was, SEEK_SET);
  return put;
}
