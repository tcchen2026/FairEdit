#pragma once

#include <stdbool.h>
#include <stdint.h>

// All strings are copied during the call. Events can arrive on any thread.
// Tags 0, 1 and 2 denote workspace events, host key challenges and disconnects.
// All other tags identify a single reply to fe_request.
typedef bool (*FECallback)(uint64_t scene, uint64_t tag, const char *json);

bool fe_open(uint64_t scene, const char *address, uint16_t port, const char *user,
             const char *password, const uint8_t *device_seed, const char *fingerprint,
             bool install, FECallback callback);
bool fe_request(uint64_t scene, uint64_t tag, const char *json);
void fe_confirm(uint64_t scene, uint64_t challenge, bool accept);
void fe_background(uint64_t scene, bool background);
void fe_close(uint64_t scene);
