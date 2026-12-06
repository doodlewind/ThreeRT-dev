#include "devshell.h"

#include <3ds.h>
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <malloc.h>
#include <netinet/in.h>
#include <poll.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <unistd.h>

#define SOC_ALIGN      0x1000
#define SOC_BUFFERSIZE 0x40000 /* 256 KiB shared socket buffer (Old 3DS friendly) */
#define MAX_BUNDLE_LEN (24u * 1024u * 1024u)
#define MAX_UPLOAD_LEN (32u * 1024u * 1024u)
#define IO_TIMEOUT_MS  5000

static void ensure_threert_dir(void) {
  mkdir("sdmc:/threert", 0777);
}

static int wait_fd(int fd, short events, int timeout_ms) {
  struct pollfd pfd;
  pfd.fd = fd;
  pfd.events = events;
  pfd.revents = 0;
  int rc = poll(&pfd, 1, timeout_ms);
  if (rc <= 0) return -1;
  if (pfd.revents & (POLLERR | POLLHUP | POLLNVAL)) return -1;
  return 0;
}

static int send_all(int fd, const void *buf, size_t len) {
  const uint8_t *p = (const uint8_t *)buf;
  size_t sent = 0;
  while (sent < len) {
    if (wait_fd(fd, POLLOUT, IO_TIMEOUT_MS) != 0) return -1;
    ssize_t n = send(fd, p + sent, len - sent, 0);
    if (n < 0) {
      if (errno == EINTR || errno == EAGAIN || errno == EWOULDBLOCK) continue;
      return -1;
    }
    if (n == 0) return -1;
    sent += (size_t)n;
  }
  return 0;
}

static int recv_line(int fd, char *out, size_t cap) {
  size_t pos = 0;
  while (pos + 1 < cap) {
    if (wait_fd(fd, POLLIN, IO_TIMEOUT_MS) != 0) return -1;
    char c = 0;
    ssize_t n = recv(fd, &c, 1, 0);
    if (n < 0) {
      if (errno == EINTR || errno == EAGAIN || errno == EWOULDBLOCK) continue;
      return -1;
    }
    if (n == 0) return -1;
    if (c == '\n') break;
    if (c != '\r') out[pos++] = c;
  }
  out[pos] = '\0';
  return (int)pos;
}

static int recv_to_file(int fd, const char *tmp_path, size_t len) {
  FILE *fp = fopen(tmp_path, "wb");
  if (!fp) return -1;
  uint8_t chunk[16384];
  size_t left = len;
  while (left > 0) {
    size_t want = left > sizeof chunk ? sizeof chunk : left;
    if (wait_fd(fd, POLLIN, IO_TIMEOUT_MS) != 0) {
      fclose(fp);
      remove(tmp_path);
      return -1;
    }
    ssize_t n = recv(fd, chunk, want, 0);
    if (n < 0) {
      if (errno == EINTR || errno == EAGAIN || errno == EWOULDBLOCK) continue;
      fclose(fp);
      remove(tmp_path);
      return -1;
    }
    if (n == 0) {
      fclose(fp);
      remove(tmp_path);
      return -1;
    }
    if (fwrite(chunk, 1, (size_t)n, fp) != (size_t)n) {
      fclose(fp);
      remove(tmp_path);
      return -1;
    }
    left -= (size_t)n;
  }
  if (fclose(fp) != 0) {
    remove(tmp_path);
    return -1;
  }
  return 0;
}

static void json_escape(const char *src, char *dst, size_t cap) {
  size_t out = 0;
  if (!src) {
    if (cap) dst[0] = '\0';
    return;
  }
  for (size_t i = 0; src[i] && out + 2 < cap; i++) {
    unsigned char c = (unsigned char)src[i];
    if (c == '"' || c == '\\') {
      dst[out++] = '\\';
      dst[out++] = (char)c;
    } else if (c == '\n') {
      dst[out++] = '\\';
      dst[out++] = 'n';
    } else if (c == '\r') {
      dst[out++] = '\\';
      dst[out++] = 'r';
    } else if (c >= 0x20) {
      dst[out++] = (char)c;
    }
  }
  if (cap) dst[out] = '\0';
}

