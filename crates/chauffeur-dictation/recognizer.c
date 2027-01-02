// Each request is a batch, as in sherpa-onnx-offline. Counts and byte lengths
// are little-endian u32 on all supported targets. EOF ends the dictation.
#include "vendor/c-api.h"
#include <dlfcn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define LOAD(name) __typeof__(&SherpaOnnx##name) name = dlsym(lib, "SherpaOnnx" #name); if (!name) return 1
#define RATE 16000
#define LIMIT (20 * RATE)

int recognize(const char *const *args, int check) {
    void *lib = dlopen(args[0], RTLD_NOW | RTLD_LOCAL);
    if (!lib) return 1;
    LOAD(CreateOfflineRecognizer);
    LOAD(CreateOfflineStream);
    LOAD(OfflineStreamSetOption);
    LOAD(AcceptWaveformOffline);
    LOAD(DecodeMultipleOfflineStreams);
    LOAD(GetOfflineStreamResult);
    LOAD(DestroyOfflineRecognizerResult);
    LOAD(DestroyOfflineStream);
    LOAD(DestroyOfflineRecognizer);
    if (check) return 0;

    SherpaOnnxOfflineRecognizerConfig config = {0};
    config.feat_config.sample_rate = RATE;
    config.feat_config.feature_dim = 80;
    config.model_config.transducer.encoder = args[1];
    config.model_config.transducer.decoder = args[2];
    config.model_config.transducer.joiner = args[3];
    config.model_config.tokens = args[4];
    config.model_config.provider = args[5];
    config.model_config.model_type = "nemo_transducer";
    config.model_config.num_threads = atoi(args[6]);
    config.decoding_method = "modified_beam_search";
    config.max_active_paths = 4;
    config.hotwords_score = 2;
    config.hotwords_file = args[7];
    const SherpaOnnxOfflineRecognizer *model = CreateOfflineRecognizer(&config);
    if (!model || puts("ready") < 0 || fflush(stdout)) return 1;
    static int16_t pcm[LIMIT];
    static float samples[LIMIT];
    const SherpaOnnxOfflineStream *streams[64];
    uint32_t count;
    while (fread(&count, 4, 1, stdin)) {
        if (!count || count > 64) return 1;
        for (unsigned i = 0; i < count; ++i) {
            uint32_t n;
            if (!fread(&n, 4, 1, stdin) || !n || n > LIMIT || n * count > 80 * RATE) return 1;
            if (fread(pcm, 2, n, stdin) != n) return 1;
            for (unsigned j = 0; j < n; ++j) samples[j] = pcm[j] / 32768.f;
            streams[i] = CreateOfflineStream(model);
            if (!streams[i]) return 1;
            OfflineStreamSetOption(streams[i], "length_reward", "0.5");
            AcceptWaveformOffline(streams[i], RATE, samples, n);
        }
        DecodeMultipleOfflineStreams(model, streams, count);
        if (!fwrite(&count, 4, 1, stdout)) return 1;
        for (unsigned i = 0; i < count; ++i) {
            const SherpaOnnxOfflineRecognizerResult *r = GetOfflineStreamResult(streams[i]);
            if (!r || !r->text || strlen(r->text) > 65536) return 1;
            uint32_t size = strlen(r->text);
            if (!fwrite(&size, 4, 1, stdout) || fwrite(r->text, 1, size, stdout) != size) return 1;
            DestroyOfflineRecognizerResult(r);
            DestroyOfflineStream(streams[i]);
        }
        if (fflush(stdout)) return 1;
    }
    DestroyOfflineRecognizer(model);
    return 0;
}