int threert_3ds_devshell_init(threert_3ds_devshell *shell, uint16_t port) {
  memset(shell, 0, sizeof *shell);
  shell->listen_fd = -1;
  shell->inject_analog = 0x8080;
  snprintf(shell->ip_str, sizeof shell->ip_str, "0.0.0.0");

  ensure_threert_dir();

  shell->soc_buf = (uint32_t *)memalign(SOC_ALIGN, SOC_BUFFERSIZE);
  if (!shell->soc_buf) return -1;
  if (R_FAILED(socInit(shell->soc_buf, SOC_BUFFERSIZE))) {
    free(shell->soc_buf);
    shell->soc_buf = NULL;
    return -1;
  }
  shell->soc_ready = true;

  struct in_addr ip_addr;
  ip_addr.s_addr = (in_addr_t)gethostid();
  const char *ip = inet_ntoa(ip_addr);
  if (ip && ip[0]) {
    snprintf(shell->ip_str, sizeof shell->ip_str, "%s", ip);
  }

  int fd = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
  if (fd < 0) return -1;

  int one = 1;
  setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &one, sizeof one);
  int flags = fcntl(fd, F_GETFL, 0);
  if (flags >= 0) fcntl(fd, F_SETFL, flags | O_NONBLOCK);

  struct sockaddr_in addr;
  memset(&addr, 0, sizeof addr);
  addr.sin_family = AF_INET;
  addr.sin_port = htons(port ? port : THREERT_3DS_DEVSHELL_PORT);
  addr.sin_addr.s_addr = htonl(INADDR_ANY);

  if (bind(fd, (const struct sockaddr *)&addr, sizeof addr) < 0 ||
      listen(fd, 4) < 0) {
    close(fd);
    return -1;
  }

  shell->listen_fd = fd;
  shell->active = true;
  return 0;
}

static void handle_client(threert_3ds_devshell *shell,
                          int client_fd,
                          const threert_3ds_devshell_state *state,
                          const threert_3ds_devshell_callbacks *callbacks) {
  int flags = fcntl(client_fd, F_GETFL, 0);
  if (flags >= 0) fcntl(client_fd, F_SETFL, flags & ~O_NONBLOCK);

  char line[1024];
  if (recv_line(client_fd, line, sizeof line) < 0) return;

  char resp[1024];
  if (strcmp(line, "PING") == 0 || strcmp(line, "STATUS") == 0) {
    char err_esc[256];
    json_escape(state->last_error, err_esc, sizeof err_esc);
    int n = snprintf(
      resp, sizeof resp,
      "{\"ok\":true,\"device\":\"3ds\",\"model\":\"%s\",\"profile\":\"%s\",\"ip\":\"%s\","
      "\"frame\":%lu,\"reloads\":%lu,\"fps\":%.1f,\"vertices\":%lu,\"commands\":%lu,"
      "\"linearFree\":%lu,\"vramFree\":%lu,\"bundleBytes\":%lu,\"running\":%s,\"error\":\"%s\"}\n",
      state->is_new_3ds ? "new3ds" : "old3ds",
      state->profile_id ? state->profile_id : "",
      state->ip_str ? state->ip_str : shell->ip_str,
      (unsigned long)state->frame,
      (unsigned long)state->reloads,
      (double)state->fps_x10 / 10.0,
      (unsigned long)state->vertices,
      (unsigned long)state->commands,
      (unsigned long)state->linear_free,
      (unsigned long)state->vram_free,
      (unsigned long)state->bundle_bytes,
      state->app_running ? "true" : "false",
      err_esc);
    if (n > 0) send_all(client_fd, resp, (size_t)n);
    return;
  }

  if (strcmp(line, "SHOT") == 0 || strcmp(line, "SHOT top") == 0 || strcmp(line, "SHOT bottom") == 0) {
    bool bottom = (strcmp(line, "SHOT bottom") == 0);
    if (!callbacks || !callbacks->on_shot) {
      const char *err = "{\"ok\":false,\"error\":\"shot callback missing\"}\n";
      send_all(client_fd, err, strlen(err));
      return;
    }
    uint8_t *lin = NULL;
    uint32_t w = 0, h = 0;
    size_t bytes = 0;
    if (callbacks->on_shot(callbacks->ctx, bottom, &lin, &w, &h, &bytes) != 0 || !lin) {
      const char *err = "{\"ok\":false,\"error\":\"shot capture failed\"}\n";
      send_all(client_fd, err, strlen(err));
      return;
    }
    /* Header: "3DSB" (rotated 90 CCW BGR8), w, h, stride, byte_len (big-endian u32). */
    uint32_t hdr[5];
    memcpy(&hdr[0], "3DSB", 4);
    hdr[1] = htonl(w);
    hdr[2] = htonl(h);
    hdr[3] = htonl(h * 3u);
    hdr[4] = htonl((uint32_t)bytes);
    if (send_all(client_fd, hdr, sizeof hdr) == 0) {
      send_all(client_fd, lin, bytes);
    }
    linearFree(lin);
    return;
  }

  if (strcmp(line, "LOG") == 0) {
    FILE *fp = fopen(THREERT_3DS_LOG_PATH, "rb");
    if (!fp) {
      const char *hdr = "OK 0\n";
      send_all(client_fd, hdr, strlen(hdr));
      return;
    }
    fseek(fp, 0, SEEK_END);
    long sz = ftell(fp);
    if (sz < 0) sz = 0;
    fseek(fp, 0, SEEK_SET);
    int n = snprintf(resp, sizeof resp, "OK %ld\n", sz);
    if (n > 0 && send_all(client_fd, resp, (size_t)n) == 0 && sz > 0) {
      uint8_t chunk[4096];
      long left = sz;
      while (left > 0) {
        size_t want = left > (long)sizeof chunk ? sizeof chunk : (size_t)left;
        size_t got = fread(chunk, 1, want, fp);
        if (!got) break;
        if (send_all(client_fd, chunk, got) != 0) break;
        left -= (long)got;
      }
    }
    fclose(fp);
    return;
  }

  if (strncmp(line, "CONTROL ", 8) == 0) {
    if (callbacks && callbacks->on_control) {
      callbacks->on_control(callbacks->ctx, line + 8);
    }
    const char *ok = "{\"ok\":true}\n";
    send_all(client_fd, ok, strlen(ok));
    return;
  }

  if (strncmp(line, "INPUT ", 6) == 0) {
    unsigned int btn = 0, lx = 128, ly = 128, frames = 1;
    int parsed = sscanf(line + 6, "%x %u %u %u", &btn, &lx, &ly, &frames);
    if (parsed < 1) {
      const char *err = "{\"ok\":false,\"error\":\"usage: INPUT <hex_buttons> [lx ly frames]\"}\n";
      send_all(client_fd, err, strlen(err));
      return;
    }
    if (frames < 1) frames = 1;
    if (frames > 600) frames = 600;
    shell->inject_buttons = (uint32_t)btn;
    shell->inject_analog = (uint16_t)(((lx & 0xFFu) << 8) | (ly & 0xFFu));
    shell->inject_remaining = frames;
    int n = snprintf(resp, sizeof resp, "{\"ok\":true,\"queued\":%u,\"buttons\":%u}\n", frames, btn);
    if (n > 0) send_all(client_fd, resp, (size_t)n);
    return;
  }

  if (strncmp(line, "RELOAD ", 7) == 0) {
    unsigned long len = 0;
    if (sscanf(line + 7, "%lu", &len) != 1 || len == 0 || len > MAX_BUNDLE_LEN) {
      const char *err = "{\"ok\":false,\"error\":\"invalid bundle size\"}\n";
      send_all(client_fd, err, strlen(err));
      return;
    }
    ensure_threert_dir();
    const char *tmp = "sdmc:/threert/app.pkb.tmp";
    if (recv_to_file(client_fd, tmp, (size_t)len) != 0) {
      const char *err = "{\"ok\":false,\"error\":\"truncated bundle transfer\"}\n";
      send_all(client_fd, err, strlen(err));
      return;
    }
    /* Rename after closing old bundle inside on_reload callback (so FAT handle is released). */
    char err_msg[256] = {0};
    int rc = -1;
    if (callbacks && callbacks->on_reload) {
      rc = callbacks->on_reload(callbacks->ctx, tmp, (size_t)len, err_msg, sizeof err_msg);
    } else {
      remove(tmp);
      snprintf(err_msg, sizeof err_msg, "reload callback missing");
    }
    if (rc == 0) {
      int n = snprintf(resp, sizeof resp, "{\"ok\":true,\"bundleBytes\":%lu}\n", len);
      if (n > 0) send_all(client_fd, resp, (size_t)n);
    } else {
      char err_esc[256];
      json_escape(err_msg[0] ? err_msg : "reload failed", err_esc, sizeof err_esc);
      int n = snprintf(resp, sizeof resp, "{\"ok\":false,\"error\":\"%s\"}\n", err_esc);
      if (n > 0) send_all(client_fd, resp, (size_t)n);
    }
    return;
  }

  if (strncmp(line, "UPLOAD ", 7) == 0) {
    unsigned long len = 0;
    char rel[256] = {0};
    if (sscanf(line + 7, "%lu %255s", &len, rel) != 2 || len == 0 || len > MAX_UPLOAD_LEN ||
        strstr(rel, "..") != NULL) {
      const char *err = "{\"ok\":false,\"error\":\"usage: UPLOAD <bytes> <sdmc_rel_path>\"}\n";
      send_all(client_fd, err, strlen(err));
      return;
    }
    char dst[320], tmp[336];
    snprintf(dst, sizeof dst, "sdmc:/%s", rel[0] == '/' ? rel + 1 : rel);
    snprintf(tmp, sizeof tmp, "%s.tmp", dst);
    if (recv_to_file(client_fd, tmp, (size_t)len) != 0) {
      const char *err = "{\"ok\":false,\"error\":\"truncated upload\"}\n";
      send_all(client_fd, err, strlen(err));
      return;
    }
    remove(dst);
    if (rename(tmp, dst) != 0) {
      remove(tmp);
      const char *err = "{\"ok\":false,\"error\":\"rename failed\"}\n";
      send_all(client_fd, err, strlen(err));
      return;
    }
    int n = snprintf(resp, sizeof resp, "{\"ok\":true,\"path\":\"%s\",\"bytes\":%lu}\n", dst, len);
    if (n > 0) send_all(client_fd, resp, (size_t)n);
    return;
  }

  if (strcmp(line, "EXIT") == 0) {
    const char *ok = "{\"ok\":true}\n";
    send_all(client_fd, ok, strlen(ok));
    if (callbacks && callbacks->on_exit) callbacks->on_exit(callbacks->ctx);
    return;
  }

  const char *err = "{\"ok\":false,\"error\":\"unknown command\"}\n";
  send_all(client_fd, err, strlen(err));
}

void threert_3ds_devshell_poll(threert_3ds_devshell *shell,
                               const threert_3ds_devshell_state *state,
                               const threert_3ds_devshell_callbacks *callbacks) {
  if (!shell || !shell->active || shell->listen_fd < 0) return;

  for (int i = 0; i < 4; i++) {
    struct sockaddr_in peer;
    socklen_t peer_len = sizeof peer;
    int client_fd = accept(shell->listen_fd, (struct sockaddr *)&peer, &peer_len);
    if (client_fd < 0) break;
    handle_client(shell, client_fd, state, callbacks);
    close(client_fd);
  }
}

bool threert_3ds_devshell_take_input(threert_3ds_devshell *shell,
                                     uint32_t *buttons_out,
                                     uint16_t *analog_out) {
  if (!shell || shell->inject_remaining == 0) return false;
  if (buttons_out) *buttons_out = shell->inject_buttons;
  if (analog_out) *analog_out = shell->inject_analog;
  shell->inject_remaining--;
  return true;
}

void threert_3ds_devshell_shutdown(threert_3ds_devshell *shell) {
  if (!shell) return;
  if (shell->listen_fd >= 0) {
    close(shell->listen_fd);
    shell->listen_fd = -1;
  }
  shell->active = false;
  if (shell->soc_ready) {
    socExit();
    shell->soc_ready = false;
  }
  if (shell->soc_buf) {
    free(shell->soc_buf);
    shell->soc_buf = NULL;
  }
}
